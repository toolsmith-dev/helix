use std::sync::{Arc, Mutex};
use std::time::Duration;

use helix_core::connectors::router::{
    parse_slash_command, resolve_execution_mode, ConnectorExecutionMode,
};
use helix_core::connectors::telegram::{
    build_inline_keyboard, telegram_bot_commands_payload, TELEGRAM_MAX_CALLBACK_DATA_BYTES,
};
use helix_core::connectors::{
    create_connector, emit_connector_updated, normalize_connector_mode, parse_connector_mode,
    patch_connector_config_json, patch_connector_config_json_with_sink,
    set_connector_mode_in_config_json, update_connector, update_connector_with_sink,
    CallbackTokenStore, ConnectorCallbackAction, CreateMessagingConnectorInput,
    OutboundActionButton, UpdateMessagingConnectorInput, CALLBACK_TOKEN_PREFIX,
    CONNECTOR_MODE_CAPTAIN, CONNECTOR_MODE_DIRECT, CONNECTOR_MODE_TASK_QUEUE,
    CONNECTOR_UPDATED_EVENT, MAX_CALLBACK_DATA_BYTES, PERMISSION_POLICY_INTERACTIVE,
    PLATFORM_TELEGRAM,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service;
use serde_json::{json, Map, Value};

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn take_events(&self) -> Vec<(String, Value)> {
        let mut guard = self.events.lock().unwrap();
        std::mem::take(&mut *guard)
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

async fn setup_db() -> helix_core::db::Db {
    init_memory_db().await.unwrap()
}

#[tokio::test]
async fn connector_settings_mutations_emit_connector_updated_event() {
    let pool = setup_db().await;
    let recording = Arc::new(RecordingSink::new());
    let sink: Arc<dyn EventSink> = recording.clone();

    let created = create_connector(
        &pool,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Plumbing Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .unwrap();

    // 1. update_connector_with_sink emits connector-updated with { connectorId }
    let _updated = update_connector_with_sink(
        &pool,
        Some(&sink),
        &created.id,
        UpdateMessagingConnectorInput {
            permission_policy: Some("safe".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let events = recording.take_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, CONNECTOR_UPDATED_EVENT);
    assert_eq!(events[0].1, json!({ "connectorId": created.id }));

    // 2. patch_connector_config_json_with_sink emits connector-updated
    let mut patch = Map::new();
    patch.insert("mode".to_string(), json!("direct"));
    let merged = patch_connector_config_json_with_sink(&pool, Some(&sink), &created.id, patch)
        .await
        .unwrap();
    assert_eq!(merged["mode"], json!("direct"));
    assert_eq!(merged["executionMode"], json!("direct"));

    let events = recording.take_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, CONNECTOR_UPDATED_EVENT);
    assert_eq!(events[0].1, json!({ "connectorId": created.id }));

    // 3. Direct helper emits the exact same contract
    emit_connector_updated(Some(&sink), &created.id);
    let events = recording.take_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "connector-updated");
    assert_eq!(events[0].1["connectorId"], json!(created.id));
}

#[tokio::test]
async fn mode_and_execution_mode_stay_synchronized_across_reads_and_writes() {
    let pool = setup_db().await;
    let project = service::create_project(
        &pool,
        "Demo".to_string(),
        String::new(),
        String::new(),
        "/tmp/demo".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Create with only `mode: "direct"` -> syncs `executionMode: "direct"`
    let created = create_connector(
        &pool,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Mode Sync Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: Some(project.id.clone()),
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: json!({ "mode": "direct" }).to_string(),
        },
    )
    .await
    .unwrap();

    let cfg: Value = serde_json::from_str(&created.config_json).unwrap();
    assert_eq!(cfg["mode"], json!(CONNECTOR_MODE_DIRECT));
    assert_eq!(cfg["executionMode"], json!(CONNECTOR_MODE_DIRECT));
    assert_eq!(
        parse_connector_mode(&created.config_json).as_deref(),
        Some(CONNECTOR_MODE_DIRECT)
    );
    assert_eq!(
        resolve_execution_mode(&created, None),
        ConnectorExecutionMode::DirectSession {
            project_id: project.id.clone()
        }
    );

    // Update only `mode` to "dispatcher" while leaving stale `executionMode: "direct"` in payload
    let updated = update_connector(
        &pool,
        &created.id,
        UpdateMessagingConnectorInput {
            config_json: Some(
                json!({ "mode": "dispatcher", "executionMode": "direct" }).to_string(),
            ),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cfg: Value = serde_json::from_str(&updated.config_json).unwrap();
    assert_eq!(cfg["mode"], json!(CONNECTOR_MODE_CAPTAIN));
    assert_eq!(cfg["executionMode"], json!(CONNECTOR_MODE_CAPTAIN));
    assert_eq!(
        resolve_execution_mode(&updated, None),
        ConnectorExecutionMode::Captain {
            project_id: Some(project.id.clone()),
        }
    );

    // Patch `executionMode` using alias `direct_task` -> canonical `task_queue` in both keys
    let mut patch = Map::new();
    patch.insert("executionMode".to_string(), json!("direct_task"));
    let merged = patch_connector_config_json(&pool, &created.id, patch)
        .await
        .unwrap();
    assert_eq!(merged["mode"], json!(CONNECTOR_MODE_TASK_QUEUE));
    assert_eq!(merged["executionMode"], json!(CONNECTOR_MODE_TASK_QUEUE));

    // Helper set_connector_mode_in_config_json normalizes aliases and removes execution_mode
    let synced = set_connector_mode_in_config_json(
        r#"{"execution_mode":"dispatcher","custom":42}"#,
        "direct_session",
    )
    .unwrap();
    let parsed: Value = serde_json::from_str(&synced).unwrap();
    assert_eq!(parsed["mode"], json!("direct"));
    assert_eq!(parsed["executionMode"], json!("direct"));
    assert!(parsed.get("execution_mode").is_none());
    assert_eq!(parsed["custom"], json!(42));

    assert!(normalize_connector_mode("invalid_mode").is_err());
}

#[test]
fn telegram_set_my_commands_and_parser_include_all_new_slash_commands() {
    let payload = telegram_bot_commands_payload();
    let commands = payload["commands"]
        .as_array()
        .expect("commands array in setMyCommands payload");
    let names: Vec<&str> = commands
        .iter()
        .filter_map(|c| c["command"].as_str())
        .collect();

    for required in [
        "new",
        "clear",
        "model",
        "agent",
        "acp",
        "config",
        "thinking",
        "permissions",
        "mode",
        "project",
        "tasks",
        "task",
        "projects",
        "sessions",
        "switch",
        "attach",
        "status",
        "cancel",
        "help",
        "pair",
    ] {
        assert!(
            names.contains(&required),
            "Missing '/{}' in Telegram setMyCommands payload",
            required
        );
        // Verify case-insensitive slash command normalization
        let upper = format!("/{}@helix_bot arg1", required.to_ascii_uppercase());
        assert_eq!(parse_slash_command(&upper), Some((required, "arg1")));
    }
}

#[test]
fn callback_token_store_handles_long_payloads_within_64_bytes() {
    let store = CallbackTokenStore::with_limits(3, Duration::from_secs(60));
    let long_option_id = format!("acp.custom.option.{}", "x".repeat(120));
    let long_value = format!("provider/very-long-model-identifier-{}", "m".repeat(180));

    let action = ConnectorCallbackAction::SetConfigOption {
        option_id: long_option_id.clone(),
        value: long_value.clone(),
        thread_id: Some("42".to_string()),
    };

    let token = store.register("conn-1", action.clone());
    assert!(token.starts_with(CALLBACK_TOKEN_PREFIX));
    assert!(token.len() <= MAX_CALLBACK_DATA_BYTES);
    assert!(token.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);
    assert!(CallbackTokenStore::is_token(&token));

    // Inline keyboard preserves the exact token without truncation
    let kb = build_inline_keyboard(&[vec![OutboundActionButton {
        label: "Long Model".to_string(),
        callback_data: token.clone(),
    }]]);
    let emitted = kb["inline_keyboard"][0][0]["callback_data"]
        .as_str()
        .unwrap();
    assert_eq!(emitted, token);

    // Resolves full un-truncated payload for owning connector only
    assert_eq!(store.resolve("conn-1", emitted), Some(action.clone()));
    assert_eq!(store.resolve("conn-2", emitted), None);

    // Non-destructive resolve allows re-reading
    assert_eq!(store.resolve("conn-1", emitted), Some(action));

    // Capacity eviction drops oldest entry when max_entries is exceeded
    let t2 = store.register(
        "conn-1",
        ConnectorCallbackAction::SetMode {
            mode: "direct".to_string(),
        },
    );
    let t3 = store.register(
        "conn-1",
        ConnectorCallbackAction::SetProject {
            project_id: Some("p".repeat(120)),
            thread_id: None,
        },
    );
    let t4 = store.register(
        "conn-1",
        ConnectorCallbackAction::RetryTask {
            task_id: "t".repeat(120),
        },
    );
    assert_eq!(store.len(), 3);
    assert!(store.resolve("conn-1", &token).is_none());
    assert!(store.resolve("conn-1", &t2).is_some());
    assert!(store.resolve("conn-1", &t3).is_some());
    assert!(store.resolve("conn-1", &t4).is_some());

    // Zero-TTL store expires immediately
    let expiring = CallbackTokenStore::with_limits(8, Duration::from_secs(0));
    let expired_token = expiring.register(
        "conn-1",
        ConnectorCallbackAction::SetPermissionPolicy {
            policy: "safe".to_string(),
        },
    );
    assert!(expiring.resolve("conn-1", &expired_token).is_none());
}
