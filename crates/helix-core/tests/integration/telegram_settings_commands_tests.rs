use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::automations::EXECUTION_MODE_PROMPT;
use helix_core::connectors::router::ConnectorRouter;
use helix_core::connectors::{
    add_allowed_sender, create_connector, get_connector, get_thread_binding,
    list_connector_events, parse_connector_default_config_options, parse_connector_mode,
    upsert_thread_binding, AddConnectorAllowedSenderInput, ConnectorTestResult,
    CreateMessagingConnectorInput, InboundCallbackAction, InboundHandler, InboundMessage,
    MessagingConnector, OutboundActionButton, OutboundMessage, OutboundSendResult,
    UpsertThreadBindingInput, BINDING_KIND_SESSION, CONNECTOR_MODE_CAPTAIN,
    CONNECTOR_MODE_DIRECT, CONNECTOR_MODE_TASK_QUEUE,
    CONNECTOR_UPDATED_EVENT,
    MAX_CALLBACK_DATA_BYTES, PERMISSION_POLICY_ALLOW_ALL, PERMISSION_POLICY_INTERACTIVE,
    PERMISSION_POLICY_SAFE, PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{
    self, CreateQueuedTaskInput, TASK_STATUS_CANCELLED, TASK_STATUS_FAILED, TASK_STATUS_QUEUED,
};
use serde_json::{json, Value};

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn take_events(&self) -> Vec<(String, Value)> {
        let mut guard = self.events.lock().unwrap();
        std::mem::take(&mut *guard)
    }

    fn count_connector_updated(&self, connector_id: &str) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, payload)| {
                ev == CONNECTOR_UPDATED_EVENT
                    && payload.get("connectorId").and_then(|v| v.as_str()) == Some(connector_id)
            })
            .count()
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

#[derive(Debug, Clone)]
struct RecordedEdit {
    chat_id: String,
    message_id: String,
    text: String,
    buttons: Option<Vec<Vec<OutboundActionButton>>>,
}

#[derive(Default)]
struct FakeConnectorState {
    sent: Vec<OutboundMessage>,
    edits: Vec<RecordedEdit>,
    answers: Vec<(String, Option<String>)>,
    next_msg_id: i64,
}

struct FakeConnector {
    connector_id: String,
    state: Mutex<FakeConnectorState>,
}

impl FakeConnector {
    fn new(connector_id: &str) -> Self {
        Self {
            connector_id: connector_id.to_string(),
            state: Mutex::new(FakeConnectorState {
                next_msg_id: 100,
                ..Default::default()
            }),
        }
    }

    fn last_sent(&self) -> OutboundMessage {
        self.state
            .lock()
            .unwrap()
            .sent
            .last()
            .cloned()
            .expect("expected at least one sent message")
    }

    fn last_edit(&self) -> RecordedEdit {
        self.state
            .lock()
            .unwrap()
            .edits
            .last()
            .cloned()
            .expect("expected at least one edited message")
    }
}

#[async_trait]
impl MessagingConnector for FakeConnector {
    fn connector_id(&self) -> &str {
        &self.connector_id
    }

    fn platform(&self) -> &str {
        PLATFORM_TELEGRAM
    }

    async fn start(&self) -> Result<(), String> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: true,
            platform: PLATFORM_TELEGRAM.to_string(),
            bot_id: Some("1".to_string()),
            bot_username: Some("helix_test_bot".to_string()),
            display_name: Some("Helix Test".to_string()),
            message: "ok".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut guard = self.state.lock().unwrap();
        guard.next_msg_id += 1;
        let id = guard.next_msg_id.to_string();
        guard.sent.push(msg);
        Ok(OutboundSendResult {
            external_message_id: id,
        })
    }

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        self.state.lock().unwrap().edits.push(RecordedEdit {
            chat_id: chat_id.to_string(),
            message_id: message_id.to_string(),
            text: text.to_string(),
            buttons,
        });
        Ok(())
    }

    async fn answer_callback(
        &self,
        callback_id: &str,
        text: Option<&str>,
    ) -> Result<(), String> {
        self.state
            .lock()
            .unwrap()
            .answers
            .push((callback_id.to_string(), text.map(str::to_string)));
        Ok(())
    }
}

