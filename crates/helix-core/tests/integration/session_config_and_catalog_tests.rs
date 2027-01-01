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
use helix_core::models::ContextTransferMode;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    self, clear_session_config_overrides, connect_acp_session, create_agent_connection,
    create_project, create_session, find_session_config_option, get_session_config_overrides,
    invalidate_agent_catalog, is_agent_catalog_refresh_inflight, list_agent_acp_sessions,
    merge_session_config_overrides, probe_agent_config_options, remove_session_config_overrides,
    resolve_session_config_options, send_prompt, set_session_config_option,
    set_session_config_override, switch_session_context, update_agent_connection,
    update_session_agent, update_session_project, AcpSessionManager,
    SessionOpenPostInsertGate,
};
use helix_core::storage::{
    execute_cleanup_with_grace, StorageCleanupOperation, StorageCleanupRequest,
};
use helix_core::worker::CreateSessionWorkerOptions;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

const DEFAULT_MODEL: &str = "provider-x/model-x";
const CHOSEN_MODEL: &str = "provider-y/model-y";
const EXTRA_MODEL: &str = "provider-z/model-z";
const LIVE_MODEL: &str = "provider-live/model-live";
const REFRESHED_MODEL: &str = "provider-refresh/model-refresh";
const OLD_PROMPT_MODEL: &str = "provider-old/model-old";
const B_MODEL: &str = "provider-b/model-b";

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

const OMP_AGENT_MODEL: &str = "homelab/auto";
const OMP_DEFAULT_MODEL: &str = "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b";
const PROJECT_GEMINI_MODEL: &str = "gemini-4-neon";

fn select_option(
    id: &str,
    category: &str,
    name: &str,
    current: &str,
    choices: &[(&str, &str)],
) -> SessionConfigOption {
    SessionConfigOption {
        id: id.to_string(),
        name: name.to_string(),
        category: Some(category.to_string()),
        kind: "select".to_string(),
        current_value: current.to_string(),
        options: choices
            .iter()
            .map(|(value, label)| ConfigOptionChoice {
                value: value.to_string(),
                name: label.to_string(),
                description: None,
                group: None,
            })
            .collect(),
    }
}

fn omp_like_catalog() -> Vec<SessionConfigOption> {
    vec![
        select_option(
            "model",
            "model",
            "Model",
            OMP_DEFAULT_MODEL,
            &[
                (OMP_AGENT_MODEL, "Homelab Auto"),
                (OMP_DEFAULT_MODEL, "Nemotron"),
                (CHOSEN_MODEL, "Model Y"),
            ],
        ),
        select_option(
            "mode",
            "mode",
            "Mode",
            "default",
            &[("default", "Default"), ("plan", "Plan")],
        ),
        select_option(
            "thinking",
            "thinking",
            "Thinking",
            "auto",
            &[
                ("auto", "Auto"),
                ("minimal", "Minimal"),
                ("low", "Low"),
                ("medium", "Medium"),
                ("high", "High"),
            ],
        ),
    ]
}

fn antigravity_like_catalog() -> Vec<SessionConfigOption> {
    vec![
        select_option(
            "model",
            "model",
            "Model",
            DEFAULT_MODEL,
            &[
                (DEFAULT_MODEL, "Model X"),
                (PROJECT_GEMINI_MODEL, "Gemini 4 Neon"),
            ],
        ),
        select_option(
            "mode",
            "mode",
            "Mode",
            "default",
            &[("default", "Default"), ("plan", "Plan")],
        ),
        select_option(
            "thought_level",
            "thought_level",
            "Thought level",
            "low",
            &[("low", "Low"), ("medium", "Medium"), ("high", "High")],
        ),
    ]
}

fn option_value(options: &[SessionConfigOption], selector: &str) -> Option<String> {
    find_session_config_option(options, selector).map(|o| o.current_value.clone())
}

fn parse_overrides(raw: &str) -> HashMap<String, String> {
    serde_json::from_str(raw).unwrap_or_default()
}

struct ProbeGate {
    entered: Notify,
    release: Notify,
}

impl ProbeGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: Notify::new(),
            release: Notify::new(),
        })
    }

    async fn wait_entered(&self, timeout_ms: u64) {
        tokio::time::timeout(Duration::from_millis(timeout_ms), self.entered.notified())
            .await
            .expect("probe gate should be entered");
    }
}

struct MockAgentState {
    initialize_count: AtomicUsize,
    session_new_count: AtomicUsize,
    session_resume_count: AtomicUsize,
    session_list_count: AtomicUsize,
    prompt_count: AtomicUsize,
    active_connections: AtomicUsize,
    set_config_calls: StdMutex<Vec<(String, String, String)>>,
    reject_set_config: AtomicBool,
    fail_initialize: AtomicBool,
    resume_error: StdMutex<Option<String>>,
    new_options: StdMutex<Vec<SessionConfigOption>>,
    resume_options: StdMutex<Vec<SessionConfigOption>>,
    resume_models: StdMutex<Option<Value>>,
    resume_modes: StdMutex<Option<Value>>,
    available_commands: StdMutex<Vec<AvailableCommand>>,
    probe_gate: StdMutex<Option<Arc<ProbeGate>>>,
    prompt_gate: StdMutex<Option<Arc<ProbeGate>>>,
    new_session_id_prefix: StdMutex<Option<String>>,
    prompt_config_options: StdMutex<Option<Vec<SessionConfigOption>>>,
}

impl MockAgentState {
    fn new(new_options: Vec<SessionConfigOption>, resume_options: Vec<SessionConfigOption>) -> Arc<Self> {
        Arc::new(Self {
            initialize_count: AtomicUsize::new(0),
            session_new_count: AtomicUsize::new(0),
            session_resume_count: AtomicUsize::new(0),
            session_list_count: AtomicUsize::new(0),
            prompt_count: AtomicUsize::new(0),
            active_connections: AtomicUsize::new(0),
            set_config_calls: StdMutex::new(Vec::new()),
            reject_set_config: AtomicBool::new(false),
            fail_initialize: AtomicBool::new(false),
            resume_error: StdMutex::new(None),
            new_options: StdMutex::new(new_options),
            resume_options: StdMutex::new(resume_options),
            resume_models: StdMutex::new(None),
            resume_modes: StdMutex::new(None),
            available_commands: StdMutex::new(Vec::new()),
            probe_gate: StdMutex::new(None),
            prompt_gate: StdMutex::new(None),
            new_session_id_prefix: StdMutex::new(None),
            prompt_config_options: StdMutex::new(None),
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
                state.active_connections.fetch_add(1, Ordering::SeqCst);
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
                                if state.fail_initialize.load(Ordering::SeqCst) {
                                    let resp = json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "error": { "code": -32000, "message": "Mock initialize failed" }
                                    });
                                    let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                                    continue;
                                }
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
                            let gate = state.probe_gate.lock().unwrap().clone();
                            if let Some(gate) = gate {
                                gate.entered.notify_one();
                                gate.release.notified().await;
                                *state.probe_gate.lock().unwrap() = None;
                            }
                            state.session_new_count.fetch_add(1, Ordering::SeqCst);
                            current_options = state.new_options.lock().unwrap().clone();
                            let commands = state.available_commands.lock().unwrap().clone();
                            let prefix = state
                                .new_session_id_prefix
                                .lock()
                                .unwrap()
                                .clone()
                                .unwrap_or_else(|| "acp-new-".to_string());
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "sessionId": format!("{}{}", prefix, Uuid::new_v4()),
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
                            let legacy_models = state.resume_models.lock().unwrap().clone();
                            let legacy_modes = state.resume_modes.lock().unwrap().clone();
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("acp-resumed")
                                .to_string();
                            if let Some(id_val) = id {
                                let mut result = json!({
                                    "sessionId": sid,
                                    "configOptions": current_options,
                                    "availableCommands": commands
                                });
                                if let Some(models) = legacy_models {
                                    if let Some(obj) = result.as_object_mut() {
                                        obj.insert("models".to_string(), models);
                                    }
                                }
                                if let Some(modes) = legacy_modes {
                                    if let Some(obj) = result.as_object_mut() {
                                        obj.insert("modes".to_string(), modes);
                                    }
                                }
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": result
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
                        "session/list" => {
                            state.session_list_count.fetch_add(1, Ordering::SeqCst);
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": { "sessions": [] }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/prompt" => {
                            let gate = state.prompt_gate.lock().unwrap().clone();
                            if let Some(gate) = gate {
                                gate.entered.notify_one();
                                gate.release.notified().await;
                                *state.prompt_gate.lock().unwrap() = None;
                            }
                            state.prompt_count.fetch_add(1, Ordering::SeqCst);
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("acp")
                                .to_string();
                            let prompt_opts = {
                                state.prompt_config_options.lock().unwrap().clone()
                            };
                            if let Some(opts) = prompt_opts {
                                let update = json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": sid,
                                        "update": {
                                            "sessionUpdate": "config_option_update",
                                            "configOptions": opts
                                        }
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(update.to_string().into())).await;
                            }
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
                state.active_connections.fetch_sub(1, Ordering::SeqCst);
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

fn ui_events_contain(sink: &RecordingSink, needle: &str) -> bool {
    sink.events().iter().any(|(name, payload)| {
        name != "acp-log" && payload.to_string().contains(needle)
    })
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

fn ephemeral_manager_with_secrets(secrets: Arc<SecretStore>) -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(secrets))
}

async fn create_mock_agent_with_defaults(
    db: &sqlx::SqlitePool,
    mock: &MockAcpAgent,
    defaults: &str,
) -> helix_core::models::AgentConnection {
    create_agent_connection(
        db,
        "Mock OMP".to_string(),
        "websocket".to_string(),
        json!({ "url": mock.url }).to_string(),
        Some(defaults.to_string()),
    )
    .await
    .unwrap()
}

async fn create_mock_agent(
    db: &sqlx::SqlitePool,
    mock: &MockAcpAgent,
) -> helix_core::models::AgentConnection {
    create_mock_agent_with_defaults(db, mock, &json!({ "model": DEFAULT_MODEL }).to_string()).await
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

#[tokio::test]
async fn defaults_only_update_keeps_cached_session_alive_and_updates_new_session_defaults() {
    let db = init_memory_db().await.unwrap();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    *state.prompt_config_options.lock().unwrap() = Some(mock_catalog(
        &[DEFAULT_MODEL, CHOSEN_MODEL, LIVE_MODEL],
        LIVE_MODEL,
    ));
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Defaults Update".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    send_prompt(None, &db, &acp, session.id.clone(), "initial".to_string(), None)
        .await
        .expect("initial prompt opens and caches the session");
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 1);
    let row_before = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row_before.acp_session_id.is_some());
    assert_eq!(row_before.resolved_model.as_deref(), Some(DEFAULT_MODEL));
    let cached_before = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .cloned()
        .expect("session should be cached after the initial prompt");
    assert_eq!(
        option_value(&cached_before.config_options, "model").as_deref(),
        Some(LIVE_MODEL)
    );

    // Block the next turn mid-prompt on the cached client.
    let gate = ProbeGate::new();
    *state.prompt_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(None, &db_task, &acp_task, sid, "mid-turn".to_string(), None).await
    });
    gate.wait_entered(30_000).await;

