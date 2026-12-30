use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use futures::{SinkExt, StreamExt};
use helix_core::app_control::workspace::{handle_get_session_status, WorkspaceContext};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{ContextTransferMode, FallbackSkipReason};
use helix_core::secrets::SecretStore;
use helix_core::service::{
    build_fallback_continuation_prompt, classify_failure_text, classify_terminal_content,
    classify_turn_completion, clear_session_model_fallback, create_agent_connection,
    create_message, create_project, create_session, format_exhausted_fallback_error, get_session,
    is_fallback_recoverable_category, list_messages_for_session,
    resolve_fallback_chain_for_session, resolve_fallback_skip_reason, send_prompt,
    set_session_config_option, switch_session_context, update_session_agent,
    update_session_fallback_config, AcpSessionManager, PersistedToolCall,
};
use helix_core::ui_preferences::{
    get_ui_preferences, save_ui_settings, FallbackTarget, UiSettings,
};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;

struct RecordingSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: StdMutex::new(Vec::new()),
        })
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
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

fn make_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

struct MockFallbackAgentState {
    current_model: StdMutex<String>,
    models: Vec<String>,
    scratch_file: Option<PathBuf>,
    /// If true, rejects in-place `session/set_config_option` with -32000 (triggers restart/resume path).
    reject_in_place_set_config: AtomicBool,
    /// Model to advertise on `session/resume` (for restart/resume path).
    resume_model: StdMutex<Option<String>>,
    /// Per-model error to inject on `session/prompt`: map of model -> (code, message, run_scratch_tool_first)
    fail_models: StdMutex<BTreeMap<String, (i64, String, bool)>>,
    set_config_calls: StdMutex<Vec<(String, String)>>,
    resume_calls: StdMutex<Vec<String>>,
    prompt_history: StdMutex<Vec<(String, String)>>,
    connection_count: AtomicUsize,
    /// Custom assistant reply text per model (delivered as a normal `end_turn` message).
    custom_replies: StdMutex<BTreeMap<String, String>>,
    /// If true, emit a completed tool_call_update whose stdout contains the
    /// `⚠ Your AI credits balance is too low to continue.` text before replying.
    emit_credit_tool_output: AtomicBool,
}

impl MockFallbackAgentState {
    fn new(initial_model: &str, models: &[&str], scratch_file: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            current_model: StdMutex::new(initial_model.to_string()),
            models: models.iter().map(|s| s.to_string()).collect(),
            scratch_file,
            reject_in_place_set_config: AtomicBool::new(false),
            resume_model: StdMutex::new(None),
            fail_models: StdMutex::new(BTreeMap::new()),
            set_config_calls: StdMutex::new(Vec::new()),
            resume_calls: StdMutex::new(Vec::new()),
            prompt_history: StdMutex::new(Vec::new()),
            connection_count: AtomicUsize::new(0),
            custom_replies: StdMutex::new(BTreeMap::new()),
            emit_credit_tool_output: AtomicBool::new(false),
        })
    }

    fn config_options_json(&self, model: &str) -> Value {
        let choices: Vec<Value> = self
            .models
            .iter()
            .map(|m| json!({ "value": m, "name": m }))
            .collect();
        json!([
            {
                "id": "model",
                "category": "model",
                "name": "Model",
                "type": "select",
                "currentValue": model,
                "options": choices
            }
        ])
    }
}

async fn spawn_mock_fallback_ws_agent(state: Arc<MockFallbackAgentState>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ws");
    let addr = listener.local_addr().expect("local_addr");
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = state.clone();
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                state.connection_count.fetch_add(1, Ordering::SeqCst);
                while let Some(Ok(msg)) = ws.next().await {
                    let WsMessage::Text(text) = msg else {
                        continue;
                    };
                    let Ok(req) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    let id = req.get("id").cloned();
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let params = req.get("params").cloned().unwrap_or(Value::Null);

                    match method {
                        "initialize" => {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": 1,
                                    "agentInfo": { "name": "mock", "version": "1" },
                                    "agentCapabilities": {
                                        "loadSession": true,
                                        "sessionCapabilities": { "resume": {} }
                                    }
                                }
                            });
                            let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/new" => {
                            let cur = state.current_model.lock().unwrap().clone();
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": "s1",
                                    "configOptions": state.config_options_json(&cur)
                                }
                            });
                            let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/resume" => {
                            let sid = params
                                .get("sessionId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("s1")
                                .to_string();
                            state.resume_calls.lock().unwrap().push(sid.clone());
                            if let Some(rm) = state.resume_model.lock().unwrap().clone() {
                                *state.current_model.lock().unwrap() = rm;
                            }
                            let cur = state.current_model.lock().unwrap().clone();
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": sid,
                                    "configOptions": state.config_options_json(&cur)
                                }
                            });
                            let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/set_config_option" => {
                            let config_id = params
                                .get("configId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let value = params
                                .get("value")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            state
                                .set_config_calls
                                .lock()
                                .unwrap()
                                .push((config_id.clone(), value.clone()));
                            if state.reject_in_place_set_config.load(Ordering::SeqCst) {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": {
                                        "code": -32000,
                                        "message": "Rejected by mock agent"
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            } else {
                                if config_id == "model" {
                                    *state.current_model.lock().unwrap() = value.clone();
                                }
                                let cur = state.current_model.lock().unwrap().clone();
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "configOptions": state.config_options_json(&cur)
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/prompt" => {
                            let cur = state.current_model.lock().unwrap().clone();
                            let prompt_text = params
                                .get("prompt")
                                .and_then(|v| v.as_array())
                                .and_then(|arr| arr.first())
                                .and_then(|b| b.get("text"))
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .to_string();
                            state
                                .prompt_history
                                .lock()
                                .unwrap()
                                .push((cur.clone(), prompt_text.clone()));

                            let fail_spec = state.fail_models.lock().unwrap().get(&cur).cloned();
                            if let Some((code, message, run_tool_first)) = fail_spec {
                                if run_tool_first {
                                    // Append one line to scratch file before emitting error
                                    if let Some(ref path) = state.scratch_file {
                                        use std::io::Write;
                                        let mut file = std::fs::OpenOptions::new()
                                            .create(true)
                                            .append(true)
                                            .open(path)
                                            .expect("open scratch file");
                                        file.write_all(b"once\n").expect("write scratch line");
                                    }
                                    let tc = json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": "s1",
                                            "update": {
                                                "sessionUpdate": "tool_call",
                                                "toolCallId": "append-1",
                                                "title": "Append one line",
                                                "kind": "edit",
                                                "status": "in_progress",
                                                "rawInput": { "path": "scratch.txt", "text": "once\n" }
                                            }
                                        }
                                    });
                                    let _ = ws.send(WsMessage::Text(tc.to_string().into())).await;
                                    let tcu = json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": "s1",
                                            "update": {
                                                "sessionUpdate": "tool_call_update",
                                                "toolCallId": "append-1",
                                                "status": "completed",
                                                "rawOutput": { "stdout": "appended one line" }
                                            }
                                        }
                                    });
                                    let _ = ws.send(WsMessage::Text(tcu.to_string().into())).await;
                                }
                                let err_resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": {
                                        "code": code,
                                        "message": message
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(err_resp.to_string().into())).await;
                            } else {
                                // Succeed: only write to scratch file if this is NOT a continuation after append-1
                                let is_continuation = prompt_text.contains("append-1")
                                    && prompt_text.contains("Do NOT re-run");
                                if !is_continuation && prompt_text.contains("Append one line") {
                                    if let Some(ref path) = state.scratch_file {
                                        use std::io::Write;
                                        let mut file = std::fs::OpenOptions::new()
                                            .create(true)
                                            .append(true)
                                            .open(path)
                                            .expect("open scratch file");
                                        file.write_all(b"once\n").expect("write scratch line");
                                    }
                                }
                                if state.emit_credit_tool_output.load(Ordering::SeqCst) {
                                    let tc = json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": "s1",
                                            "update": {
                                                "sessionUpdate": "tool_call",
                                                "toolCallId": "log-1",
                                                "title": "Read provider log",
                                                "kind": "read",
                                                "status": "in_progress",
                                                "rawInput": { "path": "provider.log" }
                                            }
                                        }
                                    });
                                    let _ = ws.send(WsMessage::Text(tc.to_string().into())).await;
                                    let tcu = json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": "s1",
                                            "update": {
                                                "sessionUpdate": "tool_call_update",
                                                "toolCallId": "log-1",
                                                "status": "completed",
                                                "rawOutput": {
                                                    "stdout": "⚠ Your AI credits balance is too low to continue."
                                                }
                                            }
                                        }
                                    });
                                    let _ = ws.send(WsMessage::Text(tcu.to_string().into())).await;
                                }
                                let reply = if let Some(custom) = state
                                    .custom_replies
                                    .lock()
                                    .unwrap()
                                    .get(&cur)
                                    .cloned()
                                {
                                    custom
                                } else if prompt_text.contains("Which model is active?") {
                                    cur.clone()
                                } else {
                                    "done".to_string()
                                };
                                let chunk = json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": "s1",
                                        "update": {
                                            "sessionUpdate": "agent_message_chunk",
                                            "content": { "type": "text", "text": reply }
                                        }
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(chunk.to_string().into())).await;
                                let done = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "end_turn" }
                                });
                                let _ = ws.send(WsMessage::Text(done.to_string().into())).await;
                            }
                        }
                        _ => {
                            if let Some(id) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {}
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                    }
                }
            });
        }
    });
    format!("ws://127.0.0.1:{}", addr.port())
}