struct TestHarness {
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Arc<RecordingSink>,
    router: ConnectorRouter,
    connector_id: String,
    fake: Arc<FakeConnector>,
    connector_trait: Arc<dyn MessagingConnector>,
    agent1_id: String,
    agent2_id: String,
    project1_id: String,
    project2_id: String,
    session_id: String,
}

async fn setup_harness() -> TestHarness {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = Arc::new(RecordingSink::default());
    let event_sink: Arc<dyn EventSink> = sink.clone();

    let agent1 = service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "claude-acp" }).to_string(),
        None,
    )
    .await
    .unwrap();
    let agent2 = service::create_agent_connection(
        &db,
        "Codex CLI".to_string(),
        "stdio".to_string(),
        json!({ "command": "codex-acp" }).to_string(),
        None,
    )
    .await
    .unwrap();

    // Pre-populate probed ACP options so commands don't spawn subprocesses.
    let long_model_id = format!("anthropic/claude-sonnet-4-20250514-{}", "x".repeat(60));
    acp_manager.probed_options.lock().await.insert(
        agent1.id.clone(),
        vec![
            SessionConfigOption {
                id: "model".to_string(),
                name: "Model".to_string(),
                category: Some("model".to_string()),
                kind: "select".to_string(),
                current_value: "claude-opus-4".to_string(),
                options: vec![
                    ConfigOptionChoice {
                        value: "claude-opus-4".to_string(),
                        name: "Claude Opus 4".to_string(),
                        description: None,
                        group: None,
                    },
                    ConfigOptionChoice {
                        value: long_model_id,
                        name: "Claude Sonnet 4 Long".to_string(),
                        description: None,
                        group: None,
                    },
                ],
            },
            SessionConfigOption {
                id: "thought_level".to_string(),
                name: "Thought Level".to_string(),
                category: Some("thought_level".to_string()),
                kind: "select".to_string(),
                current_value: "medium".to_string(),
                options: vec![
                    ConfigOptionChoice {
                        value: "low".to_string(),
                        name: "Low".to_string(),
                        description: None,
                        group: None,
                    },
                    ConfigOptionChoice {
                        value: "medium".to_string(),
                        name: "Medium".to_string(),
                        description: None,
                        group: None,
                    },
                    ConfigOptionChoice {
                        value: "high".to_string(),
                        name: "High".to_string(),
                        description: None,
                        group: None,
                    },
                ],
            },
            SessionConfigOption {
                id: "approval_mode".to_string(),
                name: "Approval Mode".to_string(),
                category: Some("mode".to_string()),
                kind: "select".to_string(),
                current_value: "default".to_string(),
                options: vec![
                    ConfigOptionChoice {
                        value: "default".to_string(),
                        name: "Default".to_string(),
                        description: None,
                        group: None,
                    },
                    ConfigOptionChoice {
                        value: "plan".to_string(),
                        name: "Plan Only".to_string(),
                        description: None,
                        group: None,
                    },
                ],
            },
        ],
    );

    let project1 = service::create_project(
        &db,
        "Alpha".to_string(),
        String::new(),
        String::new(),
        "/tmp/alpha".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let project2 = service::create_project(
        &db,
        "Beta".to_string(),
        String::new(),
        String::new(),
        "/tmp/beta".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let connector = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Settings Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: Some(project1.id.clone()),
            default_agent_connection_id: Some(agent1.id.clone()),
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: json!({ "mode": "dispatcher" }).to_string(),
        },
    )
    .await
    .unwrap();

    // Pair two distinct senders to verify any paired sender can invoke commands & callbacks.
    for (uid, role) in [("user-1", "user"), ("user-2", "user")] {
        add_allowed_sender(
            &db,
            &connector.id,
            AddConnectorAllowedSenderInput {
                platform_user_id: uid.to_string(),
                platform_username: Some(uid.to_string()),
                display_name: Some(uid.to_string()),
                role: role.to_string(),
            },
        )
        .await
        .unwrap();
    }

    let session = service::create_session(
        &db,
        Some(project1.id.clone()),
        "Bound Chat".to_string(),
        Some(agent1.id.clone()),
    )
    .await
    .unwrap();

    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: connector.id.clone(),
            external_chat_id: "chat-1".to_string(),
            external_thread_id: None,
            session_id: session.id.clone(),
            binding_kind: Some(BINDING_KIND_SESSION.to_string()),
        },
    )
    .await
    .unwrap();

    let router = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), Some(event_sink));
    let fake = Arc::new(FakeConnector::new(&connector.id));
    let connector_trait: Arc<dyn MessagingConnector> = fake.clone();

    TestHarness {
        db,
        acp_manager,
        sink,
        router,
        connector_id: connector.id,
        fake,
        connector_trait,
        agent1_id: agent1.id,
        agent2_id: agent2.id,
        project1_id: project1.id,
        project2_id: project2.id,
        session_id: session.id,
    }
}

