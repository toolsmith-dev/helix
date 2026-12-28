use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use helix_core::acp::protocol::{
    AvailableCommand, ConfigOptionChoice, SessionConfigOption,
};
use helix_core::app_control::workspace::{handle_create_session, WorkspaceContext};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    self, connect_acp_session, create_agent_connection, create_session,
    find_session_config_option, resolve_session_config_options, send_prompt,
    set_session_config_option, AcpSessionManager,
};
use serde_json::{json, Value};
use sqlx::query;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

const DEFAULT_MODEL: &str = "provider-x/model-x";
const CHOSEN_MODEL: &str = "provider-y/model-y";
const EXTRA_MODEL: &str = "provider-z/model-z";

fn model_choice(value: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: format!("Model {}", value),
        description: None,
        group: None,
    }
}

fn mock_catalog(models: &[&str], current_model: &str) -> Vec<SessionConfigOption> {
    vec![
        SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: current_model.to_string(),
            options: models.iter().map(|m| model_choice(m)).collect(),
        },
        SessionConfigOption {
            id: "mode".to_string(),
            name: "Mode".to_string(),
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
                    name: "Plan".to_string(),
                    description: None,
                    group: None,
                },
            ],
        },
        SessionConfigOption {
            id: "thought_level".to_string(),
            name: "Thought level".to_string(),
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
    ]
}

fn default_catalog() -> Vec<SessionConfigOption> {
    mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL], DEFAULT_MODEL)
}

fn option_value(options: &[SessionConfigOption], selector: &str) -> Option<String> {
    find_session_config_option(options, selector).map(|o| o.current_value.clone())
}

fn parse_overrides(raw: &str) -> HashMap<String, String> {
    serde_json::from_str(raw).unwrap_or_default()
}

struct MockAgentState {
    initialize_count: AtomicUsize,
    session_new_count: AtomicUsize,
    session_resume_count: AtomicUsize,
    set_config_calls: StdMutex<Vec<(String, String, String)>>,
    reject_set_config: AtomicBool,
    resume_error: StdMutex<Option<String>>,
    new_options: StdMutex<Vec<SessionConfigOption>>,
    resume_options: StdMutex<Vec<SessionConfigOption>>,
    available_commands: StdMutex<Vec<AvailableCommand>>,
}

impl MockAgentState {
    fn new(new_options: Vec<SessionConfigOption>, resume_options: Vec<SessionConfigOption>) -> Arc<Self> {
        Arc::new(Self {
            initialize_count: AtomicUsize::new(0),
            session_new_count: AtomicUsize::new(0),
            session_resume_count: AtomicUsize::new(0),
            set_config_calls: StdMutex::new(Vec::new()),
            reject_set_config: AtomicBool::new(false),
            resume_error: StdMutex::new(None),
            new_options: StdMutex::new(new_options),
            resume_options: StdMutex::new(resume_options),
            available_commands: StdMutex::new(Vec::new()),
        })
    }

    fn set_config_calls(&self) -> Vec<(String, String, String)> {
        self.set_config_calls.lock().unwrap().clone()
    }
}

struct MockAcpAgent {
    url: String,
}