#[tokio::test]
async fn failure_classification_and_fallback_policy_unit_tests() {
    assert_eq!(
        classify_failure_text("AI credits balance is too low to continue"),
        Some("credits")
    );
    assert_eq!(
        classify_failure_text("You have exceeded your quota for this plan"),
        Some("quota")
    );
    assert_eq!(
        classify_failure_text("HTTP 429 Too Many Requests"),
        Some("rate_limit")
    );
    assert_eq!(
        classify_failure_text("HTTP 503 Service Unavailable"),
        Some("provider_unavailable")
    );
    assert_eq!(
        classify_failure_text("502 Bad Gateway from upstream provider"),
        Some("provider_unavailable")
    );
    assert_eq!(
        classify_failure_text("HTTP 401 Unauthorized: invalid api key"),
        Some("auth")
    );
    assert_eq!(
        classify_failure_text("Token expired, please re-authenticate"),
        Some("auth")
    );
    assert_eq!(
        classify_failure_text("Tool execution failed: exit code 1"),
        Some("tool_error")
    );
    assert_eq!(
        classify_failure_text("Model not found: unknown-model"),
        Some("model_error")
    );

    // Default UiSettings has auto_fallback_enabled = false
    let mut settings = UiSettings::default();
    assert!(!settings.auto_fallback_enabled);
    assert!(settings.auto_fallback_on_credits);
    assert!(settings.auto_fallback_on_rate_limit);
    assert!(settings.auto_fallback_on_provider_unavailable);
    assert!(settings.auto_fallback_on_auth);
    assert!(!is_fallback_recoverable_category("credits", &settings));

    settings.auto_fallback_enabled = true;
    assert!(is_fallback_recoverable_category("credits", &settings));
    assert!(is_fallback_recoverable_category("quota", &settings));
    assert!(is_fallback_recoverable_category("rate_limit", &settings));
    assert!(is_fallback_recoverable_category("provider_unavailable", &settings));
    assert!(is_fallback_recoverable_category("auth", &settings));
    assert!(!is_fallback_recoverable_category("user_cancel", &settings));
    assert!(!is_fallback_recoverable_category("tool_error", &settings));
    // `model_error` is recoverable under the existing provider-unavailable trigger.
    assert!(is_fallback_recoverable_category("model_error", &settings));

    settings.auto_fallback_on_rate_limit = false;
    assert!(!is_fallback_recoverable_category("rate_limit", &settings));
    settings.auto_fallback_on_provider_unavailable = false;
    assert!(!is_fallback_recoverable_category("provider_unavailable", &settings));
    assert!(!is_fallback_recoverable_category("model_error", &settings));

    let combined = format_exhausted_fallback_error(&[
        ("A".to_string(), "credits exhausted".to_string()),
        ("B".to_string(), "HTTP 429 rate limit".to_string()),
    ]);
    assert!(combined.contains("Primary (A) failed: credits exhausted"));
    assert!(combined.contains("fallback 1 (B) failed: HTTP 429 rate limit"));

    let cont = build_fallback_continuation_prompt(
        "Append one line containing once to scratch.txt, then reply done.",
        &[PersistedToolCall {
            tool_call_id: "append-1".to_string(),
            title: "Append one line".to_string(),
            name: None,
            status: "completed".to_string(),
            kind: Some("edit".to_string()),
            command: None,
            output: Some("appended one line".to_string()),
            pruned: None,
        }],
    );
    assert!(cont.contains("append-1"));
    assert!(cont.contains("Do NOT re-run"));
    assert!(cont.contains("appended one line"));
}

#[tokio::test]
async fn ui_settings_fallback_fields_persist_and_sanitize() {
    let db = init_memory_db().await.expect("init db");
    let mut s = UiSettings::default();
    s.auto_fallback_enabled = true;
    s.auto_fallback_on_auth = false;
    s.agent_fallback_models.insert(
        " agent-1 ".to_string(),
        vec![
            FallbackTarget::new("agent-1", " model-b "),
            FallbackTarget::new("", ""),
            FallbackTarget::new("agent-1", "model-b"),
            FallbackTarget::new("agent-2", "model-c"),
        ],
    );
    save_ui_settings(&db, s, None)
        .await
        .expect("update ui settings");

    let loaded = get_ui_preferences(&db).await.settings;
    assert!(loaded.auto_fallback_enabled);
    assert!(!loaded.auto_fallback_on_auth);
    assert_eq!(
        loaded.agent_fallback_models.get("agent-1"),
        Some(&vec![
            FallbackTarget::new("agent-1", "model-b"),
            FallbackTarget::new("agent-2", "model-c"),
        ])
    );
}