fn inbound_msg(connector_id: &str, sender_id: &str, text: &str) -> InboundMessage {
    InboundMessage {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: "chat-1".to_string(),
        external_thread_id: None,
        external_message_id: "42".to_string(),
        sender_id: sender_id.to_string(),
        sender_username: Some(sender_id.to_string()),
        sender_display_name: Some(sender_id.to_string()),
        text: text.to_string(),
        reply_to_message_id: None,
        attachments: vec![],
        received_at: Utc::now(),
    }
}

fn inbound_cb(connector_id: &str, sender_id: &str, data: &str) -> InboundCallbackAction {
    InboundCallbackAction {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        callback_id: "cb-query-1".to_string(),
        external_chat_id: "chat-1".to_string(),
        external_message_id: Some("101".to_string()),
        sender_id: sender_id.to_string(),
        data: data.to_string(),
    }
}

fn all_buttons(msg: &OutboundMessage) -> Vec<OutboundActionButton> {
    msg.buttons.iter().flatten().cloned().collect()
}

#[tokio::test]
async fn model_command_picker_and_direct_arg_persist_and_apply_to_session() {
    let h = setup_harness().await;

    // 1. No-arg /model -> inline picker marking current model; callback tokens <= 64 bytes
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/model"),
        )
        .await
        .unwrap();

    let picker = h.fake.last_sent();
    let btns = all_buttons(&picker);
    assert_eq!(btns.len(), 2);
    assert!(btns[0].label.starts_with("✓ "));
    assert!(!btns[1].label.starts_with("✓ "));
    for b in &btns {
        assert!(
            b.callback_data.len() <= MAX_CALLBACK_DATA_BYTES,
            "callback_data exceeded 64 bytes: {}",
            b.callback_data
        );
    }

    // 2. Click second model from a *different* paired sender (user-2)
    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &btns[1].callback_data),
        )
        .await
        .unwrap();

    let edit = h.fake.last_edit();
    assert_eq!(edit.chat_id, "chat-1");
    assert_eq!(edit.message_id, "101");
    assert!(edit.text.contains("Claude Sonnet 4 Long"));
    assert!(edit.buttons.as_ref().is_some_and(|b| b.is_empty()));

    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    let saved = parse_connector_default_config_options(&updated.config_json);
    assert!(saved["model"].starts_with("anthropic/claude-sonnet-4-20250514-"));

    // Applied immediately to bound session overrides
    let overrides = h
        .acp_manager
        .session_config_overrides
        .lock()
        .await
        .get(&h.session_id)
        .cloned()
        .unwrap();
    assert_eq!(overrides.get("model"), saved.get("model"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    let events = list_connector_events(&h.db, &h.connector_id, Some(10))
        .await
        .unwrap();
    assert!(events.iter().any(|e| e.event_type == "config_option_updated"));

    // 3. Direct arg /model claude-opus-4
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/model claude-opus-4"),
        )
        .await
        .unwrap();
    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    let saved = parse_connector_default_config_options(&updated.config_json);
    assert_eq!(saved.get("model").map(String::as_str), Some("claude-opus-4"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);
}

#[tokio::test]
async fn config_and_thinking_commands_expose_non_model_options_and_apply() {
    let h = setup_harness().await;

    // 1. /config (no-arg) lists only non-model options (thought_level, approval_mode)
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/config"),
        )
        .await
        .unwrap();

    let picker = h.fake.last_sent();
    let btns = all_buttons(&picker);
    assert_eq!(btns.len(), 2);
    assert!(!picker.text.contains("Model"));

    // 2. Click PickConfigOption for Approval Mode -> edits in-place with value choices
    let approval_btn = btns
        .iter()
        .find(|b| b.label.contains("Approval Mode"))
        .unwrap();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &approval_btn.callback_data),
        )
        .await
        .unwrap();

    let value_picker_edit = h.fake.last_edit();
    let value_btns: Vec<OutboundActionButton> = value_picker_edit
        .buttons
        .unwrap()
        .into_iter()
        .flatten()
        .collect();
    assert_eq!(value_btns.len(), 2);
    let plan_btn = value_btns.iter().find(|b| b.label == "Plan Only").unwrap();

    // 3. Click Plan Only -> saves to defaultConfigOptions and applies to bound session
    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-1", &plan_btn.callback_data),
        )
        .await
        .unwrap();

    let confirm_edit = h.fake.last_edit();
    assert!(confirm_edit.text.contains("Plan Only"));
    assert!(confirm_edit.buttons.as_ref().is_some_and(|b| b.is_empty()));
    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    let saved = parse_connector_default_config_options(&updated.config_json);
    assert_eq!(saved.get("approval_mode").map(String::as_str), Some("plan"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 4. /thinking high direct arg
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/thinking high"),
        )
        .await
        .unwrap();

    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    let saved = parse_connector_default_config_options(&updated.config_json);
    assert_eq!(saved.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(saved.get("approval_mode").map(String::as_str), Some("plan"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    let overrides = h
        .acp_manager
        .session_config_overrides
        .lock()
        .await
        .get(&h.session_id)
        .cloned()
        .unwrap();
    assert_eq!(overrides.get("thought_level").map(String::as_str), Some("high"));
}

#[tokio::test]
async fn agent_and_acp_commands_clear_stale_options_and_update_bound_session() {
    let h = setup_harness().await;

    // First save a config option so we can verify switching agents clears it.
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/thinking high"),
        )
        .await
        .unwrap();
    assert!(!parse_connector_default_config_options(
        &get_connector(&h.db, &h.connector_id).await.unwrap().config_json
    )
    .is_empty());

    // 1. /agent (no-arg) -> inline picker
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/agent"),
        )
        .await
        .unwrap();
    let btns = all_buttons(&h.fake.last_sent());
    assert_eq!(btns.len(), 2);
    assert!(btns.iter().any(|b| b.label == "✓ Claude Code"));
    let codex_btn = btns.iter().find(|b| b.label == "Codex CLI").unwrap();

    // 2. Click Codex CLI callback
    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &codex_btn.callback_data),
        )
        .await
        .unwrap();

    let edit = h.fake.last_edit();
    assert!(edit.text.contains("Codex CLI"));
    assert!(edit.buttons.as_ref().is_some_and(|b| b.is_empty()));

    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    assert_eq!(
        updated.default_agent_connection_id.as_deref(),
        Some(h.agent2_id.as_str())
    );
    assert!(parse_connector_default_config_options(&updated.config_json).is_empty());
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // Bound session agent updated in-place
    let sess = service::get_session(&h.db, h.session_id.clone())
        .await
        .unwrap();
    assert_eq!(
        sess.agent_connection_id.as_deref(),
        Some(h.agent2_id.as_str())
    );

    // 3. /acp alias direct arg back to Claude Code
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/acp Claude Code"),
        )
        .await
        .unwrap();

    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    assert_eq!(
        updated.default_agent_connection_id.as_deref(),
        Some(h.agent1_id.as_str())
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    let events = list_connector_events(&h.db, &h.connector_id, Some(10))
        .await
        .unwrap();
    assert!(events.iter().any(|e| e.event_type == "agent_updated"));
}

