use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use futures::{SinkExt, StreamExt};
use helix_core::app_control::workspace::{handle_get_session_status, WorkspaceContext};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    build_fallback_continuation_prompt, classify_failure_text, create_agent_connection,
    create_message, create_project, create_session, format_exhausted_fallback_error, get_session,
    is_fallback_recoverable_category, list_messages_for_session,
    resolve_fallback_chain_for_session, send_prompt, set_session_config_option,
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
                                let reply = if prompt_text.contains("Which model is active?") {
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
    assert!(!is_fallback_recoverable_category("model_error", &settings));

    settings.auto_fallback_on_rate_limit = false;
    assert!(!is_fallback_recoverable_category("rate_limit", &settings));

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