    // Name + default-config-only update (transport/config unchanged).
    let updated = update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        "Renamed Mock OMP".to_string(),
        agent.transport.clone(),
        agent.config.clone(),
        Some(json!({ "model": CHOSEN_MODEL }).to_string()),
    )
    .await
    .unwrap();
    assert_eq!(updated.name, "Renamed Mock OMP");
    assert!(updated.default_config_options.contains(CHOSEN_MODEL));

    {
        let sessions = acp.sessions.lock().await;
        let cached = sessions
            .get(&session.id)
            .expect("defaults-only update must not evict the cached session");
        assert!(
            Arc::ptr_eq(&cached.client, &cached_before.client),
            "cached client must stay open across a defaults-only update"
        );
        assert_eq!(
            option_value(&cached.config_options, "model").as_deref(),
            Some(LIVE_MODEL),
            "existing session must keep its current config"
        );
    }
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "defaults-only update must invalidate persisted catalog"
    );
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));
    assert!(!acp.probed_catalog_meta.lock().await.contains_key(&agent.id));
    assert!(!acp.probed_available_commands.lock().await.contains_key(&agent.id));
    assert!(!acp.probed_mcp_http.lock().await.contains_key(&agent.id));
    assert!(!acp.probed_supports_images.lock().await.contains_key(&agent.id));

    gate.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("in-flight prompt must complete after defaults-only update");
    assert_eq!(state.prompt_count.load(Ordering::SeqCst), 2);

    // Prompt-end catalog guard must reject the stale catalog write but keep
    // the cached client because its runtime config did not change.
    assert!(
        acp.sessions.lock().await.contains_key(&session.id),
        "prompt-end guard must not evict a client after defaults-only invalidation"
    );
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));
    let row_after = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(row_after.acp_session_id, row_before.acp_session_id);
    assert_eq!(row_after.resolved_model, row_before.resolved_model);
    assert_eq!(row_after.config_overrides, row_before.config_overrides);

    // New sessions/probes must see the updated default model.
    let new_session = create_session(
        &db,
        None,
        "Updated Defaults".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let resolved = resolve_session_config_options(
        &db,
        &acp,
        &new_session,
        Some(Duration::from_secs(5)),
    )
    .await;
    assert_eq!(
        option_value(&resolved, "model").as_deref(),
        Some(CHOSEN_MODEL),
        "new session probe must apply the updated agent default"
    );
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 2);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    let new_options = connect_acp_session(None, &db, &acp, new_session.id.clone())
        .await
        .unwrap();
    assert_eq!(
        option_value(&new_options, "model").as_deref(),
        Some(CHOSEN_MODEL)
    );
    send_prompt(
        None,
        &db,
        &acp,
        new_session.id.clone(),
        "new session".to_string(),
        None,
    )
    .await
    .expect("new session prompt should open with updated defaults");
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 3);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 3);
    assert!(
        state
            .set_config_calls()
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "new session must apply the updated default model"
    );
    let new_row = service::get_session(&db, new_session.id.clone()).await.unwrap();
    assert_eq!(new_row.resolved_model.as_deref(), Some(CHOSEN_MODEL));
    let old_row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(old_row.acp_session_id, row_before.acp_session_id);
    assert_eq!(old_row.resolved_model.as_deref(), Some(DEFAULT_MODEL));
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 2);
    assert!(acp.sessions.lock().await.contains_key(&session.id));
}

 async fn wait_gate_entered(gate: &SessionOpenPostInsertGate, timeout_ms: u64) {
    tokio::time::timeout(Duration::from_millis(timeout_ms), gate.entered.notified())
        .await
        .expect("session open post-insert gate should be entered");
}

async fn wait_for_active_connections(
    state: &Arc<MockAgentState>,
    expected: usize,
    timeout_ms: u64,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while state.active_connections.load(Ordering::SeqCst) != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "active mock connections did not reach {} in {}ms (currently {})",
            expected,
            timeout_ms,
            state.active_connections.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_refresh_idle(
    acp: &AcpSessionManager,
    agent_id: &str,
    timeout_ms: u64,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while is_agent_catalog_refresh_inflight(acp, agent_id).await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "background catalog refresh for {} did not finish in {}ms",
            agent_id,
            timeout_ms
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn start_remote_config_peer(
    initial_options: Vec<SessionConfigOption>,
) -> (String, Arc<StdMutex<Vec<Value>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let options_state = Arc::new(StdMutex::new(initial_options));
    let set_calls = Arc::new(StdMutex::new(Vec::<Value>::new()));
    let options_srv = Arc::clone(&options_state);
    let calls_srv = Arc::clone(&set_calls);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let options_srv = Arc::clone(&options_srv);
            let calls_srv = Arc::clone(&calls_srv);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end: Option<usize> = None;
                let mut content_length: usize = 0;
                loop {
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            for line in hdr.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        if raw.len() >= he + content_length {
                            break;
                        }
                    }
                }
                let req_str = String::from_utf8_lossy(&raw).to_string();
                let req_line = req_str.lines().next().unwrap_or("");
                let body_str = header_end
                    .map(|he| String::from_utf8_lossy(&raw[he..]).to_string())
                    .unwrap_or_default();
                let (status, body) = if req_line.starts_with("GET /api/health") {
                    (
                        "200 OK",
                        json!({ "ok": true, "environmentId": "env-remote-config-test" })
                            .to_string(),
                    )
                } else if req_line.starts_with("POST /api/rpc/set_session_config_option") {
                    let body: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                    let config_id = body.get("configId").and_then(Value::as_str).unwrap_or("");
                    let value = body.get("value").and_then(Value::as_str).unwrap_or("");
                    let mut options = options_srv.lock().unwrap();
                    for opt in options.iter_mut() {
                        if opt.id == config_id {
                            opt.current_value = value.to_string();
                        }
                    }
                    let serialized = serde_json::to_string(&*options).unwrap();
                    drop(options);
                    calls_srv.lock().unwrap().push(body);
                    ("200 OK", serialized)
                } else {
                    ("404 Not Found", json!({ "error": "not found" }).to_string())
                };
                let response = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), set_calls)
}