#[tokio::test]
async fn permissions_mode_project_commands_and_enriched_status() {
    let h = setup_harness().await;

    // 1. /permissions inline picker + callback to "safe"
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/permissions"),
        )
        .await
        .unwrap();
    let perm_btns = all_buttons(&h.fake.last_sent());
    assert_eq!(perm_btns.len(), 4);
    assert!(perm_btns.iter().any(|b| b.label == "✓ Interactive"));
    let safe_btn = perm_btns.iter().find(|b| b.label == "Safe").unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &safe_btn.callback_data),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .permission_policy,
        PERMISSION_POLICY_SAFE
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // Direct arg /permissions allow-all
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/permissions allow-all"),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .permission_policy,
        PERMISSION_POLICY_ALLOW_ALL
    );

    // 2. /mode inline picker + callback to "task_queue" (leaves bound session unchanged, suggests /new)
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/mode"),
        )
        .await
        .unwrap();
    let mode_btns = all_buttons(&h.fake.last_sent());
    assert_eq!(mode_btns.len(), 3);
    assert!(mode_btns.iter().any(|b| b.label == "✓ Captain"));
    let tq_btn = mode_btns.iter().find(|b| b.label == "Task Queue").unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &tq_btn.callback_data),
        )
        .await
        .unwrap();
    let mode_edit = h.fake.last_edit();
    assert!(mode_edit.text.contains("/new"));
    assert_eq!(
        parse_connector_mode(&get_connector(&h.db, &h.connector_id).await.unwrap().config_json)
            .as_deref(),
        Some(CONNECTOR_MODE_TASK_QUEUE)
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);
    // Bound session unchanged
    let binding = get_thread_binding(&h.db, &h.connector_id, "chat-1", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(binding.session_id, h.session_id);

    // Direct arg /mode direct
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/mode direct"),
        )
        .await
        .unwrap();
    assert_eq!(
        parse_connector_mode(&get_connector(&h.db, &h.connector_id).await.unwrap().config_json)
            .as_deref(),
        Some(CONNECTOR_MODE_DIRECT)
    );
    assert!(h.fake.last_sent().text.contains("/new"));

    // 3. /project inline picker + callback to Beta, then direct arg /project none
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/project"),
        )
        .await
        .unwrap();
    let proj_btns = all_buttons(&h.fake.last_sent());
    assert_eq!(proj_btns.len(), 3); // Alpha, Beta, None
    let beta_btn = proj_btns.iter().find(|b| b.label == "Beta").unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &beta_btn.callback_data),
        )
        .await
        .unwrap();
    assert!(h.fake.last_edit().text.contains("/new"));
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .default_project_id
            .as_deref(),
        Some(h.project2_id.as_str())
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // Set a config option so /status displays it
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/thinking high"),
        )
        .await
        .unwrap();

    // 4. Enriched /status displays agent, model, saved config options, permissions, mode, project
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/status"),
        )
        .await
        .unwrap();
    let status_text = h.fake.last_sent().text;
    assert!(status_text.contains("Claude Code"), "missing agent in: {}", status_text);
    assert!(status_text.contains("Claude Opus 4"), "missing model in: {}", status_text);
    assert!(status_text.contains("thought_level=high"), "missing saved config in: {}", status_text);
    assert!(status_text.contains("allow-all"), "missing permission policy in: {}", status_text);
    assert!(status_text.contains("direct"), "missing mode in: {}", status_text);
    assert!(status_text.contains("Beta"), "missing default project in: {}", status_text);

    // Direct arg /project none clears default project while keeping bound session unchanged
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/project none"),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .default_project_id,
        None
    );
    let binding_after = get_thread_binding(&h.db, &h.connector_id, "chat-1", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(binding_after.session_id, h.session_id);
}