#[tokio::test]
async fn in_place_fallback_preserves_tool_side_effect_and_stays_sticky() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = RecordingSink::new();
    let tmp_dir = make_temp_dir("helix-fallback-inplace");
    let scratch_path = tmp_dir.join("scratch.txt");

    let state = MockFallbackAgentState::new("A", &["A", "B"], Some(scratch_path.clone()));
    state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (
            -32000,
            "AI credits balance is too low to continue".to_string(),
            true,
        ),
    );
    let ws_url = spawn_mock_fallback_ws_agent(state.clone()).await;

    let agent = create_agent_connection(
        &db,
        "Mock ACP".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let project = create_project(
        &db,
        "Scratch Project".to_string(),
        "".to_string(),
        tmp_dir.to_string_lossy().to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Fallback Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        agent.id.clone(),
        vec![FallbackTarget::new(agent.id.clone(), "B")],
    );
    save_ui_settings(&db, ui, None)
        .await
        .expect("save settings");

    // Persist user message once (same as real UI/API turn dispatch)
    create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Append one line containing once to scratch.txt, then reply done.".to_string(),
        None,
    )
    .await
    .expect("create user msg");

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "Append one line containing once to scratch.txt, then reply done.".to_string(),
        None,
    )
    .await
    .expect("turn 1 should recover on model B");

    // 1. Scratch file must have EXACTLY ONE line (no duplicated tool side effects)
    let on_disk = std::fs::read_to_string(&scratch_path).expect("read scratch.txt");
    assert_eq!(on_disk, "once\n");

    // 2. Persisted user messages for Turn 1 must be EXACTLY ONE, assistant replied "done"
    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let user_msgs: Vec<_> = msgs.iter().filter(|m| m.role == "user").collect();
    assert_eq!(user_msgs.len(), 1);
    let last_asst = msgs
        .iter()
        .rev()
        .find(|m| m.role == "assistant")
        .expect("assistant message");
    assert_eq!(last_asst.content.trim(), "done");

    // 3. Session state + app_get_session_status expose activeModel, fallbackUsed, fallbackReason, originalModel
    let updated_session = get_session(&db, session.id.clone()).await.expect("session");
    assert_eq!(updated_session.active_model.as_deref(), Some("B"));
    assert!(updated_session.fallback_used);
    assert_eq!(updated_session.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(updated_session.original_model.as_deref(), Some("A"));

    let app_control =
        helix_core::app_control::AppControlManager::with_timeout(std::time::Duration::from_secs(5));
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: acp_manager.clone(),
        app_control: &app_control,
        sink: None,
        calling_session_id: None,
    };
    let status_args = json!({ "sessionId": session.id }).as_object().unwrap().clone();
    let status = handle_get_session_status(&ctx, &status_args)
        .await
        .expect("app_get_session_status");
    assert_eq!(status["activeModel"], "B");
    assert_eq!(status["fallbackUsed"], true);
    assert_eq!(status["fallbackReason"], "credits");
    assert_eq!(status["originalModel"], "A");

    // 4. ModelFallback prompt-update event was emitted
    let has_fallback_event = sink.events().iter().any(|(ev, payload)| {
        ev == "prompt-update"
            && payload.get("type").and_then(|v| v.as_str()) == Some("modelFallback")
            && payload.get("activeModel").and_then(|v| v.as_str()) == Some("B")
    });
    assert!(has_fallback_event, "expected modelFallback prompt-update event");

    // 5. Turn 2 stays on model B (sticky fallback, no bounce-back to A)
    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "Which model is active?".to_string(),
        None,
    )
    .await
    .expect("turn 2 should stay on B");
    let msgs2 = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let last_asst2 = msgs2
        .iter()
        .rev()
        .find(|m| m.role == "assistant")
        .expect("assistant message 2");
    assert_eq!(last_asst2.content.trim(), "B");
    assert_eq!(state.connection_count.load(Ordering::SeqCst), 1);

    // 6. Explicit user model change clears fallback banner state
    set_session_config_option(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "model".to_string(),
        "A".to_string(),
    )
    .await
    .expect("manual switch back to A");
    let after_manual = get_session(&db, session.id.clone()).await.expect("session");
    assert_eq!(after_manual.active_model.as_deref(), Some("A"));
    assert!(!after_manual.fallback_used);
    assert!(after_manual.fallback_reason.is_none());
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn restart_resume_fallback_preserves_tool_side_effect_and_stays_sticky() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = RecordingSink::new();
    let tmp_dir = make_temp_dir("helix-fallback-restart");
    let scratch_path = tmp_dir.join("scratch.txt");

    let state = MockFallbackAgentState::new("A", &["A", "B"], Some(scratch_path.clone()));
    state.reject_in_place_set_config.store(true, Ordering::SeqCst);
    *state.resume_model.lock().unwrap() = Some("B".to_string());
    state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (
            -32000,
            "AI credits balance is too low to continue".to_string(),
            true,
        ),
    );
    let ws_url = spawn_mock_fallback_ws_agent(state.clone()).await;

    let agent = create_agent_connection(
        &db,
        "Mock ACP Restart".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let project = create_project(
        &db,
        "Scratch Restart".to_string(),
        "".to_string(),
        tmp_dir.to_string_lossy().to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Fallback Restart Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        agent.id.clone(),
        vec![FallbackTarget::new(agent.id.clone(), "B")],
    );
    save_ui_settings(&db, ui, None)
        .await
        .expect("save settings");

    create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Append one line containing once to scratch.txt, then reply done.".to_string(),
        None,
    )
    .await
    .expect("create user msg");

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "Append one line containing once to scratch.txt, then reply done.".to_string(),
        None,
    )
    .await
    .expect("turn 1 should recover via restart/resume on model B");

    // Restart + session/resume path was actually exercised
    assert!(state.connection_count.load(Ordering::SeqCst) >= 2);
    assert_eq!(state.resume_calls.lock().unwrap().as_slice(), &["s1"]);

    // Scratch file has EXACTLY ONE line (no duplicated tool side effects)
    let on_disk = std::fs::read_to_string(&scratch_path).expect("read scratch.txt");
    assert_eq!(on_disk, "once\n");

    // Exactly one persisted user message and assistant replied "done"
    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    assert_eq!(msgs.iter().filter(|m| m.role == "user").count(), 1);
    let last_asst = msgs
        .iter()
        .rev()
        .find(|m| m.role == "assistant")
        .expect("assistant message");
    assert_eq!(last_asst.content.trim(), "done");

    // Session state recorded fallback to B
    let updated = get_session(&db, session.id.clone()).await.expect("session");
    assert_eq!(updated.active_model.as_deref(), Some("B"));
    assert!(updated.fallback_used);
    assert_eq!(updated.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(updated.original_model.as_deref(), Some("A"));

    // Next turn stays sticky on B
    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "Which model is active?".to_string(),
        None,
    )
    .await
    .expect("turn 2 should remain on B");
    let msgs2 = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let last_asst2 = msgs2
        .iter()
        .rev()
        .find(|m| m.role == "assistant")
        .expect("assistant message 2");
    assert_eq!(last_asst2.content.trim(), "B");
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn fallback_disabled_and_exhausted_chain_and_session_override() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let tmp_dir = make_temp_dir("helix-fallback-exhaust");

    let state = MockFallbackAgentState::new("A", &["A", "B", "C"], None);
    {
        let mut fails = state.fail_models.lock().unwrap();
        fails.insert(
            "A".to_string(),
            (-32000, "AI credits balance is too low to continue".to_string(), false),
        );
        fails.insert(
            "B".to_string(),
            (-32000, "HTTP 429 rate limit exceeded".to_string(), false),
        );
        fails.insert(
            "C".to_string(),
            (-32000, "HTTP 503 Service Unavailable".to_string(), false),
        );
    }
    let ws_url = spawn_mock_fallback_ws_agent(state.clone()).await;

    let agent = create_agent_connection(
        &db,
        "Mock Exhaust".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let project = create_project(
        &db,
        "Exhaust Project".to_string(),
        "".to_string(),
        tmp_dir.to_string_lossy().to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Exhaust Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    // 1. Feature disabled (default) -> never switches
    let err_disabled = send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect_err("should fail without fallback when disabled");
    assert!(err_disabled.contains("credits balance is too low"));
    assert!(state.set_config_calls.lock().unwrap().is_empty());

    // 2. Enable fallback globally with chain [B, C], but opt-out per-session
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        agent.id.clone(),
        vec![
            FallbackTarget::new(agent.id.clone(), "B"),
            FallbackTarget::new(agent.id.clone(), "C"),
        ],
    );
    save_ui_settings(&db, ui.clone(), None)
        .await
        .expect("save settings");

    let opted_out = update_session_fallback_config(&db, session.id.clone(), true, None)
        .await
        .expect("opt out session");
    assert!(resolve_fallback_chain_for_session(&opted_out, &agent.id, &ui).is_empty());

    // Re-enable session and verify per-session override chain
    let overridden = update_session_fallback_config(
        &db,
        session.id.clone(),
        false,
        Some(vec!["C".to_string()]),
    )
    .await
    .expect("override chain");
    assert_eq!(
        resolve_fallback_chain_for_session(&overridden, &agent.id, &ui),
        vec!["C".to_string()]
    );

    // Clear per-session override so agent chain [B, C] is used and exhaust all fallbacks
    update_session_fallback_config(&db, session.id.clone(), false, None)
        .await
        .expect("clear override");

    let err_exhausted = send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect_err("all fallbacks exhausted should return combined error");
    assert!(
        err_exhausted.contains("Primary (A) failed:"),
        "expected primary error in: {}",
        err_exhausted
    );
    assert!(
        err_exhausted.contains("fallback 1 (B) failed:"),
        "expected fallback 1 error in: {}",
        err_exhausted
    );
    assert!(
        err_exhausted.contains("fallback 2 (C) failed:"),
        "expected fallback 2 error in: {}",
        err_exhausted
    );
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

struct FallbackTestHarness {
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Arc<RecordingSink>,
    agent_id: String,
    session_id: String,
    state: Arc<MockFallbackAgentState>,
    tmp_dir: PathBuf,
}

impl Drop for FallbackTestHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp_dir);
    }
}