async fn start_mock_acp_agent(state: Arc<MockAgentState>) -> MockAcpAgent {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state_loop = Arc::clone(&state);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = Arc::clone(&state_loop);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut current_options: Vec<SessionConfigOption> = Vec::new();
                while let Some(Ok(msg)) = ws.next().await {
                    let WsMessage::Text(text) = msg else { continue };
                    let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    let method = req
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let id = req.get("id").cloned();
                    match method.as_str() {
                        "initialize" => {
                            state.initialize_count.fetch_add(1, Ordering::SeqCst);
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "protocolVersion": 1,
                                        "agentInfo": { "name": "mock-omp", "version": "1.0" },
                                        "agentCapabilities": {
                                            "loadSession": true,
                                            "sessionCapabilities": {
                                                "resume": {},
                                                "load": {},
                                                "list": {}
                                            },
                                            "promptCapabilities": { "image": true }
                                        }
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/new" => {
                            state.session_new_count.fetch_add(1, Ordering::SeqCst);
                            current_options = state.new_options.lock().unwrap().clone();
                            let commands = state.available_commands.lock().unwrap().clone();
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "sessionId": format!("acp-new-{}", Uuid::new_v4()),
                                        "configOptions": current_options,
                                        "availableCommands": commands
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/resume" | "session/load" => {
                            state.session_resume_count.fetch_add(1, Ordering::SeqCst);
                            let error = state.resume_error.lock().unwrap().clone();
                            if let (Some(id_val), Some(message)) = (id.clone(), error) {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "error": { "code": -32000, "message": message }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                                continue;
                            }
                            current_options = state.resume_options.lock().unwrap().clone();
                            let commands = state.available_commands.lock().unwrap().clone();
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("acp-resumed")
                                .to_string();
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "sessionId": sid,
                                        "configOptions": current_options,
                                        "availableCommands": commands
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/set_config_option" => {
                            let params = req.get("params").cloned().unwrap_or(Value::Null);
                            let sid = params
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let cfg = params
                                .get("configId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let val = params
                                .get("value")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            state
                                .set_config_calls
                                .lock()
                                .unwrap()
                                .push((sid, cfg.clone(), val.clone()));
                            if let Some(id_val) = id {
                                if state.reject_set_config.load(Ordering::SeqCst) {
                                    let resp = json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "error": { "code": -32000, "message": "Rejected by mock agent" }
                                    });
                                    let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                                } else {
                                    for opt in &mut current_options {
                                        if opt.id == cfg {
                                            opt.current_value = val.clone();
                                        }
                                    }
                                    let resp = json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": { "configOptions": current_options }
                                    });
                                    let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                                }
                            }
                        }
                        "session/prompt" => {
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("acp")
                                .to_string();
                            let chunk = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": "ok" }
                                    }
                                }
                            });
                            let _ = ws.send(WsMessage::Text(chunk.to_string().into())).await;
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": { "stopReason": "end_turn" }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        _ => {
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "error": { "code": -32601, "message": format!("Unsupported method: {}", method) }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                    }
                }
            });
        }
    });
    MockAcpAgent {
        url: format!("ws://{}/acp", addr),
    }
}

#[derive(Default)]
struct RecordingSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingSink {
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

fn config_options_from_prompt_event(
    payload: &Value,
) -> Option<Vec<SessionConfigOption>> {
    let raw = payload.get("configOptions")?.clone();
    serde_json::from_value(raw).ok()
}

fn latest_config_options_event(
    sink: &RecordingSink,
    session_id: &str,
) -> Option<Vec<SessionConfigOption>> {
    let events = sink.events();
    events.iter().rev().find_map(|(name, payload)| {
        if name == "prompt-update"
            && payload.get("session_id").and_then(Value::as_str) == Some(session_id)
            && payload.get("type").and_then(Value::as_str) == Some("configOptions")
        {
            config_options_from_prompt_event(payload)
        } else {
            None
        }
    })
}

async fn wait_for_config_options_event(
    sink: &Arc<RecordingSink>,
    session_id: &str,
    timeout_ms: u64,
    predicate: impl Fn(&[SessionConfigOption]) -> bool,
) -> Option<Vec<SessionConfigOption>> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if let Some(opts) = latest_config_options_event(sink, session_id) {
            if predicate(&opts) {
                return Some(opts);
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn insert_message(db: &sqlx::SqlitePool, session_id: &str, role: &str, content: &str) {
    query("INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, '[]', ?)")
        .bind(Uuid::new_v4().to_string())
        .bind(session_id)
        .bind(role)
        .bind(content)
        .bind(chrono::Utc::now())
        .execute(db)
        .await
        .unwrap();
}

fn ephemeral_manager() -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )))
}