#[tokio::test]
async fn remote_override_write_after_restart_preserves_persisted_other_keys() {
    let db = init_memory_db().await.unwrap();
    let secrets = Arc::new(SecretStore::ephemeral());
    let (peer_url, set_calls) = start_remote_config_peer(default_catalog()).await;
    let node = create_worker_node(
        &db,
        secrets.as_ref(),
        UpsertWorkerNodeInput {
            name: "Remote Config Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-remote-config".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let project = service::create_project(
        &db,
        "Remote Config Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session_with_worker(
        &db,
        Some(project.id.clone()),
        "Remote Override Session".to_string(),
        Some("remote-agent-1".to_string()),
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/remote/repo".to_string()),
            remote_sync_mode: Some("existing_path".to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET remote_session_id = 'remote-sid' WHERE id = ?")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // Persisted before the simulated restart; in-memory map is empty after restart.
    let mut persisted = HashMap::new();
    persisted.insert("model".to_string(), CHOSEN_MODEL.to_string());
    persisted.insert("thought_level".to_string(), "high".to_string());
    service::persist_session_config_overrides(&db, &session.id, &persisted)
        .await
        .unwrap();

    // A restarted manager shares the same local secret store as the DB/worker
    // token but starts with an empty in-memory override cache.
    let acp_restarted = ephemeral_manager_with_secrets(Arc::clone(&secrets));
    assert!(acp_restarted
        .session_config_overrides
        .lock()
        .await
        .get(&session.id)
        .is_none());

    // Changing one remote option must not wipe the other persisted overrides.
    let updated = set_session_config_option(
        None,
        &db,
        &acp_restarted,
        session.id.clone(),
        "mode".to_string(),
        "plan".to_string(),
    )
    .await
    .expect("remote set_session_config_option");
    assert_eq!(option_value(&updated, "mode").as_deref(), Some("plan"));
    let calls = set_calls.lock().unwrap().clone();
    assert!(
        calls.iter().any(|c| c.get("configId").and_then(Value::as_str) == Some("mode")
            && c.get("value").and_then(Value::as_str) == Some("plan")),
        "expected remote set_session_config_option call, got {:?}",
        calls
    );

    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let stored = parse_overrides(&row.config_overrides);
    assert_eq!(
        stored.get("model").map(String::as_str),
        Some(CHOSEN_MODEL),
        "remote write must retain persisted model override: {:?}",
        stored
    );
    assert_eq!(
        stored.get("thought_level").map(String::as_str),
        Some("high"),
        "remote write must retain persisted thought override: {:?}",
        stored
    );
    assert_eq!(stored.get("mode").map(String::as_str), Some("plan"));
    let cached = get_session_config_overrides(&db, &acp_restarted, &session.id).await;
    assert_eq!(cached, stored, "in-memory cache must match persisted overrides");

    // Direct helper coverage on cache miss: set, merge, remove all preserve
    // keys already persisted in the DB.
    let helper_session = create_session(
        &db,
        None,
        "Override Helper Session".to_string(),
        None,
    )
    .await
    .unwrap();
    let mut helper_persisted = HashMap::new();
    helper_persisted.insert("model".to_string(), CHOSEN_MODEL.to_string());
    helper_persisted.insert("thought_level".to_string(), "high".to_string());
    service::persist_session_config_overrides(&db, &helper_session.id, &helper_persisted)
        .await
        .unwrap();

    let acp_merge = ephemeral_manager();
    merge_session_config_overrides(
        &db,
        &acp_merge,
        &helper_session.id,
        &[("mode".to_string(), "plan".to_string())],
    )
    .await;
    let row = service::get_session(&db, helper_session.id.clone()).await.unwrap();
    let merged = parse_overrides(&row.config_overrides);
    assert_eq!(merged, {
        let mut expected = helper_persisted.clone();
        expected.insert("mode".to_string(), "plan".to_string());
        expected
    });

    // Fresh manager again: remove must read/merge the persisted map on cache
    // miss rather than writing "{}".
    let acp_remove = ephemeral_manager();
    remove_session_config_overrides(
        &db,
        &acp_remove,
        &helper_session.id,
        &["thought_level".to_string()],
    )
    .await;
    let row = service::get_session(&db, helper_session.id.clone()).await.unwrap();
    let removed = parse_overrides(&row.config_overrides);
    assert_eq!(removed.get("model").map(String::as_str), Some(CHOSEN_MODEL));
    assert_eq!(removed.get("mode").map(String::as_str), Some("plan"));
    assert!(!removed.contains_key("thought_level"));
    let cached_removed = get_session_config_overrides(&db, &acp_remove, &helper_session.id).await;
    assert_eq!(cached_removed, removed);

    let acp_set = ephemeral_manager();
    set_session_config_override(
        &db,
        &acp_set,
        &helper_session.id,
        "thought_level",
        "high",
    )
    .await;
    let row = service::get_session(&db, helper_session.id.clone()).await.unwrap();
    let set_after_restart = parse_overrides(&row.config_overrides);
    assert_eq!(set_after_restart, {
        let mut expected = removed.clone();
        expected.insert("thought_level".to_string(), "high".to_string());
        expected
    });
}

#[tokio::test]
async fn override_write_merges_persisted_and_cached_keys_without_losing_either() {
    let db = init_memory_db().await.unwrap();
    let session = create_session(&db, None, "Merge Cache Session".to_string(), None)
        .await
        .unwrap();
    let mut persisted = HashMap::new();
    persisted.insert("model".to_string(), CHOSEN_MODEL.to_string());
    persisted.insert("thought_level".to_string(), "high".to_string());
    service::persist_session_config_overrides(&db, &session.id, &persisted)
        .await
        .unwrap();

    let acp = ephemeral_manager();
    // Simulate an in-memory cache entry that predates/does not contain the
    // persisted keys. Writes must union with the DB, not overwrite it with
    // only the cached snapshot.
    {
        let mut cached = HashMap::new();
        cached.insert("model".to_string(), CHOSEN_MODEL.to_string());
        cached.insert("mode".to_string(), "plan".to_string());
        acp.session_config_overrides
            .lock()
            .await
            .insert(session.id.clone(), cached);
    }
    set_session_config_override(&db, &acp, &session.id, "effort_level", "high").await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let stored = parse_overrides(&row.config_overrides);
    assert_eq!(stored.get("model").map(String::as_str), Some(CHOSEN_MODEL));
    assert_eq!(stored.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(stored.get("mode").map(String::as_str), Some("plan"));
    assert_eq!(stored.get("effort_level").map(String::as_str), Some("high"));

    // Concurrent lazy read + write must leave all keys in DB and cache. Clear
    // the cache first so the reader has to load from the DB.
    assert!(acp
        .session_config_overrides
        .lock()
        .await
        .remove(&session.id)
        .is_some());
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let read_handle = tokio::spawn(async move {
        get_session_config_overrides(&db_task, &acp_task, &sid).await
    });
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let write_handle = tokio::spawn(async move {
        merge_session_config_overrides(
            &db_task,
            &acp_task,
            &sid,
            &[("mode".to_string(), "default".to_string())],
        )
        .await;
    });
    let _ = read_handle.await.unwrap();
    write_handle.await.unwrap();

    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let stored = parse_overrides(&row.config_overrides);
    assert_eq!(stored.get("model").map(String::as_str), Some(CHOSEN_MODEL));
    assert_eq!(stored.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(stored.get("effort_level").map(String::as_str), Some("high"));
    assert_eq!(stored.get("mode").map(String::as_str), Some("default"));
    let cached = get_session_config_overrides(&db, &acp, &session.id).await;
    assert_eq!(cached.get("model").map(String::as_str), Some(CHOSEN_MODEL));
    assert_eq!(cached.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(cached.get("effort_level").map(String::as_str), Some("high"));
    assert_eq!(cached.get("mode").map(String::as_str), Some("default"));
}

#[tokio::test]
async fn override_removal_paths_clear_persisted_and_memory_state() {
    let db = init_memory_db().await.unwrap();
    let state_a = MockAgentState::new(default_catalog(), default_catalog());
    let state_b = MockAgentState::new(default_catalog(), default_catalog());
    let mock_a = start_mock_acp_agent(state_a).await;
    let mock_b = start_mock_acp_agent(state_b).await;
    let agent_a = create_mock_agent(&db, &mock_a).await;
    let agent_b = create_mock_agent(&db, &mock_b).await;
    let acp = ephemeral_manager();

    // update_session_agent
    let update_agent_session = create_session(
        &db,
        None,
        "Update Agent Override".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    set_session_config_override(
        &db,
        &acp,
        &update_agent_session.id,
        "model",
        CHOSEN_MODEL,
    )
    .await;
    let updated = update_session_agent(
        &db,
        &acp,
        update_agent_session.id.clone(),
        Some(agent_b.id.clone()),
    )
    .await
    .unwrap();
    assert!(
        parse_overrides(&updated.config_overrides).is_empty(),
        "update_session_agent must clear persisted overrides"
    );
    assert!(updated.resolved_model.is_none());
    assert!(
        acp.session_config_overrides
            .lock()
            .await
            .get(&update_agent_session.id)
            .is_none(),
        "update_session_agent must clear in-memory overrides"
    );

    // update_session_project with apply_project_default_agent=true
    let project_session = create_session(
        &db,
        None,
        "Project Default Override".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    set_session_config_override(&db, &acp, &project_session.id, "model", CHOSEN_MODEL).await;
    let project = service::create_project(
        &db,
        "Override Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let updated = update_session_project(
        &db,
        &acp,
        project_session.id.clone(),
        Some(project.id.clone()),
        true,
    )
    .await
    .unwrap();
    assert!(
        parse_overrides(&updated.config_overrides).is_empty(),
        "project default-agent switch must clear persisted overrides"
    );
    assert!(updated.resolved_model.is_none());
    assert!(acp
        .session_config_overrides
        .lock()
        .await
        .get(&project_session.id)
        .is_none());

    // switch_session_context (switch agent, fresh context)
    let switch_session = create_session(
        &db,
        None,
        "Switch Context Override".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    set_session_config_override(&db, &acp, &switch_session.id, "model", CHOSEN_MODEL).await;
    acp.probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), default_catalog());
    let switched = switch_session_context(
        None,
        &db,
        &acp,
        switch_session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Fresh,
        None,
    )
    .await
    .expect("switch_session_context");
    assert_eq!(
        switched.session.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    let row = service::get_session(&db, switch_session.id.clone()).await.unwrap();
    assert!(
        parse_overrides(&row.config_overrides).is_empty(),
        "switch_session_context must clear persisted overrides"
    );
    assert!(acp
        .session_config_overrides
        .lock()
        .await
        .get(&switch_session.id)
        .map(|m| m.is_empty())
        .unwrap_or(true));

    // storage retention DeleteOldSessions clears in-memory override state and deletes the row.
    let retention_session = create_session(
        &db,
        None,
        "Retention Override".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    set_session_config_override(
        &db,
        &acp,
        &retention_session.id,
        "model",
        CHOSEN_MODEL,
    )
    .await;
    let old_ts = (chrono::Utc::now() - chrono::Duration::days(45)).to_rfc3339();
    query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(&old_ts)
        .bind(&retention_session.id)
        .execute(&db)
        .await
        .unwrap();
    let req = StorageCleanupRequest {
        operation: StorageCleanupOperation::DeleteOldSessions,
        older_than_days: Some(1),
        session_id: None,
        project_id: None,
    };
    let res = execute_cleanup_with_grace(&db, &acp, &req, Duration::ZERO)
        .await
        .unwrap();
    assert!(res.affected_sessions >= 1);
    let remaining: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE id = ?")
            .bind(&retention_session.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(remaining, 0);
    assert!(
        acp.session_config_overrides
            .lock()
            .await
            .get(&retention_session.id)
            .is_none(),
        "retention deletion must clear in-memory override state"
    );
}

#[tokio::test]
async fn login_invalidates_persisted_and_in_memory_agent_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Login Invalidate".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect("initial prompt");
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    assert!(acp.probed_options.lock().await.contains_key(&agent.id));
    assert!(acp.sessions.lock().await.contains_key(&session.id));

    // The /login path invalidates the catalog and tears down the cached session;
    // make the reconnect fail so nothing re-populates the catalog afterwards.
    mock_state.fail_initialize.store(true, Ordering::SeqCst);
    let _ = send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "/login".to_string(),
        None,
    )
    .await;

    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "/login must invalidate the persisted agent catalog"
    );
    assert!(
        !acp.probed_options.lock().await.contains_key(&agent.id),
        "/login must clear the in-memory catalog"
    );
    assert!(
        !acp.sessions.lock().await.contains_key(&session.id),
        "/login must tear down the cached session"
    );
}

#[tokio::test]
async fn in_flight_catalog_refresh_cannot_repopulate_after_agent_update() {
    let db = init_memory_db().await.unwrap();
    let state_a = MockAgentState::new(default_catalog(), default_catalog());
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let marker_b = "provider-b/model-b";
    let state_b = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, marker_b], DEFAULT_MODEL),
        default_catalog(),
    );
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;
    let agent = create_mock_agent(&db, &mock_a).await;
    let session = create_session(
        &db,
        None,
        "Catalog Generation Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind(CHOSEN_MODEL)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp_seed = ephemeral_manager();
    let initial = connect_acp_session(None, &db, &acp_seed, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&initial, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    // Fresh manager simulates restart; it hydrates the now-stale persisted
    // catalog and starts a blocked background refresh for config A.
    let acp = ephemeral_manager();
    query("UPDATE agent_config_catalogs SET fetched_at_ms = 0 WHERE agent_connection_id = ?")
        .bind(&agent.id)
        .execute(&db)
        .await
        .unwrap();
    *state_a.new_options.lock().unwrap() =
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, EXTRA_MODEL], DEFAULT_MODEL);
    let gate = ProbeGate::new();
    *state_a.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));

    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let stale = connect_acp_session(Some(sink_dyn), &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&stale, "model").as_deref(), Some(CHOSEN_MODEL));
    gate.wait_entered(30_000).await;
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 2);

    // Update the agent to config B while A's refresh probe is in flight.
    let updated_agent = update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_b.url }).to_string(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(updated_agent.id, agent.id);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));

    // Let A's refresh finish; it must not repopulate the cache for B.
    gate.release.notify_one();
    wait_for_refresh_idle(&acp, &agent.id, 5_000).await;
    assert_eq!(
        state_a.session_new_count.load(Ordering::SeqCst),
        2,
        "old refresh probe should have completed its session/new"
    );
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "in-flight refresh for old config must not repopulate the catalog after agent update"
    );
    assert!(
        !acp.probed_options.lock().await.contains_key(&agent.id),
        "in-flight refresh for old config must not hydrate in-memory catalog"
    );

    // Next connect must probe B and store B's catalog (not be suppressed by A).
    let b_options = connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&b_options, "model").as_deref(), Some(CHOSEN_MODEL));
    let model_opt = find_session_config_option(&b_options, "model").unwrap();
    assert!(
        model_opt.options.iter().any(|c| c.value == marker_b),
        "expected refreshed catalog from config B: {:?}",
        model_opt.options
    );
    assert!(
        !model_opt.options.iter().any(|c| c.value == EXTRA_MODEL),
        "old config A catalog must not leak into config B: {:?}",
        model_opt.options
    );
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    let (options_json,): (String,) = sqlx::query_as(
        "SELECT options_json FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(&agent.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(options_json.contains(marker_b));
    assert!(!options_json.contains(EXTRA_MODEL));
}