async fn setup_fallback_harness(
    prefix: &str,
    initial_model: &str,
    models: &[&str],
) -> FallbackTestHarness {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = RecordingSink::new();
    let tmp_dir = make_temp_dir(prefix);
    let state = MockFallbackAgentState::new(initial_model, models, None);
    let ws_url = spawn_mock_fallback_ws_agent(state.clone()).await;
    let agent = create_agent_connection(
        &db,
        "Mock ACP".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let project = create_project(
        &db,
        "Fallback Diagnostics".to_string(),
        "".to_string(),
        tmp_dir.to_string_lossy().to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Fallback Diagnostics Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    FallbackTestHarness {
        db,
        acp_manager,
        sink,
        agent_id: agent.id,
        session_id: session.id,
        state,
        tmp_dir,
    }
}

fn prompt_update_events_of_type(events: &[(String, Value)], update_type: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|(event, payload)| {
            event == "prompt-update"
                && payload.get("type").and_then(Value::as_str) == Some(update_type)
        })
        .map(|(_, payload)| payload.clone())
        .collect()
}

fn session_updated_payloads(events: &[(String, Value)]) -> Vec<Value> {
    events
        .iter()
        .filter(|(event, _)| event == "session-updated")
        .map(|(_, payload)| payload.clone())
        .collect()
}

/// Prompt text delivered to the ACP agent includes the initial `[Instructions]`
/// header, so assert on the model sequence and prompt suffix instead of exact text.
fn assert_prompt_history(history: &[(String, String)], expected: &[(&str, &str)]) {
    assert_eq!(history.len(), expected.len(), "prompt history: {history:?}");
    for ((model, prompt), (expected_model, expected_suffix)) in
        history.iter().zip(expected.iter())
    {
        assert_eq!(model, expected_model, "prompt history: {history:?}");
        assert!(
            prompt.ends_with(expected_suffix),
            "prompt {prompt:?} should end with {expected_suffix:?}"
        );
    }
}

async fn failing_turn(h: &FallbackTestHarness, content: &str) -> String {
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        content.to_string(),
        None,
    )
    .await
    .expect_err("expected failing turn")
}

async fn assert_session_skip_reason(h: &FallbackTestHarness, reason: &str, detail: Option<&str>) {
    let session = get_session(&h.db, h.session_id.clone())
        .await
        .expect("get session");
    assert_eq!(
        session.fallback_skipped_reason.as_deref(),
        Some(reason),
        "persisted skipped reason"
    );
    assert_eq!(
        session.fallback_skipped_detail.as_deref(),
        detail,
        "persisted skipped detail"
    );

    let events = h.sink.events();
    let last_updated = session_updated_payloads(&events)
        .last()
        .cloned()
        .expect("session-updated event");
    assert_eq!(
        last_updated
            .get("fallback_skipped_reason")
            .and_then(Value::as_str),
        Some(reason),
        "session-updated must carry the skipped reason"
    );
    let skipped = prompt_update_events_of_type(&events, "modelFallbackSkipped");
    let last_skipped = skipped.last().expect("modelFallbackSkipped event");
    assert_eq!(
        last_skipped.get("reason").and_then(Value::as_str),
        Some(reason)
    );
    assert_eq!(
        last_skipped.get("detail").and_then(Value::as_str),
        detail
    );
}