async fn create_mock_agent(db: &sqlx::SqlitePool, mock: &MockAcpAgent) -> helix_core::models::AgentConnection {
    create_agent_connection(
        db,
        "Mock OMP".to_string(),
        "websocket".to_string(),
        json!({ "url": mock.url }).to_string(),
        Some(json!({ "model": DEFAULT_MODEL }).to_string()),
    )
    .await
    .unwrap()
}

async fn catalog_row_count(db: &sqlx::SqlitePool, agent_id: &str) -> i64 {
    let (count,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(agent_id)
    .fetch_one(db)
    .await
    .unwrap();
    count
}

#[tokio::test]
async fn set_session_config_option_and_create_session_persist_overrides_in_db() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let acp = ephemeral_manager();
    acp.probed_options
        .lock()
        .await
        .insert(agent.id.clone(), default_catalog());

    // Lazily set an override on an idle session (no live ACP process).
    let session = create_session(&db, None, "Idle Override".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    let updated = set_session_config_option(
        None,
        &db,
        &acp,
        session.id.clone(),
        "model".to_string(),
        CHOSEN_MODEL.to_string(),
    )
    .await
    .unwrap();
    assert_eq!(option_value(&updated, "model").as_deref(), Some(CHOSEN_MODEL));

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(
        parse_overrides(&stored.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(CHOSEN_MODEL),
        "set_session_config_option must persist config_overrides to DB"
    );

    // Create-time overrides from the app-control create path must persist too.
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &acp.app_control,
        sink: None,
        calling_session_id: None,
    };
    let args = json!({
        "standalone": true,
        "title": "Created With Model",
        "agentId": agent.id,
        "model": CHOSEN_MODEL
    });
    let created = handle_create_session(&ctx, args.as_object().unwrap())
        .await
        .unwrap();
    let created_id = created["session"]["id"]
        .as_str()
        .expect("created session id")
        .to_string();
    let created_row = service::get_session(&db, created_id.clone()).await.unwrap();
    assert_eq!(created_row.resolved_model.as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(
        parse_overrides(&created_row.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(CHOSEN_MODEL),
        "handle_create_session must persist create-time overrides to DB"
    );
}

#[tokio::test]
async fn resume_keeps_session_model_and_applies_persisted_overrides_without_agent_default() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL], CHOSEN_MODEL));
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;

    let session = create_session(&db, None, "Resume Model".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    insert_message(&db, &session.id, "user", "earlier question").await;
    insert_message(&db, &session.id, "assistant", "earlier answer").await;

    // User picks CHOSEN_MODEL in the first app run (in-memory map then DB).
    let acp_first = ephemeral_manager();
    acp_first
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), default_catalog());
    set_session_config_option(
        None,
        &db,
        &acp_first,
        session.id.clone(),
        "model".to_string(),
        CHOSEN_MODEL.to_string(),
    )
    .await
    .unwrap();
    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        parse_overrides(&stored.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(CHOSEN_MODEL)
    );
    query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("omp-existing-session")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // Simulated restart: brand new manager, empty in-memory overrides/probed caches.
    let acp_restarted = ephemeral_manager();
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    send_prompt(
        Some(sink_dyn),
        &db,
        &acp_restarted,
        session.id.clone(),
        "continue".to_string(),
        None,
    )
    .await
    .expect("send_prompt after restart");

    assert_eq!(
        mock_state.session_resume_count.load(Ordering::SeqCst),
        1,
        "existing ACP session should be resumed"
    );
    assert_eq!(
        mock_state.session_new_count.load(Ordering::SeqCst),
        0,
        "resume should not fall back to session/new"
    );

    let calls = mock_state.set_config_calls();
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "resumed session must NOT re-apply the agent default model: {:?}",
        calls
    );

    let after = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        after.resolved_model.as_deref(),
        Some(CHOSEN_MODEL),
        "session model must remain the user's choice after resume"
    );

    let cached_opts = {
        let sessions = acp_restarted.sessions.lock().await;
        sessions
            .get(&session.id)
            .expect("resumed session cached")
            .config_options
            .clone()
    };
    assert_eq!(
        option_value(&cached_opts, "model").as_deref(),
        Some(CHOSEN_MODEL)
    );

    let emitted = latest_config_options_event(&sink, &session.id)
        .expect("ensure_acp_session must emit PromptUpdate::ConfigOptions after resume");
    assert_eq!(option_value(&emitted, "model").as_deref(), Some(CHOSEN_MODEL));

    // Live set_config_option branch must persist overrides to DB as well.
    set_session_config_option(
        None,
        &db,
        &acp_restarted,
        session.id.clone(),
        "model".to_string(),
        DEFAULT_MODEL.to_string(),
    )
    .await
    .unwrap();
    let after_live_change = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        parse_overrides(&after_live_change.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(DEFAULT_MODEL),
        "live set_session_config_option must persist override"
    );
    assert_eq!(
        after_live_change.resolved_model.as_deref(),
        Some(DEFAULT_MODEL)
    );
}