#[tokio::test]
async fn in_flight_catalog_refresh_rejected_after_same_fingerprint_invalidation() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Catalog Generation Token".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
        .bind(CHOSEN_MODEL)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp_seed = ephemeral_manager();
    connect_acp_session(None, &db, &acp_seed, session.id.clone())
        .await
        .unwrap();
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    query("UPDATE agent_config_catalogs SET fetched_at_ms = 0 WHERE agent_connection_id = ?")
        .bind(&agent.id)
        .execute(&db)
        .await
        .unwrap();
    let gate = ProbeGate::new();
    *mock_state.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let acp = ephemeral_manager();
    let stale = connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&stale, "model").as_deref(), Some(CHOSEN_MODEL));
    gate.wait_entered(30_000).await;

    // Rename only: the fingerprint stays identical, so only the invalidation
    // generation token can reject the in-flight probe's store.
    update_agent_connection(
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
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));

    gate.release.notify_one();
    wait_for_refresh_idle(&acp, &agent.id, 5_000).await;
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        2,
        "stale refresh probe should have completed"
    );
    assert_eq!(
        catalog_row_count(&db, &agent.id).await,
        0,
        "probe started before invalidation must not repopulate the persisted catalog"
    );
    assert!(
        !acp.probed_options.lock().await.contains_key(&agent.id),
        "probe started before invalidation must not hydrate in-memory catalog"
    );
}

#[tokio::test]
async fn stale_catalog_concurrent_callers_single_refresh_and_notify_all_waiters() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session1 = create_session(
        &db,
        None,
        "Concurrent Waiter One".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let session2 = create_session(
        &db,
        None,
        "Concurrent Waiter Two".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    for session_id in [&session1.id, &session2.id] {
        query("UPDATE sessions SET resolved_model = ? WHERE id = ?")
            .bind(CHOSEN_MODEL)
            .bind(session_id)
            .execute(&db)
            .await
            .unwrap();
    }

    let acp_seed = ephemeral_manager();
    let initial = connect_acp_session(None, &db, &acp_seed, session1.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&initial, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(mock_state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 1);

    query("UPDATE agent_config_catalogs SET fetched_at_ms = 0 WHERE agent_connection_id = ?")
        .bind(&agent.id)
        .execute(&db)
        .await
        .unwrap();
    // Fresh manager simulates restart; it sees the stale persisted catalog and
    // spawns a refresh that will be held at the mock's session/new gate.
    let acp = ephemeral_manager();
    *mock_state.new_options.lock().unwrap() =
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, EXTRA_MODEL], DEFAULT_MODEL);
    let gate = ProbeGate::new();
    *mock_state.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));

    let sink1 = Arc::new(RecordingSink::default());
    let sink1_dyn: Arc<dyn EventSink> = sink1.clone();
    let first = connect_acp_session(Some(sink1_dyn), &db, &acp, session1.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&first, "model").as_deref(), Some(CHOSEN_MODEL));
    gate.wait_entered(30_000).await;
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        2,
        "first stale caller starts one background refresh probe"
    );

    // Second caller overlaps while refresh is blocked: cached options return
    // immediately and it must not spawn a duplicate probe.
    let sink2 = Arc::new(RecordingSink::default());
    let sink2_dyn: Arc<dyn EventSink> = sink2.clone();
    let second = connect_acp_session(Some(sink2_dyn), &db, &acp, session2.id.clone())
        .await
        .unwrap();
    assert_eq!(option_value(&second, "model").as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        2,
        "overlapping stale caller must reuse in-flight refresh"
    );
    assert!(is_agent_catalog_refresh_inflight(&acp, &agent.id).await);

    gate.release.notify_one();
    let refreshed1 = wait_for_config_options_event(&sink1, &session1.id, 10_000, |opts| {
        option_value(opts, "model").as_deref() == Some(CHOSEN_MODEL)
            && find_session_config_option(opts, "model")
                .map(|m| m.options.iter().any(|c| c.value == EXTRA_MODEL))
                .unwrap_or(false)
    })
    .await
    .expect("waiter 1 should receive refreshed ConfigOptions");
    assert_eq!(
        option_value(&refreshed1, "model").as_deref(),
        Some(CHOSEN_MODEL)
    );
    let refreshed2 = wait_for_config_options_event(&sink2, &session2.id, 10_000, |opts| {
        option_value(opts, "model").as_deref() == Some(CHOSEN_MODEL)
            && find_session_config_option(opts, "model")
                .map(|m| m.options.iter().any(|c| c.value == EXTRA_MODEL))
                .unwrap_or(false)
    })
    .await
    .expect("waiter 2 should receive refreshed ConfigOptions");
    assert_eq!(
        option_value(&refreshed2, "model").as_deref(),
        Some(CHOSEN_MODEL)
    );
    wait_for_refresh_idle(&acp, &agent.id, 5_000).await;
    assert_eq!(
        mock_state.initialize_count.load(Ordering::SeqCst),
        2,
        "only one background refresh probe should have run"
    );
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn clear_overrides_during_connect_probe_does_not_resurrect_snapshot_overrides() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Clear During Connect Probe".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();
    set_session_config_override(&db, &acp, &session.id, "model", CHOSEN_MODEL).await;
    set_session_config_override(&db, &acp, &session.id, "thought_level", "high").await;

    let gate = ProbeGate::new();
    *mock_state.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let connect_handle = tokio::spawn(async move {
        connect_acp_session(None, &db_task, &acp_task, sid).await
    });
    gate.wait_entered(30_000).await;

    // Clear persisted + cached overrides while connect still holds its
    // pre-clear Session snapshot and is blocked in the probe.
    clear_session_config_overrides(&db, &acp, &session.id).await;
    gate.release.notify_one();
    let options = connect_handle
        .await
        .unwrap()
        .expect("connect_acp_session after clear");
    assert_eq!(
        option_value(&options, "model").as_deref(),
        Some(DEFAULT_MODEL),
        "cleared model override must not be resurrected from the pre-lock Session snapshot"
    );

    let cached = get_session_config_overrides(&db, &acp, &session.id).await;
    assert!(
        cached.is_empty(),
        "cache must not resurrect cleared overrides, got {:?}",
        cached
    );

    // A subsequent override write must not union resurrected keys back to DB.
    set_session_config_override(&db, &acp, &session.id, "mode", "plan").await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let stored = parse_overrides(&row.config_overrides);
    assert_eq!(
        stored,
        HashMap::from([("mode".to_string(), "plan".to_string())]),
        "cleared model/thought overrides must stay gone after a later write"
    );
}

#[tokio::test]
async fn clear_overrides_during_ensure_open_does_not_resurrect_snapshot_overrides() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Clear During Ensure Open".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();
    set_session_config_override(&db, &acp, &session.id, "model", CHOSEN_MODEL).await;
    set_session_config_override(&db, &acp, &session.id, "thought_level", "high").await;

    let gate = ProbeGate::new();
    *mock_state.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(None, &db_task, &acp_task, sid, "hello".to_string(), None).await
    });
    gate.wait_entered(30_000).await;

    clear_session_config_overrides(&db, &acp, &session.id).await;
    gate.release.notify_one();
    prompt_handle.await.unwrap().expect("send_prompt after clear");

    let calls = mock_state.set_config_calls();
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "cleared override must not be applied after ensure opened: {:?}",
        calls
    );
    let cached_session = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .cloned()
        .expect("session should be cached");
    assert_eq!(
        option_value(&cached_session.config_options, "model").as_deref(),
        Some(DEFAULT_MODEL),
        "cleared override must not resurrect in the cached session config"
    );

    set_session_config_override(&db, &acp, &session.id, "mode", "plan").await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    let stored = parse_overrides(&row.config_overrides);
    assert_eq!(
        stored,
        HashMap::from([("mode".to_string(), "plan".to_string())]),
        "later override write must not resurrect cleared model/thought keys"
    );
}