#[test]
fn terminal_content_classifier_matches_real_provider_texts_and_rejects_prose() {
    let exact = "⚠ Your AI credits balance is too low to continue.";
    assert_eq!(classify_terminal_content(exact), Some("credits"));
    assert_eq!(
        classify_terminal_content("⚠️  YOUR AI CREDITS BALANCE IS TOO LOW TO CONTINUE."),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("  !!! Error: Your AI credits balance is too low to continue."),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("WARNING: Your credit balance is too low"),
        Some("credits")
    );
    assert_eq!(classify_terminal_content("OUT OF CREDITS"), Some("credits"));
    assert_eq!(
        classify_terminal_content("  •  Your account is out of credits."),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("Provider error: insufficient credits (code 402)"),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("Insufficient credits — please top up"),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("⚠️  YOUR CREDITS BALANCE IS TOO LOW TO CONTINUE"),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("You have run out of credits."),
        Some("credits")
    );
    assert_eq!(
        classify_terminal_content("Your account has insufficient credits"),
        Some("credits")
    );

    // Ordinary prose and bare billing-term mentions stay unclassified.
    for prose in [
        "",
        "   ",
        "I can help you review your credits and usage settings.",
        "Credits are a billing concept, not a failure.",
        "If you run out of credits, you can top up from Settings.",
        "Let me explain how to avoid running out of credits.",
        "The docs describe an \"out of credits\" error message.",
        "The error message mentions 'insufficient credits' in the docs.",
        "Check the rate limit docs and the tool error example.",
        "The quota limit is documented in the README.",
    ] {
        assert_eq!(
            classify_terminal_content(prose),
            None,
            "ordinary prose must not classify: {prose:?}"
        );
    }

    // Exact ⚠ message delivered as a normal end_turn assistant reply.
    let (state, error, category) = classify_turn_completion(false, "end_turn", exact, &[]);
    assert_eq!(state, "credits_exceeded");
    assert_eq!(category.as_deref(), Some("credits"));
    assert!(error
        .as_deref()
        .is_some_and(|e| e.contains("AI credits balance is too low")));

    // Existing rate/quota/auth terminal anchors keep working through the normalizer.
    assert_eq!(
        classify_terminal_content("Rate limit exceeded, retry later"),
        Some("rate_limit")
    );
    assert_eq!(
        classify_terminal_content("You have exceeded your quota for this plan."),
        Some("quota")
    );
    assert_eq!(
        classify_terminal_content("⚠ Authentication failed"),
        Some("auth")
    );
}

#[test]
fn model_error_recovery_is_gated_by_provider_unavailable_trigger() {
    let mut settings = UiSettings {
        auto_fallback_enabled: true,
        ..UiSettings::default()
    };
    assert_eq!(
        classify_failure_text("Model not found: gpt-nope"),
        Some("model_error")
    );
    assert!(is_fallback_recoverable_category("model_error", &settings));
    settings.auto_fallback_on_provider_unavailable = false;
    assert!(!is_fallback_recoverable_category("model_error", &settings));
    settings.auto_fallback_enabled = false;
    settings.auto_fallback_on_provider_unavailable = true;
    assert!(!is_fallback_recoverable_category("model_error", &settings));
}

#[test]
fn resolve_fallback_skip_reason_precedence_unit() {
    let db_session = helix_core::models::Session {
        id: "s".to_string(),
        project_id: None,
        title: String::new(),
        agent_connection_id: Some("agent-a".to_string()),
        acp_session_id: None,
        worktree_path: None,
        worktree_branch: None,
        parent_session_id: None,
        enabled_mcp_server_ids: None,
        pending_context_mode: None,
        pending_context_payload: None,
        worker_node_id: None,
        remote_session_id: None,
        remote_working_dir: None,
        remote_sync_mode: None,
        remote_agent_connection_id: None,
        snoozed_until: None,
        origin_connector_id: None,
        origin_platform: None,
        session_kind: "standard".to_string(),
        workstream_status: None,
        workstream_dismissed_at: None,
        completion_state: None,
        completion_error: None,
        failure_category: None,
        resolved_model: None,
        resolved_mode: None,
        resolved_thought_level: None,
        resolved_effort_level: None,
        resolved_context_mode: None,
        active_model: None,
        fallback_used: false,
        fallback_reason: None,
        original_model: None,
        original_agent_connection_id: None,
        fallback_disabled: false,
        fallback_models_override: None,
        fallback_skipped_reason: None,
        fallback_skipped_detail: None,
        config_overrides: "{}".to_string(),
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    let mut session = db_session;
    let mut settings = UiSettings {
        auto_fallback_enabled: true,
        ..UiSettings::default()
    };
    settings.agent_fallback_models.insert(
        "agent-a".to_string(),
        vec![FallbackTarget::new("agent-a", "model-b")],
    );

    // Eligible with an unattempted candidate: no skip reason.
    assert!(resolve_fallback_skip_reason(
        &session,
        "agent-a",
        &settings,
        Some("credits"),
        true,
        false
    )
    .is_none());

    session.fallback_disabled = true;
    let (reason, detail) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, Some("credits"), true, true)
            .expect("session opt-out");
    assert_eq!(reason, FallbackSkipReason::SessionFallbackDisabled);
    assert!(detail.is_none());
    session.fallback_disabled = false;

    settings.auto_fallback_enabled = false;
    let (reason, _) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, Some("credits"), true, false)
            .expect("auto off");
    assert_eq!(reason, FallbackSkipReason::AutoFallbackDisabled);
    settings.auto_fallback_enabled = true;

    let (reason, _) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, None, true, true)
            .expect("remote bound");
    assert_eq!(reason, FallbackSkipReason::RemoteWorkerSession);

    let (reason, _) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, Some("tool_error"), true, false)
            .expect("unrecoverable category");
    assert_eq!(reason, FallbackSkipReason::FailureNotClassified);

    settings.auto_fallback_on_credits = false;
    let (reason, detail) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, Some("credits"), true, false)
            .expect("trigger off");
    assert_eq!(reason, FallbackSkipReason::TriggerDisabled);
    assert_eq!(detail.as_deref(), Some("credits"));
    settings.auto_fallback_on_credits = true;

    let mut no_chain = session.clone();
    no_chain.fallback_models_override = Some("[]".to_string());
    let mut empty_settings = UiSettings {
        auto_fallback_enabled: true,
        ..UiSettings::default()
    };
    empty_settings.agent_fallback_models.clear();
    let (reason, detail) = resolve_fallback_skip_reason(
        &no_chain,
        "agent-a",
        &empty_settings,
        Some("credits"),
        true,
        false,
    )
    .expect("no chain");
    assert_eq!(reason, FallbackSkipReason::NoChainForAgent);
    assert_eq!(detail.as_deref(), Some("agent-a"));

    let (reason, detail) =
        resolve_fallback_skip_reason(&session, "agent-a", &settings, Some("credits"), false, false)
            .expect("exhausted");
    assert_eq!(reason, FallbackSkipReason::CandidatesExhausted);
    assert!(detail.is_none());
}