#[tokio::test]
async fn tasks_command_lists_tasks_with_cancel_and_retry_callbacks() {
    let h = setup_harness().await;

    let active_task = task_queue::create_queued_task(
        &h.db,
        None,
        CreateQueuedTaskInput {
            project_id: h.project1_id.clone(),
            title: "Build dashboard".to_string(),
            description: String::new(),
            prompt: "Build dashboard".to_string(),
            priority: 0,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: Some(h.agent1_id.clone()),
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: Some(h.connector_id.clone()),
            origin_platform: Some(PLATFORM_TELEGRAM.to_string()),
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    let failed_task = task_queue::create_queued_task(
        &h.db,
        None,
        CreateQueuedTaskInput {
            project_id: h.project2_id.clone(),
            title: "Fix flaky test".to_string(),
            description: String::new(),
            prompt: "Fix flaky test".to_string(),
            priority: 0,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: Some(h.agent1_id.clone()),
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: Some(h.connector_id.clone()),
            origin_platform: Some(PLATFORM_TELEGRAM.to_string()),
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    sqlx::query("UPDATE queued_tasks SET status = ?, error = ? WHERE id = ?")
        .bind(TASK_STATUS_FAILED)
        .bind("boom")
        .bind(&failed_task.id)
        .execute(&h.db)
        .await
        .unwrap();

    // 1. /tasks lists both tasks with Cancel (for queued) and Retry (for failed) buttons
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/tasks"),
        )
        .await
        .unwrap();

    let list_msg = h.fake.last_sent();
    assert!(list_msg.text.contains("Build dashboard"));
    assert!(list_msg.text.contains("Fix flaky test"));
    assert!(list_msg.text.contains("boom"));

    let btns = all_buttons(&list_msg);
    assert_eq!(btns.len(), 2);
    for b in &btns {
        assert!(b.callback_data.len() <= MAX_CALLBACK_DATA_BYTES);
    }
    let cancel_btn = btns.iter().find(|b| b.label.starts_with("Cancel ")).unwrap();
    let retry_btn = btns.iter().find(|b| b.label.starts_with("Retry ")).unwrap();

    // 2. Click Cancel callback -> cancels queued task & edits message in-place
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &cancel_btn.callback_data),
        )
        .await
        .unwrap();
    assert_eq!(
        task_queue::get_queued_task(&h.db, &active_task.id)
            .await
            .unwrap()
            .status,
        TASK_STATUS_CANCELLED
    );
    assert!(h.fake.last_edit().text.contains("Cancelled task"));

    // 3. Click Retry callback -> re-queues failed task & edits message in-place
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-1", &retry_btn.callback_data),
        )
        .await
        .unwrap();
    let retried = task_queue::get_queued_task(&h.db, &failed_task.id)
        .await
        .unwrap();
    assert_eq!(retried.status, TASK_STATUS_QUEUED);
    assert!(retried.error.is_none());
    assert!(h.fake.last_edit().text.contains("Retried task"));

    let events = list_connector_events(&h.db, &h.connector_id, Some(10))
        .await
        .unwrap();
    assert!(events.iter().any(|e| e.event_type == "task_cancelled"));
    assert!(events.iter().any(|e| e.event_type == "task_retried"));
    let _ = CONNECTOR_MODE_CAPTAIN;
}