#[tokio::test]
async fn prompt_open_racing_agent_update_retries_without_accepting_stale_catalog() {
    let db = init_memory_db().await.unwrap();
    let state_a = MockAgentState::new(default_catalog(), default_catalog());
    *state_a.prompt_config_options.lock().unwrap() = Some(mock_catalog(
        &[DEFAULT_MODEL, CHOSEN_MODEL, OLD_PROMPT_MODEL],
        OLD_PROMPT_MODEL,
    ));
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let state_b = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, B_MODEL], DEFAULT_MODEL),
        default_catalog(),
    );
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;
    let agent = create_mock_agent(&db, &mock_a).await;
    let session = create_session(
        &db,
        None,
        "Prompt Generation Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    let gate = ProbeGate::new();
    *state_a.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(None, &db_task, &acp_task, sid, "hello".to_string(), None).await
    });
    gate.wait_entered(30_000).await;

    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_b.url }).to_string(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));

    gate.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("prompt should complete after retrying onto agent B");

    assert_eq!(
        state_a.prompt_count.load(Ordering::SeqCst),
        0,
        "prompt must not run on the stale agent A client"
    );
    assert_eq!(
        state_b.prompt_count.load(Ordering::SeqCst),
        1,
        "prompt must run on the retried agent B client"
    );
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    wait_for_active_connections(&state_a, 0, 5_000).await;
    wait_for_active_connections(&state_b, 1, 5_000).await;

    let probed = acp
        .probed_options
        .lock()
        .await
        .get(&agent.id)
        .cloned()
        .expect("retried agent B catalog should be cached");
    let model_opt = find_session_config_option(&probed, "model").unwrap();
    assert!(
        model_opt.options.iter().any(|c| c.value == B_MODEL),
        "expected catalog from updated agent B: {:?}",
        model_opt.options
    );
    assert!(
        !model_opt.options.iter().any(|c| c.value == OLD_PROMPT_MODEL),
        "old agent A prompt options must not leak into B: {:?}",
        model_opt.options
    );
    assert!(
        acp.probed_catalog_meta.lock().await.contains_key(&agent.id),
        "retried agent B catalog metadata should be cached"
    );
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    {
        let sessions = acp.sessions.lock().await;
        assert_eq!(sessions.len(), 1, "only the agent B client may be cached");
        let entry = sessions.get(&session.id).expect("agent B session cached");
        assert_ne!(
            option_value(&entry.config_options, "model").as_deref(),
            Some(OLD_PROMPT_MODEL),
            "cached session config must not contain stale agent A prompt options"
        );
    }

    // Connect must keep using agent B's cached session/catalog.
    let b_options = connect_acp_session(None, &db, &acp, session.id.clone())
        .await
        .unwrap();
    let model_opt = find_session_config_option(&b_options, "model").unwrap();
    assert!(model_opt.options.iter().any(|c| c.value == B_MODEL));
    assert!(!model_opt.options.iter().any(|c| c.value == OLD_PROMPT_MODEL));
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
}

#[tokio::test]
async fn prompt_catalog_update_populates_metadata_and_stale_hit_schedules_refresh() {
    let db = init_memory_db().await.unwrap();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Prompt Catalog Metadata".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    send_prompt(None, &db, &acp, session.id.clone(), "hello".to_string(), None)
        .await
        .expect("initial prompt");
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    // Clear catalog memory + DB but keep the live cached session; the next
    // live ConfigOptions notification must repopulate probed_options AND meta.
    invalidate_agent_catalog(&db, &acp, &agent.id).await;
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));
    assert!(!acp.probed_catalog_meta.lock().await.contains_key(&agent.id));

    let live_options = mock_catalog(&[DEFAULT_MODEL, LIVE_MODEL], LIVE_MODEL);
    *state.prompt_config_options.lock().unwrap() = Some(live_options.clone());
    send_prompt(None, &db, &acp, session.id.clone(), "again".to_string(), None)
        .await
        .expect("second prompt on cached session");
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);

    let probed = acp
        .probed_options
        .lock()
        .await
        .get(&agent.id)
        .cloned()
        .expect("prompt config update should populate probed_options");
    assert_eq!(option_value(&probed, "model").as_deref(), Some(LIVE_MODEL));
    let meta = acp
        .probed_catalog_meta
        .lock()
        .await
        .get(&agent.id)
        .cloned()
        .expect("prompt config update should populate catalog metadata");
    assert!(meta.fetched_at_ms > 0);
    assert!(!meta.fingerprint.is_empty());

    // Age the prompt-populated metadata; a cache hit must still schedule a
    // refresh (previously meta == None / stale metadata skipped refresh).
    acp.probed_catalog_meta
        .lock()
        .await
        .get_mut(&agent.id)
        .unwrap()
        .fetched_at_ms = 0;
    *state.new_options.lock().unwrap() = mock_catalog(&[DEFAULT_MODEL, REFRESHED_MODEL], REFRESHED_MODEL);
    let cwd = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .unwrap()
        .working_dir
        .clone();
    let stale_opts = probe_agent_config_options(&db, &acp, agent.id.clone(), Some(cwd))
        .await
        .expect("stale cache hit returns cached options immediately");
    assert_eq!(
        option_value(&stale_opts, "model").as_deref(),
        Some(LIVE_MODEL),
        "stale cache hit should return cached options before refresh completes"
    );

    wait_for_refresh_idle(&acp, &agent.id, 10_000).await;
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 2);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 2);
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    let refreshed = acp
        .probed_options
        .lock()
        .await
        .get(&agent.id)
        .cloned()
        .expect("refresh should hydrate probed_options");
    assert_eq!(
        option_value(&refreshed, "model").as_deref(),
        Some(REFRESHED_MODEL)
    );
    let refreshed_meta = acp
        .probed_catalog_meta
        .lock()
        .await
        .get(&agent.id)
        .cloned()
        .expect("refresh should hydrate metadata");
    assert!(refreshed_meta.fetched_at_ms > 0);
}

#[tokio::test]
async fn list_agent_acp_sessions_open_racing_agent_update_retries_without_stale_cache() {
    let db = init_memory_db().await.unwrap();
    let state_a = MockAgentState::new(default_catalog(), default_catalog());
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let state_b = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, B_MODEL], DEFAULT_MODEL),
        default_catalog(),
    );
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;
    let agent = create_mock_agent(&db, &mock_a).await;
    let session = create_session(
        &db,
        None,
        "List Open Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    let gate = ProbeGate::new();
    *state_a.probe_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let list_handle = tokio::spawn(async move {
        list_agent_acp_sessions(None, &db_task, &acp_task, sid).await
    });
    gate.wait_entered(30_000).await;
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert!(
        acp.sessions.lock().await.get(&session.id).is_none(),
        "session must not be cached while its first open is still in flight"
    );

    // Update the agent connection while A's session/new is blocked in flight.
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_b.url }).to_string(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);

    // Let A's stale open finish: ensure must reject it, close the client, and
    // retry against config B rather than caching A under the new generation.
    gate.release.notify_one();
    let listed = list_handle
        .await
        .unwrap()
        .expect("list_agent_acp_sessions should succeed after retrying against config B");
    assert!(listed.is_empty());
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        state_a.session_list_count.load(Ordering::SeqCst),
        0,
        "stale config A client must not serve session/list"
    );
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        state_b.session_list_count.load(Ordering::SeqCst),
        1,
        "retried config B client must be cached and serve session/list"
    );
    wait_for_active_connections(&state_a, 0, 5_000).await;
    wait_for_active_connections(&state_b, 1, 5_000).await;

    {
        let sessions = acp.sessions.lock().await;
        assert_eq!(
            sessions.len(),
            1,
            "only the current-generation client may remain in the session cache"
        );
        let cached = sessions
            .get(&session.id)
            .expect("session should be cached with the retried client");
        assert_eq!(cached.agent_id, agent.id);
    }

    // A cache hit must reuse the B client (new generation), not a stale A client.
    let sink: Arc<dyn EventSink> = Arc::new(RecordingSink::default());
    send_prompt(
        Some(sink),
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect("prompt after retry");
    assert_eq!(
        state_a.prompt_count.load(Ordering::SeqCst),
        0,
        "prompt must not run on the stale config A client"
    );
    assert_eq!(
        state_b.prompt_count.load(Ordering::SeqCst),
        1,
        "prompt must reuse the cached config B client"
    );
    assert_eq!(
        state_b.initialize_count.load(Ordering::SeqCst),
        1,
        "prompt should be a cache hit on config B, not a new open"
    );
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    let (options_json,): (String,) = sqlx::query_as(
        "SELECT options_json FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(&agent.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(options_json.contains(B_MODEL));
    assert!(!options_json.contains(EXTRA_MODEL));
}

#[tokio::test]
async fn fresh_open_post_insert_race_rolls_back_stale_state_and_defers_side_effects() {
    let db = init_memory_db().await.unwrap();
    let acp = ephemeral_manager();
    let state_a = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, OLD_PROMPT_MODEL], OLD_PROMPT_MODEL),
        default_catalog(),
    );
    *state_a.available_commands.lock().unwrap() = vec![AvailableCommand {
        name: "old-cmd".to_string(),
        description: "Old command".to_string(),
        input_hint: None,
    }];
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let state_b = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, B_MODEL], B_MODEL),
        default_catalog(),
    );
    *state_b.available_commands.lock().unwrap() = vec![AvailableCommand {
        name: "new-cmd".to_string(),
        description: "New command".to_string(),
        input_hint: None,
    }];
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;
    let agent = create_mock_agent(&db, &mock_a).await;
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_a.url }).to_string(),
        Some(json!({ "model": OLD_PROMPT_MODEL }).to_string()),
    )
    .await
    .unwrap();
    let session = create_session(
        &db,
        None,
        "Post Insert Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET acp_session_id = NULL, resolved_model = ? WHERE id = ?")
        .bind("provider-initial/model-initial")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let gate_a = Arc::new(SessionOpenPostInsertGate::new());
    *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&gate_a));
    let gate_b = Arc::new(SessionOpenPostInsertGate::new());
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(
            Some(sink_dyn),
            &db_task,
            &acp_task,
            sid,
            "hello".to_string(),
            None,
        )
        .await
    });
    wait_gate_entered(&gate_a, 5_000).await;
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(acp.sessions.lock().await.len(), 1);
    wait_for_active_connections(&state_a, 1, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_none());
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-initial/model-initial")
    );

    // Update the agent while the first fresh open is paused after inserting A
    // into the session cache but before its post-insert DB/event side effects.
    *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&gate_b));
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_b.url }).to_string(),
        Some(json!({ "model": B_MODEL }).to_string()),
    )
    .await
    .unwrap();
    assert!(
        acp.sessions.lock().await.is_empty(),
        "agent update must evict the inserted stale client"
    );
    wait_for_active_connections(&state_a, 0, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_none(),
        "stale A acp_session_id must not be persisted after agent update, got {:?}",
        row.acp_session_id
    );
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-initial/model-initial"),
        "stale A resolved model must not be persisted after agent update"
    );
    assert!(
        !ui_events_contain(&sink, OLD_PROMPT_MODEL),
        "stale A model/console/options must not be emitted after invalidation: {:?}",
        sink.events().iter().filter(|(n, _)| n != "acp-log").collect::<Vec<_>>()
    );
    assert!(!ui_events_contain(&sink, "old-cmd"));
    assert!(
        latest_config_options_event(&sink, &session.id).is_none(),
        "stale ConfigOptions event must not be emitted before the current-generation commit"
    );

    gate_a.release.notify_one();
    wait_gate_entered(&gate_b, 5_000).await;
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(acp.sessions.lock().await.len(), 1);
    wait_for_active_connections(&state_a, 0, 5_000).await;
    wait_for_active_connections(&state_b, 1, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_none(),
        "neither stale A nor gated B may persist acp_session_id before commit"
    );
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-initial/model-initial")
    );
    assert!(!ui_events_contain(&sink, OLD_PROMPT_MODEL));
    assert!(!ui_events_contain(&sink, "old-cmd"));
    assert!(latest_config_options_event(&sink, &session.id).is_none());

    gate_b.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("prompt should run after retrying onto agent B");

    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_some(),
        "agent B should persist its ACP session id"
    );
    assert_eq!(
        row.resolved_model.as_deref(),
        Some(B_MODEL),
        "agent B should persist its resolved model, not stale A's"
    );
    assert_eq!(state_a.prompt_count.load(Ordering::SeqCst), 0);
    assert_eq!(state_b.prompt_count.load(Ordering::SeqCst), 1);
    assert!(
        !ui_events_contain(&sink, OLD_PROMPT_MODEL),
        "stale A model/console/options must never reach UI events"
    );
    assert!(
        !ui_events_contain(&sink, "old-cmd"),
        "stale A available commands must never reach UI events"
    );
    assert!(
        ui_events_contain(&sink, "new-cmd"),
        "agent B available commands should be emitted"
    );
    assert!(
        ui_events_contain(&sink, &format!("Applied default model = {}", B_MODEL)),
        "agent B applied-default console entry should be emitted"
    );
    let emitted = latest_config_options_event(&sink, &session.id)
        .expect("current-generation backend commit should emit ConfigOptions");
    assert_eq!(option_value(&emitted, "model").as_deref(), Some(B_MODEL));
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
    let (options_json,): (String,) = sqlx::query_as(
        "SELECT options_json FROM agent_config_catalogs WHERE agent_connection_id = ?",
    )
    .bind(&agent.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(options_json.contains(B_MODEL));
    assert!(!options_json.contains(OLD_PROMPT_MODEL));
}