#[tokio::test]
async fn new_session_applies_agent_default_or_persisted_override_after_restart() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;

    // Brand new session with no override gets the agent default.
    let default_session = create_session(
        &db,
        None,
        "Default New".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();
    send_prompt(
        None,
        &db,
        &acp,
        default_session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .unwrap();
    assert!(
        mock_state
            .set_config_calls()
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "new session must apply the agent default model"
    );
    let default_row = service::get_session(&db, default_session.id.clone()).await.unwrap();
    assert_eq!(default_row.resolved_model.as_deref(), Some(DEFAULT_MODEL));

    // User chooses CHOSEN_MODEL before the first prompt, then restarts.
    let override_session = create_session(
        &db,
        None,
        "Override Before Prompt".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    acp.probed_options
        .lock()
        .await
        .insert(agent.id.clone(), default_catalog());
    set_session_config_option(
        None,
        &db,
        &acp,
        override_session.id.clone(),
        "model".to_string(),
        CHOSEN_MODEL.to_string(),
    )
    .await
    .unwrap();

    let acp_restarted = ephemeral_manager();
    let calls_before = mock_state.set_config_calls().len();
    send_prompt(
        None,
        &db,
        &acp_restarted,
        override_session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .unwrap();
    let new_calls: Vec<_> = mock_state.set_config_calls().into_iter().skip(calls_before).collect();
    assert!(
        new_calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "new session should apply persisted override: {:?}",
        new_calls
    );
    assert!(
        !new_calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "persisted override must supersede agent default on new session: {:?}",
        new_calls
    );
    let override_row = service::get_session(&db, override_session.id.clone()).await.unwrap();
    assert_eq!(override_row.resolved_model.as_deref(), Some(CHOSEN_MODEL));
}

#[tokio::test]
async fn connect_and_resolve_use_persisted_resolved_config_not_agent_default() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;

    let session = create_session(&db, None, "Persisted Model".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    query(
        "UPDATE sessions SET resolved_model = ?, resolved_mode = ?, resolved_thought_level = ?, resolved_effort_level = ? WHERE id = ?",
    )
    .bind(CHOSEN_MODEL)
    .bind("plan")
    .bind("high")
    .bind("high")
    .bind(&session.id)
    .execute(&db)
    .await
    .unwrap();

    let acp = ephemeral_manager();
    let connected = connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(
        option_value(&connected, "model").as_deref(),
        Some(CHOSEN_MODEL),
        "connect_acp_session must return persisted session model, not agent default"
    );
    assert_eq!(option_value(&connected, "mode").as_deref(), Some("plan"));
    assert_eq!(option_value(&connected, "thought_level").as_deref(), Some("high"));
    assert!(
        !acp.sessions.lock().await.contains_key(&session.id),
        "non-live connect must not spawn a live agent session"
    );
    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        stored.resolved_model.as_deref(),
        Some(CHOSEN_MODEL),
        "connect_acp_session must not overwrite persisted resolved model with default"
    );

    let resolved = resolve_session_config_options(
        &db,
        &acp,
        &stored,
        Some(Duration::from_secs(1)),
    )
    .await;
    assert_eq!(option_value(&resolved, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(option_value(&resolved, "mode").as_deref(), Some("plan"));
    assert_eq!(option_value(&resolved, "thought_level").as_deref(), Some("high"));

    // Brand-new session with no persisted resolved values still falls back to defaults.
    let brand_new = create_session(&db, None, "Brand New".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    let fresh_opts = connect_acp_session(None, &db, &acp, brand_new.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&fresh_opts, "model").as_deref(), Some(DEFAULT_MODEL));
    let fresh_row = service::get_session(&db, brand_new.id.clone()).await.unwrap();
    assert_eq!(fresh_row.resolved_model.as_deref(), Some(DEFAULT_MODEL));

    // A persisted value missing from the current catalog must not crash and should
    // remain the displayed currentValue.
    let stale_session = create_session(&db, None, "Stale Model".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind(EXTRA_MODEL)
        .bind(&stale_session.id)
        .execute(&db)
        .await
        .unwrap();
    let stale_opts = connect_acp_session(None, &db, &acp, stale_session.id.clone())
        .await
        .unwrap();
    assert_eq!(
        option_value(&stale_opts, "model").as_deref(),
        Some(EXTRA_MODEL)
    );
}

#[tokio::test]
async fn resume_error_fallback_is_visible_and_preserves_resolved_config() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL], CHOSEN_MODEL));
    *mock_state.resume_error.lock().unwrap() =
        Some("Could not restore model provider-y/model-y".to_string());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;

    let session = create_session(&db, None, "Fallback Resume".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    insert_message(&db, &session.id, "user", "prior question").await;
    insert_message(&db, &session.id, "assistant", "prior answer").await;

    let acp_first = ephemeral_manager();
    acp_first
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), default_catalog());
    set_session_config_option(
        None,
        &db,
        &acp_first,
        session.id.clone(),
        "model".to_string(),
        CHOSEN_MODEL.to_string(),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("omp-unrestorable-session")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp_restarted = ephemeral_manager();
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    send_prompt(
        Some(sink_dyn),
        &db,
        &acp_restarted,
        session.id.clone(),
        "continue".to_string(),
        None,
    )
    .await
    .expect("fallback session should still run the prompt");

    assert_eq!(mock_state.session_resume_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);
    assert!(
        !mock_state
            .set_config_calls()
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "fallback must apply the persisted override, not the agent default"
    );

    let events = sink.events();
    let error_console = events.iter().find(|(name, payload)| {
        name == "acp-console"
            && (payload.get("sessionId").and_then(Value::as_str) == Some(session.id.as_str())
                || payload.get("session_id").and_then(Value::as_str) == Some(session.id.as_str()))
            && payload.get("source").and_then(Value::as_str) == Some("error")
            && payload
                .get("text")
                .and_then(Value::as_str)
                .map(|t| t.contains("Could not resume previous ACP session"))
                .unwrap_or(false)
    });
    assert!(
        error_console.is_some(),
        "resume→new fallback must emit an error-level console entry; events: {:?}",
        events
            .iter()
            .filter(|(name, _)| name == "acp-console")
            .collect::<Vec<_>>()
    );

    let after = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_ne!(
        after.acp_session_id.as_deref(),
        Some("omp-unrestorable-session"),
        "fallback should store the new ACP session id"
    );
    assert_eq!(
        after.resolved_model.as_deref(),
        Some(CHOSEN_MODEL),
        "fallback new session must not overwrite prior resolved model selection"
    );
}

#[tokio::test]
async fn agent_catalog_cache_persists_across_restart_and_skips_probe() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    mock_state.available_commands.lock().unwrap().push(AvailableCommand {
        name: "/compact".to_string(),
        description: "Compact context".to_string(),
        input_hint: None,
    });
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(&db, None, "Catalog Cache".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind(CHOSEN_MODEL)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp1 = ephemeral_manager();
    let first = connect_acp_session(None, &db, &acp1, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&first, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        1,
        "first probe must persist the agent catalog"
    );

    // Simulated restart.
    let acp2 = ephemeral_manager();
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let second = connect_acp_session(Some(sink_dyn), &db, &acp2, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&second, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        1,
        "fresh persisted catalog must not spawn the agent to probe"
    );
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);
    assert!(
        acp2.probed_options.lock().await.contains_key(&agent.id),
        "cached catalog should hydrate probed_options"
    );
    let commands_event = sink.events().into_iter().find(|(name, payload)| {
        name == "prompt-update"
            && payload.get("type").and_then(Value::as_str) == Some("availableCommands")
            && payload
                .get("commands")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().any(|c| c.get("name").and_then(Value::as_str) == Some("/compact")))
                .unwrap_or(false)
    });
    assert!(
        commands_event.is_some(),
        "cached available commands should be replayed on connect"
    );

    let acp3 = ephemeral_manager();
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let resolved = resolve_session_config_options(
        &db,
        &acp3,
        &row,
        Some(Duration::from_secs(1)),
    )
    .await;
    assert_eq!(option_value(&resolved, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        1,
        "resolve_session_config_options must use persisted catalog without probing"
    );
}