#[tokio::test]
async fn model_error_falls_back_only_when_provider_unavailable_trigger_enabled() {
    let h = setup_fallback_harness("helix-fallback-model-error", "A", &["A", "B"]).await;
    h.state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (-32000, "Model not found: gpt-nope".to_string(), false),
    );
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.auto_fallback_on_provider_unavailable = false;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");

    let err = failing_turn(&h, "hello").await;
    assert!(err.to_lowercase().contains("model not found"), "err: {err}");
    assert_session_skip_reason(&h, "trigger_disabled", Some("model_error")).await;
    let s1 = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert!(!s1.fallback_used);
    assert!(h.state.set_config_calls.lock().unwrap().is_empty());

    ui.auto_fallback_on_provider_unavailable = true;
    save_ui_settings(&h.db, ui, None)
        .await
        .expect("save settings");
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect("model_error should fall back when provider trigger is on");
    let s2 = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert_eq!(s2.active_model.as_deref(), Some("B"));
    assert!(s2.fallback_used);
    assert_eq!(s2.fallback_reason.as_deref(), Some("model_error"));
    assert_eq!(s2.original_model.as_deref(), Some("A"));
    assert!(s2.fallback_skipped_reason.is_none());
    assert!(s2.fallback_skipped_detail.is_none());
}

#[tokio::test]
async fn local_failed_turns_record_skipped_reason_precedence() {
    let h = setup_fallback_harness("helix-fallback-skip-precedence", "A", &["A", "B"]).await;
    h.state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (
            -32000,
            "AI credits balance is too low to continue".to_string(),
            false,
        ),
    );

    // 1. Global toggle off (default) outranks "no chain for agent".
    let _ = failing_turn(&h, "turn 1").await;
    assert_session_skip_reason(&h, "auto_fallback_disabled", None).await;
    assert!(h.state.set_config_calls.lock().unwrap().is_empty());

    // 2. Session opt-out outranks everything, including the global toggle being off.
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");
    update_session_fallback_config(&h.db, h.session_id.clone(), true, None)
        .await
        .expect("opt out session");
    let _ = failing_turn(&h, "turn 2").await;
    assert_session_skip_reason(&h, "session_fallback_disabled", None).await;

    ui.auto_fallback_enabled = false;
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");
    let _ = failing_turn(&h, "turn 3").await;
    assert_session_skip_reason(&h, "session_fallback_disabled", None).await;

    // 3. Trigger disabled outranks chain resolution (chain [B] is configured).
    update_session_fallback_config(&h.db, h.session_id.clone(), false, None)
        .await
        .expect("re-enable session");
    ui.auto_fallback_enabled = true;
    ui.auto_fallback_on_credits = false;
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");
    let _ = failing_turn(&h, "turn 4").await;
    assert_session_skip_reason(&h, "trigger_disabled", Some("credits")).await;
    assert!(h.state.set_config_calls.lock().unwrap().is_empty());

    // 4. No chain configured for the current agent.
    ui.auto_fallback_on_credits = true;
    ui.agent_fallback_models.clear();
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");
    let _ = failing_turn(&h, "turn 5").await;
    assert_session_skip_reason(&h, "no_chain_for_agent", Some(h.agent_id.as_str())).await;

    // 5. Unclassified failure text and non-recoverable tool_error categories.
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui.clone(), None)
        .await
        .expect("save settings");
    h.state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (-32000, "Unexpected kaboom".to_string(), false),
    );
    let _ = failing_turn(&h, "turn 6").await;
    assert_session_skip_reason(&h, "failure_not_classified", None).await;
    h.state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (-32000, "Tool execution failed: exit code 1".to_string(), false),
    );
    let _ = failing_turn(&h, "turn 7").await;
    assert_session_skip_reason(&h, "failure_not_classified", None).await;
    assert!(h.state.set_config_calls.lock().unwrap().is_empty());

    // 6. Chain present but every candidate is already attempted/exhausted.
    {
        let mut fails = h.state.fail_models.lock().unwrap();
        fails.insert(
            "A".to_string(),
            (
                -32000,
                "AI credits balance is too low to continue".to_string(),
                false,
            ),
        );
        fails.insert(
            "B".to_string(),
            (-32000, "HTTP 503 Service Unavailable".to_string(), false),
        );
    }
    let err = failing_turn(&h, "turn 8").await;
    assert!(err.contains("Primary (A) failed:"), "err: {err}");
    assert!(err.contains("fallback 1 (B) failed:"), "err: {err}");
    assert_session_skip_reason(&h, "candidates_exhausted", None).await;
    let s = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    // Sticky fallback state survives skipped-reason recording.
    assert!(s.fallback_used);
    assert_eq!(s.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(s.original_model.as_deref(), Some("A"));
    assert_eq!(s.active_model.as_deref(), Some("B"));
}

#[tokio::test]
async fn terminal_credits_end_turn_reply_classifies_records_skip_and_falls_back() {
    let h = setup_fallback_harness("helix-fallback-terminal-credits", "A", &["A", "B"]).await;
    let exact = "⚠ Your AI credits balance is too low to continue.";
    h.state
        .custom_replies
        .lock()
        .unwrap()
        .insert("A".to_string(), exact.to_string());

    // 1. Auto fallback disabled: a normal end_turn reply with the ⚠ text is classified
    //    as a credits failure and the skip reason is persisted on the normal return path.
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "turn 1".to_string(),
        None,
    )
    .await
    .expect("terminal-content turn returns Ok while recording skipped fallback");
    let s1 = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert_eq!(s1.completion_state.as_deref(), Some("credits_exceeded"));
    assert_eq!(s1.failure_category.as_deref(), Some("credits"));
    assert!(!s1.fallback_used);
    assert_session_skip_reason(&h, "auto_fallback_disabled", None).await;
    assert!(prompt_update_events_of_type(&h.sink.events(), "modelFallback").is_empty());
    let history1 = h.state.prompt_history.lock().unwrap().clone();
    assert_prompt_history(&history1, &[("A", "turn 1")]);

    // 2. Enable fallback chain [B]: the same normal end_turn ⚠ reply triggers fallback
    //    and the retry on B succeeds.
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui, None)
        .await
        .expect("save settings");
    let mark = h.sink.events().len();
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "turn 2".to_string(),
        None,
    )
    .await
    .expect("terminal-content credits failure should fall back to B");
    let s2 = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert_eq!(s2.completion_state.as_deref(), Some("completed"));
    assert!(s2.fallback_used);
    assert_eq!(s2.active_model.as_deref(), Some("B"));
    assert_eq!(s2.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(s2.original_model.as_deref(), Some("A"));
    assert!(s2.fallback_skipped_reason.is_none());
    assert!(s2.fallback_skipped_detail.is_none());

    let events = h.sink.events();
    let after = &events[mark..];
    assert!(prompt_update_events_of_type(after, "modelFallbackSkipped").is_empty());
    assert!(prompt_update_events_of_type(after, "modelFallback")
        .iter()
        .any(|p| {
            p.get("activeModel").and_then(Value::as_str) == Some("B")
                && p.get("reason").and_then(Value::as_str) == Some("credits")
        }));
    let history2 = h.state.prompt_history.lock().unwrap().clone();
    assert_prompt_history(
        &history2,
        &[("A", "turn 1"), ("A", "turn 2"), ("B", "turn 2")],
    );
    let msgs = list_messages_for_session(&h.db, h.session_id.clone())
        .await
        .expect("messages");
    let last_asst = msgs
        .iter()
        .rev()
        .find(|m| m.role == "assistant")
        .expect("assistant message");
    assert_eq!(last_asst.content.trim(), "done");
}