#[tokio::test]
async fn fresh_open_post_insert_race_with_defaults_only_update_drops_stale_client() {
    let db = init_memory_db().await.unwrap();
    let acp = ephemeral_manager();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Defaults Post Insert Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let gate_a = Arc::new(SessionOpenPostInsertGate::new());
    *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&gate_a));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(None, &db_task, &acp_task, sid, "hello".to_string(), None).await
    });
    wait_gate_entered(&gate_a, 5_000).await;
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 1);
    let cached_a = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .cloned()
        .expect("fresh-open client A should be inserted before commit");
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_none());

    let gate_b = Arc::new(SessionOpenPostInsertGate::new());
    *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&gate_b));

    // Defaults-only update while A is inserted but not yet committed.
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        agent.config.clone(),
        Some(json!({ "model": CHOSEN_MODEL }).to_string()),
    )
    .await
    .unwrap();
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    {
        let sessions = acp.sessions.lock().await;
        let cached = sessions
            .get(&session.id)
            .expect("defaults-only update must not evict the in-flight client");
        assert!(Arc::ptr_eq(&cached.client, &cached_a.client));
    }
    assert_eq!(state.active_connections.load(Ordering::SeqCst), 1);

    // Release A: its stale commit must remove exactly its own cache entry,
    // close A, and retry against the updated defaults instead of leaving a
    // stale-generation client cached.
    gate_a.release.notify_one();
    wait_gate_entered(&gate_b, 5_000).await;
    {
        let sessions = acp.sessions.lock().await;
        assert_eq!(
            sessions.len(),
            1,
            "only the retried client may remain cached after the stale commit"
        );
        let cached = sessions
            .get(&session.id)
            .expect("retried client should be inserted");
        assert!(
            !Arc::ptr_eq(&cached.client, &cached_a.client),
            "stale client A must be replaced by the retried client"
        );
    }
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 2);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 2);
    wait_for_active_connections(&state, 1, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_none(),
        "gated retry must not persist acp_session_id before commit"
    );

    gate_b.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("prompt should complete on the retried client");
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_some());
    assert_eq!(row.resolved_model.as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(state.prompt_count.load(Ordering::SeqCst), 1);
    assert!(
        state
            .set_config_calls()
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "retried open must apply the updated default model"
    );
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);
}

#[tokio::test]
async fn session_open_attempt_exhaustion_closes_clients_and_leaves_no_cache() {
    let db = init_memory_db().await.unwrap();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Open Attempt Exhaustion".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query(
        "UPDATE sessions SET acp_session_id = NULL, resolved_model = ?, resolved_mode = ?, \
         resolved_thought_level = ?, resolved_effort_level = ?, resolved_context_mode = ? \
         WHERE id = ?",
    )
    .bind("provider-initial/model-initial")
    .bind("initial-mode")
    .bind("low")
    .bind("initial-effort")
    .bind("initial-context")
    .bind(&session.id)
    .execute(&db)
    .await
    .unwrap();
    let acp = ephemeral_manager();

    let first_gate = Arc::new(SessionOpenPostInsertGate::new());
    *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&first_gate));
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let list_handle = tokio::spawn(async move {
        list_agent_acp_sessions(None, &db_task, &acp_task, sid).await
    });

    // MAX_SESSION_OPEN_GENERATION_RETRIES = 4 attempts; invalidate after each
    // insertion so every attempt sees a generation mismatch.
    let mut current_gate = first_gate;
    for attempt in 0..4 {
        wait_gate_entered(&current_gate, 5_000).await;
        invalidate_agent_catalog(&db, &acp, &agent.id).await;
        if attempt < 3 {
            let next_gate = Arc::new(SessionOpenPostInsertGate::new());
            *acp.session_open_post_insert_gate.lock().await = Some(Arc::clone(&next_gate));
            current_gate.release.notify_one();
            current_gate = next_gate;
        } else {
            current_gate.release.notify_one();
        }
    }

    let result = list_handle.await.unwrap();
    let err = result.expect_err("exhausted generation retries must return a retryable error");
    assert!(
        err.contains("Agent connection changed while opening the ACP session"),
        "unexpected error: {err}"
    );
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 4);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 4);
    assert!(
        acp.sessions.lock().await.is_empty(),
        "no stale client may remain cached after exhaustion"
    );
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));
    wait_for_active_connections(&state, 0, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_none(),
        "exhausted attempts must not persist acp_session_id"
    );
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-initial/model-initial")
    );
    assert_eq!(row.resolved_mode.as_deref(), Some("initial-mode"));
    assert_eq!(row.resolved_thought_level.as_deref(), Some("low"));
    assert_eq!(row.resolved_effort_level.as_deref(), Some("initial-effort"));
    assert_eq!(row.resolved_context_mode.as_deref(), Some("initial-context"));
}