#[tokio::test]
async fn help_command_lists_all_new_slash_commands_without_emitting_connector_updated() {
    let h = setup_harness().await;
    h.sink.take_events();

    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/help"),
        )
        .await
        .unwrap();

    let help_text = h.fake.last_sent().text;
    for cmd in [
        "/model",
        "/agent",
        "/acp",
        "/config",
        "/thinking",
        "/permissions",
        "/mode",
        "/project",
        "/tasks",
        "/status",
        "/help",
    ] {
        assert!(
            help_text.contains(cmd),
            "Expected /help output to mention {}, got:\n{}",
            cmd,
            help_text
        );
    }
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);
}

#[tokio::test]
async fn config_direct_args_thinking_picker_and_long_ids_over_64_bytes() {
    let h = setup_harness().await;

    // Add a config option whose option ID and choice value both exceed Telegram's 64-byte callback_data limit.
    let long_option_id = format!("custom.acp.option.{}", "o".repeat(70));
    let long_choice_val = format!("provider/custom-choice-value-{}", "v".repeat(75));
    {
        let mut probed = h.acp_manager.probed_options.lock().await;
        let opts = probed.get_mut(&h.agent1_id).unwrap();
        opts.push(SessionConfigOption {
            id: long_option_id.clone(),
            name: "Long Custom Option".to_string(),
            category: Some("other".to_string()),
            kind: "select".to_string(),
            current_value: "short".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "short".to_string(),
                    name: "Short".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: long_choice_val.clone(),
                    name: "Very Long Choice".to_string(),
                    description: None,
                    group: None,
                },
            ],
        });
    }

    // 1. Two-step /config picker with >64-byte option ID & >64-byte value
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/config"),
        )
        .await
        .unwrap();
    let cfg_btns = all_buttons(&h.fake.last_sent());
    for b in &cfg_btns {
        assert!(
            b.callback_data.len() <= MAX_CALLBACK_DATA_BYTES,
            "PickConfigOption callback_data exceeded 64 bytes: {}",
            b.callback_data
        );
    }
    let long_opt_btn = cfg_btns
        .iter()
        .find(|b| b.label.contains("Long Custom Option"))
        .unwrap();

    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-1", &long_opt_btn.callback_data),
        )
        .await
        .unwrap();
    let val_btns: Vec<OutboundActionButton> = h
        .fake
        .last_edit()
        .buttons
        .unwrap()
        .into_iter()
        .flatten()
        .collect();
    for b in &val_btns {
        assert!(
            b.callback_data.len() <= MAX_CALLBACK_DATA_BYTES,
            "SetConfigOption callback_data exceeded 64 bytes: {}",
            b.callback_data
        );
    }
    let long_val_btn = val_btns
        .iter()
        .find(|b| b.label == "Very Long Choice")
        .unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &long_val_btn.callback_data),
        )
        .await
        .unwrap();
    let saved = parse_connector_default_config_options(
        &get_connector(&h.db, &h.connector_id).await.unwrap().config_json,
    );
    assert_eq!(saved.get(&long_option_id), Some(&long_choice_val));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 2. Direct single-arg /config approval_mode opens value picker; two-arg sets directly
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/config approval_mode"),
        )
        .await
        .unwrap();
    assert_eq!(all_buttons(&h.fake.last_sent()).len(), 2);

    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/config approval_mode plan"),
        )
        .await
        .unwrap();
    let saved = parse_connector_default_config_options(
        &get_connector(&h.db, &h.connector_id).await.unwrap().config_json,
    );
    assert_eq!(saved.get("approval_mode").map(String::as_str), Some("plan"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 3. No-arg /thinking inline picker + callback selection
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/thinking"),
        )
        .await
        .unwrap();
    let thinking_btns = all_buttons(&h.fake.last_sent());
    assert_eq!(thinking_btns.len(), 3);
    let low_btn = thinking_btns.iter().find(|b| b.label == "Low").unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &low_btn.callback_data),
        )
        .await
        .unwrap();
    let saved = parse_connector_default_config_options(
        &get_connector(&h.db, &h.connector_id).await.unwrap().config_json,
    );
    assert_eq!(saved.get("thought_level").map(String::as_str), Some("low"));
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 4. Invalid args do not mutate settings or emit connector-updated
    h.sink.take_events();
    for bad_cmd in [
        "/model nonexistent-model",
        "/config nonexistent_opt val",
        "/config thought_level invalid_level",
        "/thinking invalid_level",
    ] {
        h.router
            .handle_message(
                h.connector_trait.clone(),
                inbound_msg(&h.connector_id, "user-1", bad_cmd),
            )
            .await
            .unwrap();
    }
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);
}

