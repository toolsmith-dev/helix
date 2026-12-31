use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::{
    app_control_tool_definitions_for_config, validate_tool_params,
};
use helix_core::app_control::workspace::{handle_manage_automation, WorkspaceContext};
use helix_core::automations::{
    evaluate_prompt_run_output, get_automation, EMPTY_OUTPUT_DIAGNOSTIC_ERROR,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    create_agent_connection, create_project, create_session, list_messages_for_session,
    send_managed_headless_prompt, AcpSessionManager, CachedAcpSession, HeadlessPermissionPolicy,
};
use serde_json::{json, Value};
use sqlx::query;
use uuid::Uuid;

#[derive(Default)]
struct RecordingEventSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut list) = self.events.lock() {
            list.push((event.to_string(), payload));
        }
    }
}

struct PermissionProbingMockTransport {
    reply_text: Option<String>,
    permission_outcomes: StdMutex<Vec<(String, Value)>>,
}

impl PermissionProbingMockTransport {
    fn new(reply_text: Option<&str>) -> Arc<Self> {
        Arc::new(Self {
            reply_text: reply_text.map(String::from),
            permission_outcomes: StdMutex::new(Vec::new()),
        })
    }

    fn outcomes(&self) -> Vec<(String, Value)> {
        self.permission_outcomes.lock().unwrap().clone()
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }
}

#[async_trait]
impl Transport for PermissionProbingMockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let req_id = Self::extract_id(&request);
        if let Some(handler) = on_server_request {
            let options = json!([
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
            ]);

            let read_resp = handler(
                "session/request_permission".to_string(),
                json!({
                    "sessionId": "acp-auto-session",
                    "toolCall": {
                        "toolCallId": "tc-read",
                        "name": "read_file",
                        "title": "Read file",
                        "kind": "read"
                    },
                    "options": options
                }),
            )
            .await
            .unwrap_or(Value::Null);
            self.permission_outcomes
                .lock()
                .unwrap()
                .push(("read_file".to_string(), read_resp));

            let exec_resp = handler(
                "session/request_permission".to_string(),
                json!({
                    "sessionId": "acp-auto-session",
                    "toolCall": {
                        "toolCallId": "tc-exec",
                        "name": "bash",
                        "title": "Run bash command",
                        "kind": "execute"
                    },
                    "options": options
                }),
            )
            .await
            .unwrap_or(Value::Null);
            self.permission_outcomes
                .lock()
                .unwrap()
                .push(("bash".to_string(), exec_resp));
        }

        if let Some(ref text) = self.reply_text {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-auto-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": text
                            }
                        }
                    }
                })
                .to_string(),
            );
        }

        Ok(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "stopReason": "end_turn"
            }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