#[tokio::test]
async fn fresh_open_idle_eviction_race_preserves_concurrent_state_overrides_and_no_duplicate_events() {
    let db = init_memory_db().await.unwrap();
    let acp = ephemeral_manager();
    let state_a = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, OLD_PROMPT_MODEL], OLD_PROMPT_MODEL),
        default_catalog(),
    );
    state_a.reject_set_config.store(true, Ordering::SeqCst);
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let state_b = MockAgentState::new(
        mock_catalog(&[DEFAULT_MODEL, CHOSEN_MODEL, B_MODEL], B_MODEL),
        default_catalog(),
    );
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;
    let agent = create_mock_agent(&db, &mock_a).await;
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_a.url }).to_string(),
        Some(json!({ "model": DEFAULT_MODEL }).to_string()),
    )
    .await
    .unwrap();
    let session = create_session(
        &db,
        None,
        "Idle Eviction Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query(
        "UPDATE sessions SET acp_session_id = NULL, resolved_model = ?, resolved_mode = ?, \
         resolved_thought_level = ?, resolved_effort_level = ?, resolved_context_mode = ? \
         WHERE id = ?",
    )
    .bind("provider-initial/model-initial")
    .bind("initial-mode")
    .bind("low")
    .bind("initial-effort")
    .bind("initial-context")
    .bind(&session.id)
    .execute(&db)
    .await
    .unwrap();
    // A rejects set_config_option, so its attempt would normally treat the
    // session override as failed and remove it during post-insert commit.
    set_session_config_override(&db, &acp, &session.id, "model", CHOSEN_MODEL).await;

    let gate_a = Arc::new(SessionOpenPostInsertGate::new());
    *acp.idle_eviction_gate.lock().await = Some(Arc::clone(&gate_a));
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(
            Some(sink_dyn),
            &db_task,
            &acp_task,
            sid,
            "hello".to_string(),
            None,
        )
        .await
    });
    wait_gate_entered(&gate_a, 5_000).await;

    // A's client is inserted and idle eviction is paused BEFORE any post-insert
    // commit: overrides/DB state are untouched and no events have been emitted.
    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(acp.sessions.lock().await.len(), 1);
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_none());
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-initial/model-initial")
    );
    assert_eq!(
        parse_overrides(&row.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(CHOSEN_MODEL),
        "failed override must not be removed before the generation-guarded commit"
    );
    assert!(
        latest_config_options_event(&sink, &session.id).is_none(),
        "no ConfigOptions may be emitted before idle eviction and generation check"
    );
    assert!(!ui_events_contain(&sink, "Failed default model"));
    assert!(!ui_events_contain(&sink, OLD_PROMPT_MODEL));

    // Invalidation lands during the paused eviction, and a concurrent writer
    // stores newer resolved config + a new override.
    update_agent_connection(
        &db,
        &acp,
        agent.id.clone(),
        agent.name.clone(),
        agent.transport.clone(),
        json!({ "url": mock_b.url }).to_string(),
        Some(json!({ "model": DEFAULT_MODEL }).to_string()),
    )
    .await
    .unwrap();
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(acp.sessions.lock().await.is_empty());
    query(
        "UPDATE sessions SET resolved_model = ?, resolved_mode = ?, resolved_thought_level = ? \
         WHERE id = ?",
    )
    .bind("provider-concurrent/model-concurrent")
    .bind("concurrent-mode")
    .bind("high")
    .bind(&session.id)
    .execute(&db)
    .await
    .unwrap();
    set_session_config_override(&db, &acp, &session.id, "mode", "plan").await;

    let gate_b = Arc::new(SessionOpenPostInsertGate::new());
    *acp.idle_eviction_gate.lock().await = Some(Arc::clone(&gate_b));
    gate_a.release.notify_one();
    wait_gate_entered(&gate_b, 5_000).await;

    assert_eq!(state_a.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_a.session_new_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state_b.session_new_count.load(Ordering::SeqCst), 1);
    // Stale A must not have committed or rolled back anything over the newer
    // concurrent state; B is paused before its commit as well.
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_none());
    assert_eq!(
        row.resolved_model.as_deref(),
        Some("provider-concurrent/model-concurrent"),
        "stale A rollback must not clobber concurrent newer resolved_model"
    );
    assert_eq!(row.resolved_mode.as_deref(), Some("concurrent-mode"));
    assert_eq!(row.resolved_thought_level.as_deref(), Some("high"));
    let overrides = parse_overrides(&row.config_overrides);
    assert_eq!(
        overrides.get("model").map(String::as_str),
        Some(CHOSEN_MODEL),
        "stale A must not remove the rejected session override"
    );
    assert_eq!(overrides.get("mode").map(String::as_str), Some("plan"));
    assert!(
        latest_config_options_event(&sink, &session.id).is_none(),
        "only agent B's commit should emit ConfigOptions"
    );
    assert!(!ui_events_contain(&sink, "Failed default model"));
    assert!(!ui_events_contain(&sink, OLD_PROMPT_MODEL));

    gate_b.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("prompt should succeed after retrying onto agent B");

    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(
        row.acp_session_id.is_some(),
        "agent B should persist its ACP session id"
    );
    assert_eq!(
        row.resolved_model.as_deref(),
        Some(CHOSEN_MODEL),
        "agent B should apply the preserved model override"
    );
    assert_eq!(
        row.resolved_mode.as_deref(),
        Some("plan"),
        "agent B should apply the concurrent mode override"
    );
    let b_calls = state_b.set_config_calls();
    assert!(
        b_calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "agent B must apply the preserved model override; calls={:?}",
        b_calls
    );
    assert!(
        b_calls
            .iter()
            .any(|(_, cfg, val)| cfg == "mode" && val == "plan"),
        "agent B must apply the concurrent mode override; calls={:?}",
        b_calls
    );
    assert_eq!(state_a.prompt_count.load(Ordering::SeqCst), 0);
    assert_eq!(state_b.prompt_count.load(Ordering::SeqCst), 1);
    let config_option_events = sink
        .events()
        .into_iter()
        .filter(|(name, payload)| {
            name == "prompt-update"
                && payload.get("type").and_then(Value::as_str) == Some("configOptions")
        })
        .count();
    assert_eq!(
        config_option_events, 1,
        "exactly one ConfigOptions event (agent B's commit) should be emitted"
    );
    assert!(!ui_events_contain(&sink, OLD_PROMPT_MODEL));
    assert!(!ui_events_contain(&sink, "Failed default model"));
}

#[tokio::test]
async fn session_acp_id_persist_failure_rolls_back_cache_and_closes_client() {
    let db = init_memory_db().await.unwrap();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Persist Failure Rollback".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    query(
        "CREATE TRIGGER fail_acp_session_update \
         BEFORE UPDATE OF acp_session_id ON sessions \
         WHEN NEW.acp_session_id IS NOT NULL \
         BEGIN SELECT RAISE(ABORT, 'injected acp_session_id failure'); END",
    )
    .execute(&db)
    .await
    .unwrap();

    let err = list_agent_acp_sessions(None, &db, &acp, session.id.clone())
        .await
        .expect_err("acp_session_id persistence failure must propagate");
    assert!(
        err.contains("injected acp_session_id failure"),
        "unexpected error: {err}"
    );
    assert_eq!(state.initialize_count.load(Ordering::SeqCst), 1);
    assert_eq!(state.session_new_count.load(Ordering::SeqCst), 1);
    assert!(
        acp.sessions.lock().await.is_empty(),
        "failed persistence must remove the just-inserted cache entry"
    );
    wait_for_active_connections(&state, 0, 5_000).await;
    let row = service::get_session(&db, session.id.clone()).await.unwrap();
    assert!(row.acp_session_id.is_none());
}

#[tokio::test]
async fn live_prompt_catalog_update_rejected_after_generation_bump_and_stale_client_evicted() {
    let db = init_memory_db().await.unwrap();
    let state = MockAgentState::new(default_catalog(), default_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Prompt Guard Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let acp = ephemeral_manager();

    send_prompt(None, &db, &acp, session.id.clone(), "open".to_string(), None)
        .await
        .expect("initial prompt opens and caches the session");
    assert_eq!(state.prompt_count.load(Ordering::SeqCst), 1);
    assert!(acp.sessions.lock().await.contains_key(&session.id));
    assert_eq!(catalog_row_count(&db, &agent.id).await, 1);

    *state.prompt_config_options.lock().unwrap() = Some(mock_catalog(
        &[DEFAULT_MODEL, CHOSEN_MODEL, OLD_PROMPT_MODEL],
        OLD_PROMPT_MODEL,
    ));
    let gate = ProbeGate::new();
    *state.prompt_gate.lock().unwrap() = Some(Arc::clone(&gate));
    let sink = Arc::new(RecordingSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let db_task = db.clone();
    let acp_task = Arc::clone(&acp);
    let sid = session.id.clone();
    let prompt_handle = tokio::spawn(async move {
        send_prompt(
            Some(sink_dyn),
            &db_task,
            &acp_task,
            sid,
            "race".to_string(),
            None,
        )
        .await
    });
    gate.wait_entered(30_000).await;

    // Simulate an agent config/catalog invalidation while the live prompt is
    // in flight. update_agent_connection closes cached clients (which would
    // abort the prompt via its error path), so bump the generation directly to
    // exercise the prompt-end catalog guard on a live client.
    invalidate_agent_catalog(&db, &acp, &agent.id).await;
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(!acp.probed_options.lock().await.contains_key(&agent.id));
    assert!(
        acp.sessions.lock().await.contains_key(&session.id),
        "invalidation alone must not tear down the live session before the prompt ends"
    );

    gate.release.notify_one();
    prompt_handle
        .await
        .unwrap()
        .expect("live prompt should complete on the existing client");

    assert!(
        !acp.probed_options.lock().await.contains_key(&agent.id),
        "prompt-path catalog update must be rejected after a generation bump; got {:?}",
        acp.probed_options.lock().await.get(&agent.id)
    );
    assert!(
        !acp.probed_catalog_meta.lock().await.contains_key(&agent.id),
        "prompt-path metadata must be rejected after a generation bump"
    );
    assert_eq!(catalog_row_count(&db, &agent.id).await, 0);
    assert!(
        !acp.sessions.lock().await.contains_key(&session.id),
        "generation-mismatch guard must evict the stale cached client"
    );
    wait_for_active_connections(&state, 0, 5_000).await;
}

async fn create_project_with_defaults(
    db: &sqlx::SqlitePool,
    name: &str,
    agent_id: &str,
    defaults: &str,
) -> helix_core::models::Project {
    create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent_id.to_string()),
        Some(defaults.to_string()),
        None,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn omp_like_catalog_invalid_project_model_falls_back_to_valid_agent_default() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(omp_like_catalog(), omp_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(
        &db,
        &mock,
        r#"{"model":"homelab/auto","thinking":"medium"}"#,
    )
    .await;
    let project = create_project_with_defaults(
        &db,
        "Helix",
        &agent.id,
        r#"{"model":"gemini-4-neon","thought_level":"medium"}"#,
    )
    .await;
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "OMP Defaults".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let acp = ephemeral_manager();
    let stored_session = service::get_session(&db, session.id.clone()).await.unwrap();
    let resolved = service::resolve_session_config_options(
        &db,
        &acp,
        &stored_session,
        Some(Duration::from_secs(2)),
    )
    .await;
    assert_eq!(
        option_value(&resolved, "model").as_deref(),
        Some(OMP_AGENT_MODEL),
        "invalid project model must fall back to the valid agent model default: {:?}",
        resolved
    );
    assert_eq!(
        option_value(&resolved, "thinking").as_deref(),
        Some("medium"),
        "unknown project thought_level id must leave the valid agent thinking default: {:?}",
        resolved
    );
    assert!(
        !resolved.iter().any(|o| o.id == "thought_level"),
        "unknown project option id must not appear in the OMP catalog: {:?}",
        resolved
    );

    send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .expect("send_prompt with OMP-like catalog");

    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == OMP_AGENT_MODEL),
        "valid agent model default must be applied: {:?}",
        calls
    );
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thinking" && val == "medium"),
        "valid agent thinking default must be applied: {:?}",
        calls
    );
    assert!(
        !calls.iter().any(|(_, cfg, _)| cfg == "thought_level"),
        "unknown project option id must never be sent to the agent: {:?}",
        calls
    );
    assert!(
        !calls.iter().any(|(_, _, val)| val == PROJECT_GEMINI_MODEL),
        "invalid project model must never be sent to the agent: {:?}",
        calls
    );

    let cached_opts = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .expect("session should be cached")
        .config_options
        .clone();
    assert_eq!(
        option_value(&cached_opts, "model").as_deref(),
        Some(OMP_AGENT_MODEL)
    );
    assert_eq!(
        option_value(&cached_opts, "thinking").as_deref(),
        Some("medium")
    );

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(OMP_AGENT_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("medium"));
}

#[tokio::test]
async fn unknown_project_option_id_is_ignored_for_omp_like_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(omp_like_catalog(), omp_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(&db, &mock, r#"{"model":"homelab/auto"}"#).await;
    let project = create_project_with_defaults(
        &db,
        "Helix",
        &agent.id,
        r#"{"thought_level":"medium","thinking":"high"}"#,
    )
    .await;
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Unknown Option".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let acp = ephemeral_manager();
    send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .unwrap();

    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == OMP_AGENT_MODEL),
        "valid agent default must still be applied: {:?}",
        calls
    );
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thinking" && val == "high"),
        "valid sibling project option must still apply: {:?}",
        calls
    );
    assert!(
        !calls.iter().any(|(_, cfg, _)| cfg == "thought_level"),
        "unknown project option id must be ignored: {:?}",
        calls
    );

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(OMP_AGENT_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("high"));
}