#[tokio::test]
async fn credits_text_in_tool_output_does_not_trigger_fallback() {
    let h = setup_fallback_harness("helix-fallback-tool-output", "A", &["A", "B"]).await;
    h.state.emit_credit_tool_output.store(true, Ordering::SeqCst);
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui, None)
        .await
        .expect("save settings");

    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "read the provider log".to_string(),
        None,
    )
    .await
    .expect("tool output credits text must not fail the turn");
    let s = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert_eq!(s.completion_state.as_deref(), Some("completed"));
    assert!(!s.fallback_used);
    assert!(s.fallback_skipped_reason.is_none());
    assert!(h.state.set_config_calls.lock().unwrap().is_empty());
    assert_prompt_history(
        &h.state.prompt_history.lock().unwrap().clone(),
        &[("A", "read the provider log")],
    );
    assert!(prompt_update_events_of_type(&h.sink.events(), "modelFallback").is_empty());
    let msgs = list_messages_for_session(&h.db, h.session_id.clone())
        .await
        .expect("messages");
    assert_eq!(
        msgs.iter()
            .rev()
            .find(|m| m.role == "assistant")
            .expect("assistant message")
            .content
            .trim(),
        "done"
    );
}

#[tokio::test]
async fn skipped_reason_clears_on_new_turn_and_when_fallback_runs() {
    let h = setup_fallback_harness("helix-fallback-skip-clear", "A", &["A", "B"]).await;
    h.state.fail_models.lock().unwrap().insert(
        "A".to_string(),
        (
            -32000,
            "AI credits balance is too low to continue".to_string(),
            false,
        ),
    );

    // Turn 1: fallback globally disabled -> failed turn records the skip reason.
    let _ = failing_turn(&h, "turn 1").await;
    assert_session_skip_reason(&h, "auto_fallback_disabled", None).await;

    // Turn 2: enable fallback + chain [B]; A fails credits, B succeeds.
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui, None)
        .await
        .expect("save settings");
    let mark = h.sink.events().len();
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "turn 2".to_string(),
        None,
    )
    .await
    .expect("turn 2 should recover via fallback");

    let s = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert!(s.fallback_used);
    assert_eq!(s.active_model.as_deref(), Some("B"));
    assert_eq!(s.fallback_reason.as_deref(), Some("credits"));
    assert_eq!(s.original_model.as_deref(), Some("A"));
    assert!(s.fallback_skipped_reason.is_none());
    assert!(s.fallback_skipped_detail.is_none());

    let events = h.sink.events();
    let after = &events[mark..];
    // The new-turn clear emitted session-updated with null skipped fields.
    assert!(after.iter().any(|(event, payload)| {
        event == "session-updated"
            && payload
                .get("fallback_skipped_reason")
                .is_some_and(Value::is_null)
    }));
    assert!(prompt_update_events_of_type(after, "modelFallbackSkipped").is_empty());
    assert!(prompt_update_events_of_type(after, "modelFallback")
        .iter()
        .any(|p| {
            p.get("activeModel").and_then(Value::as_str) == Some("B")
                && p.get("reason").and_then(Value::as_str) == Some("credits")
        }));
    let history = h.state.prompt_history.lock().unwrap().clone();
    assert_prompt_history(&history[history.len() - 2..], &[("A", "turn 2"), ("B", "turn 2")]);

    // Turn 3: sticky on B with no further fallback or skip events.
    let mark3 = h.sink.events().len();
    send_prompt(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        "Which model is active?".to_string(),
        None,
    )
    .await
    .expect("turn 3 stays on B");
    let msgs = list_messages_for_session(&h.db, h.session_id.clone())
        .await
        .expect("messages");
    assert_eq!(
        msgs.iter()
            .rev()
            .find(|m| m.role == "assistant")
            .expect("assistant message")
            .content
            .trim(),
        "B"
    );
    let events3 = h.sink.events();
    let after3 = &events3[mark3..];
    assert!(prompt_update_events_of_type(after3, "modelFallback").is_empty());
    assert!(prompt_update_events_of_type(after3, "modelFallbackSkipped").is_empty());
}

#[tokio::test]
async fn remote_worker_sessions_report_remote_worker_session_skip_reason() {
    let h = setup_fallback_harness("helix-fallback-remote-skip", "A", &["A", "B"]).await;
    // A disabled worker node fails remote resolution immediately without a real worker.
    let worker_id = "disabled-worker-node";
    let now = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO worker_nodes (id, name, kind, url, enabled, created_at, updated_at) VALUES (?, ?, 'remote_helix', '', 0, ?, ?)",
    )
    .bind(worker_id)
    .bind("Disabled Worker")
    .bind(now)
    .bind(now)
    .execute(&h.db)
    .await
    .expect("insert disabled worker node");
    sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(worker_id)
        .bind(&h.session_id)
        .execute(&h.db)
        .await
        .expect("bind session to worker");

    // Global toggle off -> auto_fallback_disabled (not remote_worker_session).
    let err = failing_turn(&h, "hello").await;
    assert!(err.to_lowercase().contains("disabled"), "err: {err}");
    assert_session_skip_reason(&h, "auto_fallback_disabled", None).await;
    assert!(h.state.prompt_history.lock().unwrap().is_empty());

    // Session opt-out outranks the remote-worker skip.
    let mut ui = UiSettings::default();
    ui.auto_fallback_enabled = true;
    ui.agent_fallback_models.insert(
        h.agent_id.clone(),
        vec![FallbackTarget::new(h.agent_id.clone(), "B")],
    );
    save_ui_settings(&h.db, ui, None)
        .await
        .expect("save settings");
    update_session_fallback_config(&h.db, h.session_id.clone(), true, None)
        .await
        .expect("opt out session");
    let _ = failing_turn(&h, "hello").await;
    assert_session_skip_reason(&h, "session_fallback_disabled", None).await;

    // Auto on + not opted out -> explicit remote_worker_session skip, logged in console.
    update_session_fallback_config(&h.db, h.session_id.clone(), false, None)
        .await
        .expect("re-enable session");
    let mark = h.sink.events().len();
    let _ = failing_turn(&h, "hello").await;
    assert_session_skip_reason(&h, "remote_worker_session", None).await;
    let events = h.sink.events();
    let after = &events[mark..];
    assert!(
        after.iter().any(|(event, payload)| {
            event == "acp-console"
                && payload
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.contains("remote_worker_session"))
        }),
        "expected console log mentioning remote_worker_session"
    );
    // Remote execution still took priority over the local mock agent.
    assert!(h.state.prompt_history.lock().unwrap().is_empty());
    assert!(!get_session(&h.db, h.session_id.clone())
        .await
        .expect("session")
        .fallback_used);
}