async fn setup_managed_session(
    db: &helix_core::db::Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<String>,
    transport: Arc<dyn Transport>,
) -> String {
    let agent = create_agent_connection(
        db,
        format!("AutoMockAgent-{}", Uuid::new_v4()),
        "stdio".to_string(),
        json!({ "command": "echo" }).to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        db,
        project_id,
        "[Cron] Test Automation".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let client = Arc::new(AcpClient::from_transport(transport));
    let cached = CachedAcpSession {
        client,
        acp_session_id: "acp-auto-session".to_string(),
        agent_id: agent.id.clone(),
        working_dir: std::env::temp_dir().to_string_lossy().to_string(),
        context_sent: true,
        needs_context_reinjection: false,
        supports_session_list: false,
        supports_session_load: false,
        supports_session_resume: false,
        supports_session_fork: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        config_options: Vec::new(),
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    };
    acp_manager
        .sessions
        .lock()
        .await
        .insert(session.id.clone(), cached);

    session.id
}

#[tokio::test]
async fn app_manage_automation_permission_policy_create_update_and_validation() {
    // 1. Schema exposes permissionPolicy enum
    let defs_val = app_control_tool_definitions_for_config(true);
    let defs = defs_val.as_array().expect("tool definitions should be an array");
    let manage_auto = defs
        .iter()
        .find(|t| t.get("name").and_then(|v| v.as_str()) == Some("app_manage_automation"))
        .expect("app_manage_automation tool definition should exist");
    let policy_schema = &manage_auto["inputSchema"]["properties"]["permissionPolicy"];
    assert_eq!(policy_schema["type"], "string");
    assert_eq!(
        policy_schema["enum"],
        json!(["allow-all", "read-only", "deny-all"])
    );

    // 2. MCP argument validator accepts valid values and rejects invalid ones
    for valid in ["allow-all", "read-only", "deny-all"] {
        let ok = validate_tool_params(
            "app_manage_automation",
            &json!({
                "action": "create",
                "name": "Digest",
                "prompt": "Run digest",
                "permissionPolicy": valid
            }),
        );
        assert!(ok.is_ok(), "Expected '{}' to validate: {:?}", valid, ok);
    }
    let bad = validate_tool_params(
        "app_manage_automation",
        &json!({
            "action": "create",
            "name": "Digest",
            "prompt": "Run digest",
            "permissionPolicy": "yolo"
        }),
    );
    assert!(bad.is_err(), "Expected invalid permissionPolicy to be rejected");

    // 3. Handler create defaults to read-only, honors explicit policy, and updates cleanly
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &acp_manager.app_control,
        sink: Some(&sink_dyn),
        calling_session_id: None,
    };

    // Default create -> read-only
    let created_default = handle_manage_automation(
        &ctx,
        json!({
            "action": "create",
            "name": "Default Policy Auto",
            "prompt": "Check status"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(
        created_default["automation"]["permissionPolicy"],
        "read-only"
    );

    // Explicit allow-all create
    let created_allow = handle_manage_automation(
        &ctx,
        json!({
            "action": "create",
            "name": "Daily Digest",
            "prompt": "Run gh pr list and notify_user",
            "permissionPolicy": "allow-all"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    let auto_id = created_allow["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(created_allow["automation"]["permissionPolicy"], "allow-all");

    // Update to deny-all
    let updated = handle_manage_automation(
        &ctx,
        json!({
            "action": "update",
            "automationId": auto_id,
            "permissionPolicy": "deny-all"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(updated["automation"]["permissionPolicy"], "deny-all");
    let persisted = get_automation(&db, &auto_id).await.unwrap();
    assert_eq!(persisted.permission_policy, "deny-all");

    // Handler rejects invalid permissionPolicy on create and update
    let bad_create = handle_manage_automation(
        &ctx,
        json!({
            "action": "create",
            "name": "Bad Policy",
            "prompt": "Test",
            "permissionPolicy": "allow-everything"
        })
        .as_object()
        .unwrap(),
    )
    .await;
    assert!(bad_create.is_err());

    let bad_update = handle_manage_automation(
        &ctx,
        json!({
            "action": "update",
            "automationId": auto_id,
            "permissionPolicy": "bad-policy"
        })
        .as_object()
        .unwrap(),
    )
    .await;
    assert!(bad_update.is_err());
}

#[tokio::test]
async fn app_manage_automation_config_options_create_update_and_queued_mode() {
    // 1. Schema exposes configOptions and the enqueue_task execution mode
    let defs_val = app_control_tool_definitions_for_config(true);
    let defs = defs_val.as_array().expect("tool definitions should be an array");
    let manage_auto = defs
        .iter()
        .find(|t| t.get("name").and_then(|v| v.as_str()) == Some("app_manage_automation"))
        .expect("app_manage_automation tool definition should exist");
    let props = &manage_auto["inputSchema"]["properties"];
    assert_eq!(props["configOptions"]["type"], "object");
    assert!(props["executionMode"]["enum"]
        .as_array()
        .unwrap()
        .contains(&json!("enqueue_task")));

    // 2. Validator accepts configOptions and queuedTaskExecutionMode; rejects bad shapes/values
    let ok = validate_tool_params(
        "app_manage_automation",
        &json!({
            "action": "create",
            "name": "Queued Digest",
            "prompt": "Run digest",
            "executionMode": "enqueue_task",
            "projectId": "proj-1",
            "configOptions": {
                "model": "claude-opus-4-1",
                "thinking": "high",
                "queuedTaskExecutionMode": "teamwork"
            }
        }),
    );
    assert!(ok.is_ok(), "Expected configOptions to validate: {:?}", ok);
    let bad_mode = validate_tool_params(
        "app_manage_automation",
        &json!({
            "action": "create",
            "name": "Bad Queued Mode",
            "prompt": "Run digest",
            "configOptions": { "queuedTaskExecutionMode": "parallel" }
        }),
    );
    assert!(bad_mode.is_err());
    let bad_shape = validate_tool_params(
        "app_manage_automation",
        &json!({
            "action": "create",
            "name": "Bad Options",
            "prompt": "Run digest",
            "configOptions": { "model": 42 }
        }),
    );
    assert!(bad_shape.is_err());

    // 3. Handler persists configOptions on create and update, preserves them when omitted
    let db = init_memory_db().await.unwrap();
    let project = create_project(
        &db,
        "Automation Config Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp_manager),
        app_control: &acp_manager.app_control,
        sink: Some(&sink_dyn),
        calling_session_id: None,
    };

    let created = handle_manage_automation(
        &ctx,
        json!({
            "action": "create",
            "name": "Queued Config Auto",
            "prompt": "Run queued work",
            "executionMode": "enqueue_task",
            "projectId": project.id,
            "configOptions": {
                "model": "claude-opus-4-1",
                "effort": "high",
                "queuedTaskExecutionMode": "teamwork"
            }
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    let auto_id = created["automation"]["id"].as_str().unwrap().to_string();
    let created_cfg: Value =
        serde_json::from_str(created["automation"]["configOptionsJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        created_cfg,
        json!({
            "model": "claude-opus-4-1",
            "effort": "high",
            "queuedTaskExecutionMode": "teamwork"
        })
    );

    // Update replaces configOptions
    let updated = handle_manage_automation(
        &ctx,
        json!({
            "action": "update",
            "automationId": auto_id,
            "configOptions": {
                "model": "claude-sonnet-4-5",
                "queuedTaskExecutionMode": "prompt"
            }
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    let updated_cfg: Value =
        serde_json::from_str(updated["automation"]["configOptionsJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        updated_cfg,
        json!({
            "model": "claude-sonnet-4-5",
            "queuedTaskExecutionMode": "prompt"
        })
    );
    let persisted = get_automation(&db, &auto_id).await.unwrap();
    assert_eq!(persisted.execution_mode, "enqueue_task");
    let persisted_cfg: Value = serde_json::from_str(&persisted.config_options_json).unwrap();
    assert_eq!(persisted_cfg, updated_cfg);

    // Update without configOptions preserves existing config
    let toggled = handle_manage_automation(
        &ctx,
        json!({
            "action": "update",
            "automationId": auto_id,
            "enabled": false
        })
        .as_object()
        .unwrap(),
    )
    .await
    .unwrap();
    let preserved_cfg: Value =
        serde_json::from_str(toggled["automation"]["configOptionsJson"].as_str().unwrap()).unwrap();
    assert_eq!(preserved_cfg, updated_cfg);

    // Invalid queuedTaskExecutionMode rejected even when the handler is called directly
    let bad_update = handle_manage_automation(
        &ctx,
        json!({
            "action": "update",
            "automationId": auto_id,
            "configOptions": { "queuedTaskExecutionMode": "invalid" }
        })
        .as_object()
        .unwrap(),
    )
    .await;
    assert!(bad_update.is_err());
}

#[tokio::test]
async fn evaluate_prompt_run_output_marks_empty_output_as_failed_with_diagnostic() {
    let db = init_memory_db().await.unwrap();
    let session = create_session(&db, None, "[Cron] Empty Output Test".to_string(), None)
        .await
        .unwrap();

    // 1. Empty turn output + no persisted assistant messages / tool calls -> Err diagnostic
    let err = evaluate_prompt_run_output(&db, &session.id, "   ", false)
        .await
        .unwrap_err();
    assert_eq!(err, EMPTY_OUTPUT_DIAGNOSTIC_ERROR);

    // 2. Cancelled with empty output -> Err mentioning cancelled
    let cancelled_err = evaluate_prompt_run_output(&db, &session.id, "", true)
        .await
        .unwrap_err();
    assert!(cancelled_err.contains("cancelled"));

    // 3. Empty text output but recorded tool call -> Ok summary
    let now = Utc::now();
    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES (?, ?, 'tool', ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&session.id)
    .bind(json!({ "id": "tc-1", "name": "notify_user", "status": "completed" }).to_string())
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let tool_only = evaluate_prompt_run_output(&db, &session.id, "", false)
        .await
        .unwrap();
    assert!(tool_only.contains("1 tool call(s)"));

    // 4. Non-empty assistant output -> Ok summary
    let ok = evaluate_prompt_run_output(&db, &session.id, "Digest sent to inbox.", false)
        .await
        .unwrap();
    assert_eq!(ok, "Digest sent to inbox.");
}

#[tokio::test]
async fn managed_headless_prompt_enforces_permission_policies_and_streams_live() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    // Create a project with `allow_all` so we verify the automation's own
    // `read-only` / `deny-all` policy takes precedence over project settings.
    let project = create_project(
        &db,
        "Policy Precedence Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        Some("allow_all".to_string()),
    )
    .await
    .unwrap();

    // Case A: allow-all -> approves both read_file and bash, streams delta + stop, persists assistant message
    let transport_allow = PermissionProbingMockTransport::new(Some("Daily digest complete."));
    let sid_allow = setup_managed_session(
        &db,
        &acp_manager,
        Some(project.id.clone()),
        transport_allow.clone(),
    )
    .await;

    let outcome_allow = send_managed_headless_prompt(
        Some(sink_dyn.clone()),
        &db,
        &acp_manager,
        sid_allow.clone(),
        "Generate daily digest".to_string(),
        HeadlessPermissionPolicy::AllowAll,
        None,
        HashMap::new(),
        Duration::from_secs(10),
    )
    .await
    .unwrap();

    assert!(!outcome_allow.cancelled);
    assert_eq!(outcome_allow.output_text, "Daily digest complete.");
    assert!(acp_manager.pending_permissions.lock().await.is_empty());
    assert!(
        !acp_manager
            .session_headless_policies
            .lock()
            .await
            .contains_key(&sid_allow),
        "Headless policy should be cleaned up after turn finishes"
    );

    let outcomes_a = transport_allow.outcomes();
    assert_eq!(outcomes_a.len(), 2);
    assert_eq!(outcomes_a[0].0, "read_file");
    assert_eq!(outcomes_a[0].1["outcome"]["optionId"], "allow_once");
    assert_eq!(outcomes_a[1].0, "bash");
    assert_eq!(outcomes_a[1].1["outcome"]["optionId"], "allow_once");

    // Verify live prompt-update streaming events were emitted
    let prompt_events: Vec<Value> = sink
        .events()
        .into_iter()
        .filter(|(ev, p)| {
            ev == "prompt-update" && p.get("session_id").and_then(|v| v.as_str()) == Some(&sid_allow)
        })
        .map(|(_, p)| p)
        .collect();
    assert!(
        prompt_events.iter().any(|p| p["type"] == "delta"),
        "Expected live streaming delta event"
    );
    assert!(
        prompt_events.iter().any(|p| p["type"] == "stop"),
        "Expected live stop event"
    );

    // Verify assistant message was persisted in session history
    let msgs = list_messages_for_session(&db, sid_allow.clone())
        .await
        .unwrap();
    assert!(
        msgs.iter()
            .any(|m| m.role == "assistant" && m.content.contains("Daily digest complete.")),
        "Expected persisted assistant message"
    );

    // Case B: read-only -> approves read_file, auto-denies bash (overriding project allow_all)
    let transport_ro = PermissionProbingMockTransport::new(Some("Read-only report."));
    let sid_ro = setup_managed_session(
        &db,
        &acp_manager,
        Some(project.id.clone()),
        transport_ro.clone(),
    )
    .await;

    let outcome_ro = send_managed_headless_prompt(
        Some(sink_dyn.clone()),
        &db,
        &acp_manager,
        sid_ro.clone(),
        "Inspect repo".to_string(),
        HeadlessPermissionPolicy::ReadOnly,
        None,
        HashMap::new(),
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert_eq!(outcome_ro.output_text, "Read-only report.");
    let outcomes_b = transport_ro.outcomes();
    assert_eq!(outcomes_b[0].0, "read_file");
    assert_eq!(outcomes_b[0].1["outcome"]["optionId"], "allow_once");
    assert_eq!(outcomes_b[1].0, "bash");
    assert_eq!(outcomes_b[1].1["outcome"]["optionId"], "reject_once");

    // Case C: deny-all + empty agent output -> denies both tools and evaluate_prompt_run_output fails
    let transport_deny = PermissionProbingMockTransport::new(None);
    let sid_deny = setup_managed_session(
        &db,
        &acp_manager,
        Some(project.id.clone()),
        transport_deny.clone(),
    )
    .await;

    let outcome_deny = send_managed_headless_prompt(
        Some(sink_dyn.clone()),
        &db,
        &acp_manager,
        sid_deny.clone(),
        "Blocked run".to_string(),
        HeadlessPermissionPolicy::DenyAll,
        None,
        HashMap::new(),
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(outcome_deny.output_text.trim().is_empty());
    let outcomes_c = transport_deny.outcomes();
    assert_eq!(outcomes_c[0].1["outcome"]["optionId"], "reject_once");
    assert_eq!(outcomes_c[1].1["outcome"]["optionId"], "reject_once");

    let eval_err = evaluate_prompt_run_output(
        &db,
        &sid_deny,
        &outcome_deny.output_text,
        outcome_deny.cancelled,
    )
    .await
    .unwrap_err();
    assert_eq!(eval_err, EMPTY_OUTPUT_DIAGNOSTIC_ERROR);
}