#[tokio::test]
async fn stale_agent_catalog_refreshes_once_in_background_and_emits_config_options() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(&db, None, "Stale Catalog".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();
    query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind(CHOSEN_MODEL)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp1 = ephemeral_manager();
    let initial = connect_acp_session(None, &db, &acp1, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&initial, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    // Force the persisted catalog to be stale and change what the agent advertises
    // on a fresh probe.
    query("UPDATE agent_config_catalogs SET fetched_at_ms = 0 WHERE agent_connection_id = ?")
        .bind(&agent.id)
        .execute(&db)
        .await
        .unwrap();
    *mock_state.new_options.lock().unwrap() =
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, EXTRA_MODEL], DEFAULT_MODEL);

    let acp2 = ephemeral_manager();
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let first_cached = connect_acp_session(Some(sink_dyn.clone()), &db, &acp2, session.id.clone())
        .await
        .unwrap();
    let second_cached = connect_acp_session(Some(sink_dyn), &db, &acp2, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&first_cached, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(option_value(&second_cached, "model").as_deref(), Some(CHOSEN_MODEL));

    let refreshed_event = wait_for_config_options_event(&sink, &session.id, 10_000, |opts| {
        let model = find_session_config_option(opts, "model");
        model
            .map(|m| m.options.iter().any(|c| c.value == EXTRA_MODEL))
            .unwrap_or(false)
    })
    .await;
    let refreshed = refreshed_event.expect(
        "stale catalog background refresh must emit PromptUpdate::ConfigOptions with new catalog",
    );
    assert_eq!(
        option_value(&refreshed, "model").as_deref(),
        Some(CHOSEN_MODEL),
        "background refresh emit must re-apply the session's persisted model"
    );
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        2,
        "exactly one background refresh probe should run"
    );
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 2);

    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    let (options_json, fetched_at_ms): (String, i64) = sqlx::query_as(
        "SELECT options_json, fetched_at_ms FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(&agent.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(options_json.contains(EXTRA_MODEL));
    assert!(fetched_at_ms > 0);
}

#[tokio::test]
async fn agent_connection_update_and_delete_invalidate_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(&db, None, "Invalidate Catalog".to_string(), Some(agent.id.clone()))
        .await
        .unwrap();

    let acp = ephemeral_manager();
    connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 1);

    // test_agent_connection forces a fresh probe and refreshes the persisted cache.
    let tested = service::test_agent_connection(&db, &acp, agent.id.clone())
        .await
        .unwrap();
    assert!(tested.ok);
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 2);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    service::update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        "Renamed Mock OMP".to_string(),
        agent.transport.clone(),
        agent.config.clone(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "updating an agent connection must invalidate persisted catalog"
    );
    assert!(
        !acp.probed_options.lock().await.contains_key(&agent.id),
        "updating an agent connection must invalidate in-memory catalog"
    );

    connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 3);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    service::delete_agent_connection(&db, &acp, agent.id.clone())
        .await
        .unwrap();
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "deleting an agent connection must remove persisted catalog"
    );
}