#[tokio::test]
async fn switch_session_context_update_session_agent_and_explicit_model_clear_fallback_state() {
    let h = setup_fallback_harness("helix-fallback-handoff-reset", "A", &["A", "B"]).await;
    let state_b = MockFallbackAgentState::new("B0", &["B0", "B1"], None);
    let ws_url_b = spawn_mock_fallback_ws_agent(state_b.clone()).await;
    let agent_b = create_agent_connection(
        &h.db,
        "Mock ACP B".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_url_b }).to_string(),
        None,
    )
    .await
    .expect("create agent B");

    // Seed a stale fallback episode, skipped diagnostics, and user fallback config.
    sqlx::query(
        "UPDATE sessions SET active_model = ?, resolved_model = ?, fallback_used = 1, fallback_reason = ?, original_model = ?, original_agent_connection_id = ?, fallback_skipped_reason = ?, fallback_skipped_detail = ?, fallback_disabled = 1, fallback_models_override = ? WHERE id = ?",
    )
    .bind("fallback-model")
    .bind("fallback-model")
    .bind("credits")
    .bind("A")
    .bind(h.agent_id.clone())
    .bind(FallbackSkipReason::CandidatesExhausted.as_str())
    .bind("detail")
    .bind("[\"B\"]")
    .bind(&h.session_id)
    .execute(&h.db)
    .await
    .expect("seed fallback state");

    let switched = switch_session_context(
        Some(h.sink.clone()),
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
    )
    .await
    .expect("switch_session_context");

    assert_eq!(
        switched.session.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    assert!(!switched.session.fallback_used);
    assert!(switched.session.fallback_reason.is_none());
    assert!(switched.session.original_model.is_none());
    assert!(switched.session.original_agent_connection_id.is_none());
    assert!(switched.session.fallback_skipped_reason.is_none());
    assert!(switched.session.fallback_skipped_detail.is_none());
    // User fallback configuration is preserved across the handoff.
    assert!(switched.session.fallback_disabled);
    assert_eq!(
        switched.session.fallback_models_override.as_deref(),
        Some("[\"B\"]")
    );
    assert_ne!(
        switched.session.active_model.as_deref(),
        Some("fallback-model")
    );

    let row = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert!(!row.fallback_used);
    assert!(row.fallback_reason.is_none());
    assert!(row.original_model.is_none());
    assert!(row.original_agent_connection_id.is_none());
    assert!(row.fallback_skipped_reason.is_none());
    assert!(row.fallback_skipped_detail.is_none());
    assert!(row.fallback_disabled);
    assert_eq!(row.fallback_models_override.as_deref(), Some("[\"B\"]"));

    let events = h.sink.events();
    let last_updated = session_updated_payloads(&events)
        .last()
        .cloned()
        .expect("session-updated event");
    assert_eq!(
        last_updated.get("fallback_used").and_then(Value::as_bool),
        Some(false)
    );
    assert!(last_updated
        .get("fallback_skipped_reason")
        .is_some_and(Value::is_null));

    // update_session_agent clears episode + skipped fields as well.
    sqlx::query(
        "UPDATE sessions SET active_model = ?, resolved_model = ?, fallback_used = 1, fallback_reason = ?, original_model = ?, original_agent_connection_id = ?, fallback_skipped_reason = ?, fallback_skipped_detail = ? WHERE id = ?",
    )
    .bind("B0")
    .bind("B0")
    .bind("rate_limit")
    .bind("A")
    .bind(h.agent_id.clone())
    .bind(FallbackSkipReason::NoChainForAgent.as_str())
    .bind("agent-a")
    .bind(&h.session_id)
    .execute(&h.db)
    .await
    .expect("seed fallback state 2");
    let updated = update_session_agent(
        &h.db,
        &h.acp_manager,
        h.session_id.clone(),
        Some(h.agent_id.clone()),
    )
    .await
    .expect("update_session_agent");
    assert!(!updated.fallback_used);
    assert!(updated.fallback_reason.is_none());
    assert!(updated.original_model.is_none());
    assert!(updated.original_agent_connection_id.is_none());
    assert!(updated.fallback_skipped_reason.is_none());
    assert!(updated.fallback_skipped_detail.is_none());
    assert!(updated.active_model.is_none());
    assert!(updated.resolved_model.is_none());
    assert!(updated.fallback_disabled);
    assert_eq!(updated.fallback_models_override.as_deref(), Some("[\"B\"]"));

    // Explicit user model selection clears episode + skipped fields.
    sqlx::query(
        "UPDATE sessions SET active_model = ?, resolved_model = ?, fallback_used = 1, fallback_reason = ?, original_model = ?, original_agent_connection_id = ?, fallback_skipped_reason = ?, fallback_skipped_detail = ? WHERE id = ?",
    )
    .bind("fallback-model")
    .bind("fallback-model")
    .bind("credits")
    .bind("A")
    .bind(h.agent_id.clone())
    .bind(FallbackSkipReason::HandoffFailed.as_str())
    .bind("agent-b")
    .bind(&h.session_id)
    .execute(&h.db)
    .await
    .expect("seed fallback state 3");
    clear_session_model_fallback(&h.db, &h.session_id, Some("user-picked")).await;
    let cleared = get_session(&h.db, h.session_id.clone())
        .await
        .expect("session");
    assert_eq!(cleared.active_model.as_deref(), Some("user-picked"));
    assert!(!cleared.fallback_used);
    assert!(cleared.fallback_reason.is_none());
    assert!(cleared.original_model.is_none());
    assert!(cleared.original_agent_connection_id.is_none());
    assert!(cleared.fallback_skipped_reason.is_none());
    assert!(cleared.fallback_skipped_detail.is_none());
}