#[tokio::test]
async fn valid_project_defaults_override_agent_defaults_when_supported_by_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(omp_like_catalog(), omp_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(
        &db,
        &mock,
        r#"{"model":"homelab/auto","thinking":"medium"}"#,
    )
    .await;
    let project = create_project_with_defaults(
        &db,
        "Helix",
        &agent.id,
        r#"{"model":"provider-y/model-y","thinking":"high"}"#,
    )
    .await;
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Valid Project Override".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let acp = ephemeral_manager();
    send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .unwrap();

    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "valid project model must override the agent default: {:?}",
        calls
    );
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thinking" && val == "high"),
        "valid project thinking value must override the agent default: {:?}",
        calls
    );
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == OMP_AGENT_MODEL),
        "overridden agent model default must not be sent: {:?}",
        calls
    );
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thinking" && val == "medium"),
        "overridden agent thinking default must not be sent: {:?}",
        calls
    );

    let cached_opts = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .expect("session should be cached")
        .config_options
        .clone();
    assert_eq!(
        option_value(&cached_opts, "model").as_deref(),
        Some(CHOSEN_MODEL)
    );
    assert_eq!(
        option_value(&cached_opts, "thinking").as_deref(),
        Some("high")
    );

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(CHOSEN_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("high"));
}

#[tokio::test]
async fn antigravity_like_catalog_receives_project_model_and_thought_level_defaults() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(antigravity_like_catalog(), antigravity_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(
        &db,
        &mock,
        r#"{"model":"provider-x/model-x","thought_level":"low"}"#,
    )
    .await;
    let project = create_project_with_defaults(
        &db,
        "Antigravity Project",
        &agent.id,
        r#"{"model":"gemini-4-neon","thought_level":"medium"}"#,
    )
    .await;
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Antigravity Defaults".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let acp = ephemeral_manager();
    send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "hello".to_string(),
        None,
    )
    .await
    .unwrap();

    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == PROJECT_GEMINI_MODEL),
        "project model must apply when present in the catalog: {:?}",
        calls
    );
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thought_level" && val == "medium"),
        "project thought_level must apply when present in the catalog: {:?}",
        calls
    );
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "overridden agent model default must not be sent: {:?}",
        calls
    );
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thought_level" && val == "low"),
        "overridden agent thought_level default must not be sent: {:?}",
        calls
    );

    let cached_opts = acp
        .sessions
        .lock()
        .await
        .get(&session.id)
        .expect("session should be cached")
        .config_options
        .clone();
    assert_eq!(
        option_value(&cached_opts, "model").as_deref(),
        Some(PROJECT_GEMINI_MODEL)
    );
    assert_eq!(
        option_value(&cached_opts, "thought_level").as_deref(),
        Some("medium")
    );

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(PROJECT_GEMINI_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("medium"));
}

#[tokio::test]
async fn resolve_agent_options_for_create_scopes_defaults_to_agent_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(omp_like_catalog(), omp_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(
        &db,
        &mock,
        r#"{"model":"homelab/auto","thinking":"medium"}"#,
    )
    .await;
    let project = create_project_with_defaults(
        &db,
        "Helix",
        &agent.id,
        r#"{"model":"gemini-4-neon","thought_level":"medium"}"#,
    )
    .await;
    let acp = ephemeral_manager();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &acp.app_control,
        sink: None,
        calling_session_id: None,
    };
    let args = json!({
        "projectId": project.id,
        "agentId": agent.id,
        "title": "Created OMP",
        "model": OMP_AGENT_MODEL
    });
    let created = handle_create_session(&ctx, args.as_object().unwrap())
        .await
        .expect("handle_create_session");
    let created_opts: Vec<SessionConfigOption> =
        serde_json::from_value(created["configOptions"].clone()).unwrap();
    assert_eq!(
        option_value(&created_opts, "model").as_deref(),
        Some(OMP_AGENT_MODEL)
    );
    assert_eq!(
        option_value(&created_opts, "thinking").as_deref(),
        Some("medium"),
        "create-time options must keep the valid agent thinking default"
    );
    assert!(
        !created_opts.iter().any(|o| o.id == "thought_level"),
        "unknown project option id must not appear in create-time options: {:?}",
        created_opts
    );
    assert_eq!(created["resolvedModel"].as_str(), Some(OMP_AGENT_MODEL));
    assert_eq!(created["thoughtLevel"].as_str(), Some("medium"));

    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let stored = service::get_session(&db, session_id).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(OMP_AGENT_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("medium"));
}

#[tokio::test]
async fn switch_session_context_scopes_project_defaults_to_target_agent_catalog() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(omp_like_catalog(), omp_like_catalog());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent_with_defaults(
        &db,
        &mock,
        r#"{"model":"homelab/auto","thinking":"medium"}"#,
    )
    .await;
    let project = create_project_with_defaults(
        &db,
        "Helix",
        &agent.id,
        r#"{"model":"gemini-4-neon","thought_level":"medium"}"#,
    )
    .await;
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Switch Context".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let acp = ephemeral_manager();
    let switched = switch_session_context(
        None,
        &db,
        &acp,
        session.id.clone(),
        Some(agent.id.clone()),
        None,
        None,
        ContextTransferMode::Fresh,
        None,
    )
    .await
    .expect("switch_session_context");

    assert_eq!(
        option_value(&switched.config_options, "model").as_deref(),
        Some(OMP_AGENT_MODEL),
        "switched options must use valid agent default instead of invalid project model: {:?}",
        switched.config_options
    );
    assert_eq!(
        option_value(&switched.config_options, "thinking").as_deref(),
        Some("medium"),
        "switched options must keep valid agent thinking default: {:?}",
        switched.config_options
    );
    assert!(
        !switched
            .config_options
            .iter()
            .any(|o| o.id == "thought_level"),
        "unknown project option id must not appear after switch: {:?}",
        switched.config_options
    );
    assert!(
        mock_state.set_config_calls().is_empty(),
        "switch_session_context must not send invalid defaults to the agent: {:?}",
        mock_state.set_config_calls()
    );

    let stored = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(stored.resolved_model.as_deref(), Some(OMP_AGENT_MODEL));
    assert_eq!(stored.resolved_thought_level.as_deref(), Some("medium"));
}

#[tokio::test]
async fn resume_with_empty_config_options_still_applies_persisted_override() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), Vec::new());
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Empty Resume Override".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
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
        .bind("omp-empty-resume")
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
    .expect("resume with empty configOptions should still run prompt");

    assert_eq!(mock_state.session_resume_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 0);
    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == CHOSEN_MODEL),
        "persisted explicit override must still be sent on empty-catalog resume: {:?}",
        calls
    );
    assert!(
        !calls
            .iter()
            .any(|(_, cfg, val)| cfg == "model" && val == DEFAULT_MODEL),
        "agent default must not be applied on resume: {:?}",
        calls
    );
    assert!(
        ui_events_contain(&sink, &format!("Applied default model = {}", CHOSEN_MODEL)),
        "override application should be reported"
    );

    let after = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        after.resolved_model.as_deref(),
        Some(CHOSEN_MODEL),
        "persisted resolved model must survive an empty resume catalog"
    );
    assert_eq!(
        parse_overrides(&after.config_overrides)
            .get("model")
            .map(String::as_str),
        Some(CHOSEN_MODEL),
        "persisted explicit override must survive an empty resume catalog"
    );
}

#[tokio::test]
async fn resume_with_legacy_models_modes_keeps_override_for_other_option() {
    let db = init_memory_db().await.unwrap();
    let mock_state = MockAgentState::new(default_catalog(), Vec::new());
    *mock_state.resume_models.lock().unwrap() = Some(json!({
        "currentModelId": DEFAULT_MODEL,
        "availableModels": [
            { "modelId": DEFAULT_MODEL, "name": "Model X" },
            { "modelId": CHOSEN_MODEL, "name": "Model Y" }
        ]
    }));
    *mock_state.resume_modes.lock().unwrap() = Some(json!({
        "currentModeId": "default",
        "availableModes": [
            { "id": "default", "name": "Default" },
            { "id": "plan", "name": "Plan" }
        ]
    }));
    let mock = start_mock_acp_agent(Arc::clone(&mock_state)).await;
    let agent = create_mock_agent(&db, &mock).await;
    let session = create_session(
        &db,
        None,
        "Legacy Resume Override".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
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
        "thought_level".to_string(),
        "high".to_string(),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("omp-legacy-resume")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let acp_restarted = ephemeral_manager();
    send_prompt(
        None,
        &db,
        &acp_restarted,
        session.id.clone(),
        "continue".to_string(),
        None,
    )
    .await
    .expect("legacy models/modes resume should still run prompt");

    assert_eq!(mock_state.session_resume_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock_state.session_new_count.load(Ordering::SeqCst), 0);
    let calls = mock_state.set_config_calls();
    assert!(
        calls
            .iter()
            .any(|(_, cfg, val)| cfg == "thought_level" && val == "high"),
        "explicit override for an option outside the legacy models/modes catalog must still be sent: {:?}",
        calls
    );
    assert!(
        !calls.iter().any(|(_, cfg, _)| cfg == "model"),
        "resume must not re-apply synthesized legacy model values as defaults: {:?}",
        calls
    );

    let after = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        parse_overrides(&after.config_overrides)
            .get("thought_level")
            .map(String::as_str),
        Some("high"),
        "persisted explicit override must survive legacy resume response"
    );
    assert_eq!(
        after.resolved_thought_level.as_deref(),
        Some("high"),
        "persisted resolved thought level must survive partial legacy resume catalog"
    );
    let cached_opts = acp_restarted
        .sessions
        .lock()
        .await
        .get(&session.id)
        .expect("resumed session should be cached")
        .config_options
        .clone();
    assert_eq!(
        option_value(&cached_opts, "model").as_deref(),
        Some(DEFAULT_MODEL)
    );
    assert_eq!(
        option_value(&cached_opts, "mode").as_deref(),
        Some("default")
    );
}