#[tokio::test]
async fn mode_sync_project_none_callback_permissions_deny_all_acp_alias_and_audit_events() {
    let h = setup_harness().await;

    // 1. /mode direct syncs both `mode` and `executionMode` in raw config_json and logs `mode_updated`
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/mode direct"),
        )
        .await
        .unwrap();
    let updated = get_connector(&h.db, &h.connector_id).await.unwrap();
    let cfg: Value = serde_json::from_str(&updated.config_json).unwrap();
    assert_eq!(cfg["mode"], json!(CONNECTOR_MODE_DIRECT));
    assert_eq!(cfg["executionMode"], json!(CONNECTOR_MODE_DIRECT));
    assert!(cfg.get("execution_mode").is_none());
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 2. /permissions deny-all + audit event
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/permissions deny-all"),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .permission_policy,
        "deny-all"
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 3. /project inline picker -> click "None" button, then direct by ID
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/project"),
        )
        .await
        .unwrap();
    let proj_btns = all_buttons(&h.fake.last_sent());
    let none_btn = proj_btns
        .iter()
        .find(|b| b.label.contains("None"))
        .unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-2", &none_btn.callback_data),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .default_project_id,
        None
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", &format!("/project {}", h.project2_id)),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .default_project_id
            .as_deref(),
        Some(h.project2_id.as_str())
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 4. /acp no-arg opens agent picker; /acp <id> switches by exact ID
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/acp"),
        )
        .await
        .unwrap();
    assert_eq!(all_buttons(&h.fake.last_sent()).len(), 2);

    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", &format!("/acp {}", h.agent2_id)),
        )
        .await
        .unwrap();
    assert_eq!(
        get_connector(&h.db, &h.connector_id)
            .await
            .unwrap()
            .default_agent_connection_id
            .as_deref(),
        Some(h.agent2_id.as_str())
    );
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 1);

    // 5. Invalid args for /mode, /permissions, /project, /agent do not emit connector-updated
    h.sink.take_events();
    for bad_cmd in [
        "/mode invalid_mode",
        "/permissions bogus",
        "/project does_not_exist",
        "/agent does_not_exist",
    ] {
        h.router
            .handle_message(
                h.connector_trait.clone(),
                inbound_msg(&h.connector_id, "user-1", bad_cmd),
            )
            .await
            .unwrap();
    }
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);

    // 6. Verify all audit event types were recorded
    let events = list_connector_events(&h.db, &h.connector_id, Some(30))
        .await
        .unwrap();
    for expected_type in [
        "mode_updated",
        "permission_policy_updated",
        "project_updated",
        "agent_updated",
    ] {
        assert!(
            events.iter().any(|e| e.event_type == expected_type),
            "Expected audit event '{}' in {:?}",
            expected_type,
            events.iter().map(|e| &e.event_type).collect::<Vec<_>>()
        );
    }
}

#[tokio::test]
async fn expired_callback_token_unauthorized_callback_and_empty_tasks_list() {
    let h = setup_harness().await;

    // 1. Expired / unknown callback token answers gracefully without mutating or emitting
    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "user-1", "cb:deadbeef1234"),
        )
        .await
        .unwrap();
    {
        let st = h.fake.state.lock().unwrap();
        let last_answer = st.answers.last().expect("expected callback answer");
        assert!(
            last_answer
                .1
                .as_deref()
                .unwrap_or("")
                .contains("expired"),
            "expected expired toast, got {:?}",
            last_answer
        );
    }
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);

    // 2. Unpaired sender clicking a valid callback token is rejected and audited
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/mode"),
        )
        .await
        .unwrap();
    let direct_btn = all_buttons(&h.fake.last_sent())
        .into_iter()
        .find(|b| b.label.contains("Direct"))
        .unwrap();

    h.sink.take_events();
    h.router
        .handle_callback(
            h.connector_trait.clone(),
            inbound_cb(&h.connector_id, "intruder-999", &direct_btn.callback_data),
        )
        .await
        .unwrap();
    {
        let st = h.fake.state.lock().unwrap();
        let last_answer = st.answers.last().expect("expected unauthorized answer");
        assert!(last_answer
            .1
            .as_deref()
            .unwrap_or("")
            .contains("Unauthorized"));
    }
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);
    assert_eq!(
        parse_connector_mode(&get_connector(&h.db, &h.connector_id).await.unwrap().config_json)
            .as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );
    let events = list_connector_events(&h.db, &h.connector_id, Some(10))
        .await
        .unwrap();
    assert!(events.iter().any(|e| e.event_type == "unauthorized_callback"));

    // 3. /tasks with no tasks returns empty state without buttons or connector-updated
    h.sink.take_events();
    h.router
        .handle_message(
            h.connector_trait.clone(),
            inbound_msg(&h.connector_id, "user-1", "/tasks"),
        )
        .await
        .unwrap();
    let empty_msg = h.fake.last_sent();
    assert!(all_buttons(&empty_msg).is_empty());
    assert_eq!(h.sink.count_connector_updated(&h.connector_id), 0);
}
