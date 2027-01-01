use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{AgentConnection, Project, Session};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    bridge_peer_worker_event, build_remote_loop_substep_node_config,
    resolve_remote_task_spec_binding, resolve_teamwork_role_logical_bindings, PeerStreamBridgeState,
};
use helix_core::teamwork::remote_run::build_remote_native_roles;
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_task, list_teamwork_notes, upsert_teamwork_tasks,
    TeamRoleConfig, TeamworkRun, TeamworkRunConfig, TeamworkTask, UpsertTeamworkTaskInput,
};
use helix_core::worker::{
    resolve_remote_task_binding_on_worker, PeerWorkerManager, RemoteSyncSpec, RemoteTaskSpec,
    WorkerBindingResolvedPayload,
};
use helix_core::worker_nodes::{create_worker_node, UpsertWorkerNodeInput};
use helix_core::workflows::{
    compile_workflow_plan, parse_workflow_node_config, parse_workflow_yaml,
    persist_compiled_workflow_plan, validate_and_resolve_inputs, DeclaredBindingLayer,
    StartWorkflowRunInput, WorkflowBindingPolicy, WorkflowDefinition, WorkflowFormat,
    WorkflowNodeConfig, WorkflowRecord, WorkflowSourceKind, WorkflowSummary,
};
use serde_json::{json, Value};
use sqlx::query;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

fn model_catalog(
    option_id: &str,
    default: &str,
    choices: &[(&str, &str)],
) -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: option_id.to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: default.to_string(),
        options: choices
            .iter()
            .map(|(value, name)| choice(value, name))
            .collect(),
    }]
}

fn model_catalog_with_thought_level(
    option_id: &str,
    default: &str,
    choices: &[(&str, &str)],
) -> Vec<SessionConfigOption> {
    let mut options = model_catalog(option_id, default, choices);
    options.push(SessionConfigOption {
        id: "thought_level".to_string(),
        name: "Thought level".to_string(),
        category: Some("thought_level".to_string()),
        kind: "select".to_string(),
        current_value: "medium".to_string(),
        options: vec![
            choice("low", "Low"),
            choice("medium", "Medium"),
            choice("high", "High"),
        ],
    });
    options
}

fn worker_agent_catalog() -> Vec<SessionConfigOption> {
    model_catalog_with_thought_level(
        "model",
        "homelab/auto",
        &[
            ("homelab/auto", "Auto (Homelab)"),
            ("homelab/fast", "Fast (Homelab)"),
        ],
    )
}

async fn seed_agent(db: &Db, name: &str, kind: Option<&str>) -> AgentConnection {
    service::create_agent_connection_with_kind(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        kind.map(str::to_string),
    )
    .await
    .expect("create agent connection")
}

async fn seed_agent_with_transport(
    db: &Db,
    name: &str,
    kind: Option<&str>,
    transport: &str,
    config: Value,
) -> AgentConnection {
    service::create_agent_connection_with_kind(
        db,
        name.to_string(),
        transport.to_string(),
        config.to_string(),
        None,
        kind.map(str::to_string),
    )
    .await
    .expect("create agent connection")
}

async fn seed_catalog(db: &Db, agent_id: &str, options: &[SessionConfigOption]) {
    let options_json = serde_json::to_string(options).expect("serialize catalog");
    query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, '[]', 0, 0, '', 'test-fingerprint', 1) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, fingerprint = excluded.fingerprint, fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(agent_id)
    .bind(&options_json)
    .execute(db)
    .await
    .expect("seed agent catalog");
}

fn base_spec(
    working_dir: &str,
    agent_connection_id: Option<&str>,
    agent_kind: Option<&str>,
    agent_name: Option<&str>,
    model: Option<&str>,
    config_options: HashMap<String, String>,
    policy: &str,
) -> RemoteTaskSpec {
    let remote_task_id = format!("rt-{}", Uuid::new_v4().simple());
    RemoteTaskSpec {
        remote_task_id: remote_task_id.clone(),
        run_id: String::new(),
        task_id: remote_task_id,
        task_key: "T1".to_string(),
        title: "Remote binding test".to_string(),
        prompt: "Say ok".to_string(),
        working_dir: working_dir.to_string(),
        sync: RemoteSyncSpec::None,
        use_worktree: false,
        agent_connection_id: agent_connection_id.map(str::to_string),
        agent_kind: agent_kind.map(str::to_string),
        agent_name: agent_name.map(str::to_string),
        model: model.map(str::to_string),
        config_options,
        binding_policy: policy.to_string(),
        binding_layers: vec![],
        coordinator_mcp_url: String::new(),
        coordinator_mcp_token: String::new(),
        mcp_via_ws: false,
        auto_approve: true,
        max_permission_mode: None,
        max_continuations: 0,
        keep_alive: false,
        propagated_skills: vec![],
        inject_skills_catalog: None,
    }
}

fn ephemeral_acp_manager() -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )))
}

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    fn payloads(&self, event: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == event)
            .map(|(_, payload)| payload.clone())
            .collect()
    }

    fn find_for_task(&self, event: &str, remote_task_id: &str) -> Option<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .find(|(name, payload)| {
                name == event
                    && payload.get("remoteTaskId").and_then(|v| v.as_str()) == Some(remote_task_id)
            })
            .map(|(_, payload)| payload.clone())
    }

    fn index_for_task(&self, event: &str, remote_task_id: &str) -> Option<usize> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .position(|(name, payload)| {
                name == event
                    && payload.get("remoteTaskId").and_then(|v| v.as_str()) == Some(remote_task_id)
            })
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

async fn wait_for_worker_finished(
    recorder: &RecordingSink,
    remote_task_id: &str,
    timeout: Duration,
) -> Value {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(payload) = recorder.find_for_task("worker:finished", remote_task_id) {
            return payload;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for worker:finished ({}); events={:?}",
                remote_task_id,
                recorder.events()
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ---------------------------------------------------------------------------
// Mock worker-side WebSocket ACP agent
// ---------------------------------------------------------------------------

struct MockWorkerAgentState {
    options: Vec<SessionConfigOption>,
    reject_config_ids: Mutex<Vec<String>>,
    set_config_calls: Mutex<Vec<(String, String, String)>>,
    prompt_count: AtomicUsize,
}

impl MockWorkerAgentState {
    fn new(options: Vec<SessionConfigOption>) -> Arc<Self> {
        Arc::new(Self {
            options,
            reject_config_ids: Mutex::new(Vec::new()),
            set_config_calls: Mutex::new(Vec::new()),
            prompt_count: AtomicUsize::new(0),
        })
    }

    fn reject_config(&self, config_id: &str) {
        self.reject_config_ids
            .lock()
            .unwrap()
            .push(config_id.to_string());
    }

    fn calls(&self) -> Vec<(String, String, String)> {
        self.set_config_calls.lock().unwrap().clone()
    }
}

async fn send_ws(ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>, value: Value) {
    let _ = ws.send(WsMessage::Text(value.to_string().into())).await;
}

async fn start_mock_worker_acp_agent(state: Arc<MockWorkerAgentState>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock acp listener");
    let addr = listener.local_addr().expect("mock acp addr");
    let state_loop = Arc::clone(&state);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = Arc::clone(&state_loop);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut current_options = state.options.clone();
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
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": {
                                            "protocolVersion": 1,
                                            "agentInfo": { "name": "mock-worker-acp", "version": "1.0" },
                                            "agentCapabilities": {
                                                "loadSession": true,
                                                "sessionCapabilities": { "resume": {}, "load": {}, "list": {} },
                                                "promptCapabilities": { "image": true }
                                            }
                                        }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/new" => {
                            current_options = state.options.clone();
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": {
                                            "sessionId": format!("mock-acp-{}", Uuid::new_v4().simple()),
                                            "configOptions": current_options,
                                            "availableCommands": []
                                        }
                                    }),
                                )
                                .await;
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
                            state.set_config_calls.lock().unwrap().push((
                                sid,
                                cfg.clone(),
                                val.clone(),
                            ));
                            let rejected = state
                                .reject_config_ids
                                .lock()
                                .unwrap()
                                .iter()
                                .any(|id| id == &cfg);
                            if rejected {
                                if let Some(id_val) = id {
                                    send_ws(
                                        &mut ws,
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id_val,
                                            "error": {
                                                "code": -32603,
                                                "message": format!("config option '{}' rejected by mock worker agent", cfg)
                                            }
                                        }),
                                    )
                                    .await;
                                }
                                continue;
                            }
                            for opt in &mut current_options {
                                if opt.id == cfg {
                                    opt.current_value = val.clone();
                                }
                            }
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": { "configOptions": current_options }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/prompt" => {
                            state.prompt_count.fetch_add(1, Ordering::SeqCst);
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("mock-acp")
                                .to_string();
                            send_ws(
                                &mut ws,
                                json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": sid,
                                        "update": {
                                            "sessionUpdate": "agent_message_chunk",
                                            "content": { "type": "text", "text": "ok" }
                                        }
                                    }
                                }),
                            )
                            .await;
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": { "stopReason": "end_turn" }
                                    }),
                                )
                                .await;
                            }
                        }
                        _ => {
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "error": { "code": -32601, "message": format!("Unsupported method: {}", method) }
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                }
            });
        }
    });
    format!("ws://{}/acp", addr)
}

// ---------------------------------------------------------------------------
// 1. Worker-side resolution against the worker's own DB/catalog
// ---------------------------------------------------------------------------

#[tokio::test]
async fn worker_resolves_kind_name_and_model_against_own_connections_and_catalog() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-resolve");

    // Coordinator-side/original UUIDs obviously differ from these worker-local UUIDs.
    let omp = seed_agent(&db, "Oh My Pi", Some("omp")).await;
    seed_catalog(
        &db,
        &omp.id,
        &model_catalog_with_thought_level(
            "model",
            "homelab/auto",
            &[
                ("homelab/auto", "Auto (Homelab)"),
                ("homelab/fast", "Fast (Homelab)"),
            ],
        ),
    )
    .await;
    let claude = seed_agent(&db, "Claude Code", Some("claude-code")).await;
    seed_catalog(
        &db,
        &claude.id,
        &model_catalog(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                ("claude-opus-4-5", "Claude Opus 4.5"),
            ],
        ),
    )
    .await;

    // Kind + renamed connection name + model display-name match -> worker-local agent.
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("CLAUDE-CODE"),
        Some("  claude code  "),
        Some("Claude Opus 4.5"),
        HashMap::new(),
        "strict",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect("resolve worker binding by kind/name");
    assert_eq!(resolved.agent.id, claude.id);
    assert_eq!(resolved.agent.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(resolved.report.agent.source, "remoteTaskSpec");
    assert_eq!(resolved.report.model.status, "canonical");
    assert_eq!(
        resolved.report.model.resolved_value.as_deref(),
        Some("claude-opus-4-5")
    );
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("model")
            .map(String::as_str),
        Some("claude-opus-4-5")
    );
    assert!(resolved.warnings.is_empty());

    // Unique prefix match + model config options applied under canonical key.
    let spec_cfg = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        None,
        Some("homelab/f"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "strict",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec_cfg)
        .await
        .expect("resolve worker binding by kind + prefix");
    assert_eq!(resolved.agent.id, omp.id);
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("model")
            .map(String::as_str),
        Some("homelab/fast")
    );
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    let payload = resolved.to_event_payload(&spec_cfg, &resolved.warnings);
    assert_eq!(payload.remote_task_id, spec_cfg.remote_task_id);
    assert_eq!(payload.task_key, "T1");
    assert_eq!(payload.binding_policy, "strict");
    assert_eq!(payload.agent.id, omp.id);
    assert_eq!(payload.agent.name, "Oh My Pi");
    assert_eq!(payload.agent.kind.as_deref(), Some("omp"));
    assert!(payload.agent.is_default);
    assert_eq!(payload.agent.source, "remoteTaskSpec");
    assert_eq!(payload.model.value.as_deref(), Some("homelab/fast"));
    assert_eq!(
        payload.model.display_name.as_deref(),
        Some("Fast (Homelab)")
    );
    assert_eq!(payload.model.status, "canonical");
    assert_eq!(payload.model.source.as_deref(), Some("remoteTaskSpec"));
    assert!(payload.warnings.is_empty());
}

#[tokio::test]
async fn worker_resolution_strict_failures_are_structured_binding_unresolved() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-strict-fail");
    let omp = seed_agent(&db, "Oh My Pi", Some("omp")).await;
    seed_catalog(&db, &omp.id, &worker_agent_catalog()[..1].to_vec()).await;

    // Unknown kind -> structured error listing available kinds.
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("antigravity"),
        None,
        None,
        HashMap::new(),
        "strict",
    );
    let err = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect_err("unknown kind must fail strict");
    assert!(err.starts_with("BINDING_UNRESOLVED"), "err={}", err);
    assert!(err.contains("UNKNOWN_AGENT_KIND"), "err={}", err);
    assert!(err.contains("omp"), "available kinds listed: {}", err);

    // UUID-shaped pin not on this worker -> pin mismatch with portable hint, never kind.
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        Some("11111111-1111-4111-8111-111111111111"),
        Some("omp"),
        None,
        None,
        HashMap::new(),
        "strict",
    );
    let err = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect_err("uuid pin mismatch must fail strict");
    assert!(err.contains("UNKNOWN_AGENT_CONNECTION"), "err={}", err);
    assert!(err.contains("agentKind"), "portable hint: {}", err);

    // Catalog unavailable under strict blocks instead of passing a raw model through.
    let unprobed = seed_agent(&db, "Unprobed Claude", Some("claude-code")).await;
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("claude-code"),
        None,
        Some("claude-opus-4-5"),
        HashMap::new(),
        "strict",
    );
    let err = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect_err("catalog unavailable must fail strict");
    assert!(err.contains("AGENT_CATALOG_UNAVAILABLE"), "err={}", err);
    assert!(err.contains(&unprobed.id), "err={}", err);

    // Duplicate display name -> AMBIGUOUS_MODEL (never first-match).
    let dup = seed_agent(&db, "Dup Models", Some("dup-agent")).await;
    seed_catalog(
        &db,
        &dup.id,
        &model_catalog(
            "model",
            "dup-a",
            &[("dup-a", "Shared Name"), ("dup-b", "Shared Name")],
        ),
    )
    .await;
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("dup-agent"),
        None,
        Some("Shared Name"),
        HashMap::new(),
        "strict",
    );
    let err = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect_err("duplicate display name must fail strict");
    assert!(err.contains("AMBIGUOUS_MODEL"), "err={}", err);
}

#[tokio::test]
async fn worker_fallback_records_warnings_and_walks_lower_layers() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-fallback");
    let omp = seed_agent(&db, "Oh My Pi", Some("omp")).await;
    seed_catalog(
        &db,
        &omp.id,
        &model_catalog_with_thought_level(
            "model",
            "homelab/auto",
            &[
                ("homelab/auto", "Auto (Homelab)"),
                ("homelab/fast", "Fast (Homelab)"),
            ],
        ),
    )
    .await;
    let unprobed = seed_agent(&db, "Claude Unprobed", Some("claude-code")).await;

    // Unknown kind + unknown model -> fallback skips both and resolves worker default agent
    // with no explicit model.
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("antigravity"),
        None,
        Some("gemini-pro"),
        HashMap::new(),
        "fallback",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect("fallback must resolve via worker defaults");
    assert_eq!(resolved.agent.id, omp.id);
    assert_eq!(resolved.report.agent.source, "globalDefault");
    assert_eq!(resolved.report.model.status, "default");
    assert!(resolved.binding.config_options.get("model").is_none());
    let codes: Vec<&str> = resolved.warnings.iter().map(|w| w.code.as_str()).collect();
    assert!(codes.contains(&"UNKNOWN_AGENT_KIND"), "codes={:?}", codes);
    assert!(codes.contains(&"MODEL_FALLBACK"), "codes={:?}", codes);
    assert!(resolved
        .warnings
        .iter()
        .any(|w| w.layer == "remoteTaskSpec"));

    // Catalog unavailable under fallback -> raw model passed through + MODEL_UNVERIFIED.
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("claude-code"),
        Some("Claude Unprobed"),
        Some("raw-model"),
        HashMap::new(),
        "fallback",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect("fallback must allow unverified model");
    assert_eq!(resolved.agent.id, unprobed.id);
    assert_eq!(resolved.report.model.status, "unverified");
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("model")
            .map(String::as_str),
        Some("raw-model")
    );
    assert!(resolved
        .warnings
        .iter()
        .any(|w| w.code == "MODEL_UNVERIFIED"));

    // Duplicate display name under fallback -> MODEL_FALLBACK, model dropped.
    let dup = seed_agent(&db, "Dup Models Fallback", Some("dup-agent")).await;
    seed_catalog(
        &db,
        &dup.id,
        &model_catalog(
            "model",
            "dup-a",
            &[("dup-a", "Shared Name"), ("dup-b", "Shared Name")],
        ),
    )
    .await;
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("dup-agent"),
        None,
        Some("Shared Name"),
        HashMap::new(),
        "fallback",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect("fallback must drop ambiguous model");
    assert_eq!(resolved.agent.id, dup.id);
    assert!(resolved.binding.config_options.get("model").is_none());
    assert!(resolved.warnings.iter().any(|w| w.code == "MODEL_FALLBACK"));

    // Invalid policy string defaults to strict (never silently fallback).
    let mut strict_spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("antigravity"),
        None,
        None,
        HashMap::new(),
        "bogus-policy",
    );
    strict_spec.binding_policy = "bogus".to_string();
    let err = resolve_remote_task_binding_on_worker(&db, &strict_spec)
        .await
        .expect_err("unknown policy string must behave strictly");
    assert!(err.contains("BINDING_UNRESOLVED"), "err={}", err);
}

// ---------------------------------------------------------------------------
// 2. Coordinator RemoteTaskSpec binding resolution
// ---------------------------------------------------------------------------

fn workflow_record_from_yaml(yaml: &str) -> (WorkflowRecord, WorkflowDefinition) {
    let parsed = parse_workflow_yaml(yaml).expect("parse workflow yaml");
    let def = parsed.definition.clone();
    let step_count = def.stages.iter().map(|s| s.steps.len()).sum();
    let record = WorkflowRecord {
        summary: WorkflowSummary {
            workflow_id: "wf-remote-binding-test".to_string(),
            slug: def.id.clone(),
            name: def.name.clone(),
            description: def.description.clone(),
            category: def.category.clone(),
            version: def.version,
            mode: def.mode,
            binding_policy: def.binding_policy,
            source_kind: WorkflowSourceKind::Workspace,
            format: WorkflowFormat::Yaml,
            is_read_only: false,
            project_id: None,
            file_path: None,
            relative_path: None,
            shadowed_by: None,
            has_uncommitted_changes: false,
            stage_count: def.stages.len(),
            step_count,
            agent_count: 0,
            check_count: 0,
            gate_count: 0,
            loop_count: 0,
            valid: true,
            diagnostics: Vec::new(),
            inputs: def.inputs.clone(),
            team: def.team.clone(),
            stages: Vec::new(),
            updated_at: None,
        },
        raw_content: yaml.to_string(),
        definition: Some(def.clone()),
    };
    (record, def)
}

async fn compile_persist_yaml(
    db: &Db,
    session_id: &str,
    project_id: &str,
    yaml: &str,
) -> (TeamworkRun, Vec<TeamworkTask>) {
    let (record, def) = workflow_record_from_yaml(yaml);
    let input = StartWorkflowRunInput {
        session_id: session_id.to_string(),
        workflow_id: record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: Some(project_id.to_string()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };
    let resolved =
        validate_and_resolve_inputs(&def, &input.inputs, None).expect("resolve workflow inputs");
    let plan = compile_workflow_plan(db, &record, &input, &resolved)
        .await
        .expect("compile workflow plan");
    persist_compiled_workflow_plan(None, db, session_id, &plan)
        .await
        .expect("persist compiled workflow plan")
}

async fn create_remote_node(db: &Db, name: &str) -> helix_core::worker_nodes::WorkerNode {
    let store = SecretStore::ephemeral();
    create_worker_node(
        db,
        &store,
        UpsertWorkerNodeInput {
            name: name.to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:7420".to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker node")
}

async fn seed_run_task_for_binding(
    db: &Db,
    local_agent_id: Option<String>,
    config_options_json: &str,
    node_config_json: Option<&str>,
) -> (Project, Session, TeamworkRun, TeamworkTask) {
    let tmp = TempDirGuard::new("helix-remote-binding-run");
    let project = service::create_project(
        db,
        "Remote Binding Project".to_string(),
        String::new(),
        String::new(),
        tmp.path().to_string_lossy().to_string(),
        local_agent_id.clone(),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        db,
        Some(project.id.clone()),
        "Remote Binding Session".to_string(),
        local_agent_id.clone(),
    )
    .await
    .expect("create session");
    let run_id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Remote binding goal', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .expect("insert teamwork run");
    let tasks = upsert_teamwork_tasks(
        db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Remote task".to_string(),
            description: String::new(),
            acceptance_criteria: String::new(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: local_agent_id,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .expect("upsert task");
    query(
        "UPDATE teamwork_tasks SET config_options_json = ?, node_config_json = ?, updated_at = ? WHERE id = ?",
    )
    .bind(config_options_json)
    .bind(node_config_json)
    .bind(&now)
    .bind(&tasks[0].id)
    .execute(db)
    .await
    .expect("update task snapshot");
    let task = get_teamwork_task(db, &tasks[0].id)
        .await
        .expect("reload task");
    let run = get_teamwork_run(db, &run_id).await.expect("reload run");
    // Leak the temp dir for the lifetime of the in-memory DB test.
    std::mem::forget(tmp);
    (project, session, run, task)
}

#[tokio::test]
async fn coordinator_remote_task_binding_forwards_logical_refs_and_never_injects_local_defaults() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-remote-spec-binding");
    let local_claude = seed_agent(&db, "Local Claude", Some("claude-code")).await;
    let custom_local = seed_agent(&db, "Custom Local", None).await;
    let node = create_remote_node(&db, "Remote Box").await;

    let project = service::create_project(
        &db,
        "Remote Spec Project".to_string(),
        String::new(),
        String::new(),
        tmp.path().to_string_lossy().to_string(),
        Some(local_claude.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Remote Spec Session".to_string(),
        Some(local_claude.id.clone()),
    )
    .await
    .expect("create session");

    // Remote-target workflow role declares logical refs only (no coordinator omp agent exists).
    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-portable
name: Remote Portable
version: 1
mode: strict
roles:
  reviewer:
    agentKind: OMP
    agentName: Oh My Pi
    model: Auto (Homelab)
    configOptions:
      thought_level: high
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        targetNodeName: Remote Box
        prompt: "Review"
"#;
    let (run, tasks) = compile_persist_yaml(&db, &session.id, &project.id, yaml).await;
    let task = tasks[0].clone();
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(task.agent_connection_id, None);
    let run_cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    assert_eq!(run_cfg.binding_policy.as_deref(), Some("strict"));
    let role_cfg = helix_core::teamwork::find_role_config(&run_cfg.roles, "reviewer");
    let coordinator_agents = service::list_agent_connections(&db).await.unwrap();
    let spec_binding = resolve_remote_task_spec_binding(
        &task,
        role_cfg,
        None,
        Some("worker-node-default-id"),
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        spec_binding.agent_connection_id, None,
        "logical workflow refs win over node default and never carry coordinator ids"
    );
    assert_eq!(spec_binding.agent_kind.as_deref(), Some("omp"));
    assert_eq!(spec_binding.agent_name.as_deref(), Some("oh my pi"));
    assert_eq!(spec_binding.model.as_deref(), Some("Auto (Homelab)"));
    assert_eq!(
        spec_binding
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    assert!(!spec_binding.config_options.contains_key("model"));
    assert_eq!(spec_binding.binding_policy, "strict");

    // A coordinator-local workflow pin is converted to logical kind/name refs so the
    // coordinator UUID is never forwarded to the worker.
    let pin_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: remote-pinned
name: Remote Pinned
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: {}
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        targetNodeName: Remote Box
        prompt: "Review"
"#,
        local_claude.id
    );
    let (_pin_run, pin_tasks) =
        compile_persist_yaml(&db, &session.id, &project.id, &pin_yaml).await;
    let pin_task = pin_tasks[0].clone();
    let pin_task_node_config: helix_core::workflows::WorkflowNodeConfig =
        serde_json::from_str(pin_task.node_config_json.as_deref().expect("node config"))
            .expect("parse node config");
    assert_eq!(pin_task.agent_connection_id, None);
    assert_eq!(pin_task_node_config.agent_connection_id, None);
    assert_eq!(pin_task_node_config.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(pin_task_node_config.agent_name.as_deref(), Some("Local Claude"));
    assert!(
        !pin_task
            .node_config_json
            .as_deref()
            .unwrap_or("")
            .contains(local_claude.id.as_str()),
        "coordinator-local UUID must not be stored in remote node_config"
    );
    let pin_binding = resolve_remote_task_spec_binding(
        &pin_task,
        None,
        Some("mapping-pin"),
        Some("node-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        pin_binding.agent_connection_id, None,
        "coordinator-local workflow pin is converted to logical refs"
    );
    assert_eq!(pin_binding.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(pin_binding.agent_name.as_deref(), Some("Local Claude"));
    assert!(!serde_json::to_value(&pin_binding.binding_layers)
        .expect("serialize binding layers")
        .to_string()
        .contains(local_claude.id.as_str()));
    assert!(pin_binding.binding_layers.iter().any(|layer| {
        layer.source == "workflowRole:reviewer"
            && layer.agent_kind.as_deref() == Some("claude-code")
            && layer.agent_name.as_deref() == Some("local claude")
    }));

    // Classic/retargeted task with a coordinator-local runtime default: translate to
    // logical refs instead of sending the coordinator UUID to the worker.
    let (_p2, _s2, _r2, classic_task) = seed_run_task_for_binding(
        &db,
        Some(local_claude.id.clone()),
        r#"{"model":"Claude Opus 4.5","thought_level":"high"}"#,
        None,
    )
    .await;
    let classic = resolve_remote_task_spec_binding(
        &classic_task,
        None,
        None,
        Some("node-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(classic.agent_connection_id, None);
    assert_eq!(classic.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(classic.agent_name.as_deref(), Some("Local Claude"));
    assert_eq!(classic.model.as_deref(), Some("Claude Opus 4.5"));
    assert_eq!(
        classic
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    assert!(!classic.config_options.contains_key("model"));

    // No declared agent/model anywhere: node mapping remote agent beats node default.
    let (_p3, _s3, _r3, plain_task) = seed_run_task_for_binding(&db, None, "{}", None).await;
    let mapped = resolve_remote_task_spec_binding(
        &plain_task,
        None,
        Some("mapping-pin"),
        Some("node-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Fallback,
    );
    assert_eq!(mapped.agent_connection_id.as_deref(), Some("mapping-pin"));
    assert_eq!(mapped.binding_policy, "fallback");
    let defaulted = resolve_remote_task_spec_binding(
        &plain_task,
        None,
        Some("   "),
        Some("node-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        defaulted.agent_connection_id.as_deref(),
        Some("node-default-pin")
    );

    // Explicit worker-side pin passes through unchanged.
    let mut worker_pin_task = plain_task.clone();
    worker_pin_task.agent_connection_id = Some("worker-only-pin".to_string());
    let pinned = resolve_remote_task_spec_binding(
        &worker_pin_task,
        None,
        Some("mapping-pin"),
        None,
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        pinned.agent_connection_id.as_deref(),
        Some("worker-only-pin")
    );

    // Local custom agent without a portable kind: mapping/default pin when configured,
    // else a name-only logical ref (never the coordinator UUID).
    let mut custom_task = plain_task.clone();
    custom_task.agent_connection_id = Some(custom_local.id.clone());
    let custom_mapped = resolve_remote_task_spec_binding(
        &custom_task,
        None,
        Some("mapping-pin"),
        None,
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        custom_mapped.agent_connection_id.as_deref(),
        Some("mapping-pin")
    );
    let custom_named = resolve_remote_task_spec_binding(
        &custom_task,
        None,
        None,
        None,
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(custom_named.agent_connection_id, None);
    assert_eq!(custom_named.agent_kind, None);
    assert_eq!(custom_named.agent_name.as_deref(), Some("Custom Local"));
}

#[tokio::test]
async fn remote_multi_layer_fallback_walks_role_after_missing_step_kind() {
    let coord_db = init_memory_db().await.expect("init coord db");
    let tmp = TempDirGuard::new("helix-remote-multilayer");
    let node = create_remote_node(&coord_db, "Remote Box").await;
    let project = service::create_project(
        &coord_db,
        "Remote Multi Layer".to_string(),
        String::new(),
        String::new(),
        tmp.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Remote Multi Layer Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-multilayer
name: Remote Multilayer
version: 1
mode: strict
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: claude-code
    model: Claude Opus 4.5
    configOptions:
      thought_level: high
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        agentKind: missing-on-worker
        targetNodeName: Remote Box
        prompt: "Review"
"#;
    let (run, tasks) = compile_persist_yaml(&coord_db, &session.id, &project.id, yaml).await;
    let task = tasks[0].clone();
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    let run_cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    let role_cfg = helix_core::teamwork::find_role_config(&run_cfg.roles, "reviewer");
    let coordinator_agents = service::list_agent_connections(&coord_db)
        .await
        .unwrap();
    let spec = resolve_remote_task_spec_binding(
        &task,
        role_cfg,
        None,
        Some("worker-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Fallback,
    );
    assert_eq!(spec.binding_policy, "fallback");
    assert_eq!(spec.agent_connection_id, None);
    let layer_sources: Vec<&str> = spec
        .binding_layers
        .iter()
        .map(|layer| layer.source.as_str())
        .collect();
    assert_eq!(
        layer_sources,
        vec!["step", "workflowRole:reviewer"],
        "full declared layer chain must be forwarded to the worker"
    );
    assert_eq!(spec.binding_layers[0].agent_kind.as_deref(), Some("missing-on-worker"));
    assert_eq!(spec.binding_layers[1].agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(
        spec.binding_layers[2..].len(),
        0
    );

    // Worker only has a claude-code connection; fallback must skip the missing step kind
    // and resolve the workflow role layer instead of jumping to worker defaults.
    let worker_db = init_memory_db().await.expect("init worker db");
    let worker_claude = seed_agent(&worker_db, "Worker Claude", Some("claude-code")).await;
    seed_catalog(
        &worker_db,
        &worker_claude.id,
        &model_catalog_with_thought_level(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                ("claude-opus-4-5", "Claude Opus 4.5"),
            ],
        ),
    )
    .await;

    let worker_spec = RemoteTaskSpec {
        agent_connection_id: spec.agent_connection_id.clone(),
        agent_kind: spec.agent_kind.clone(),
        agent_name: spec.agent_name.clone(),
        model: spec.model.clone(),
        config_options: spec.config_options.clone(),
        binding_policy: spec.binding_policy.clone(),
        binding_layers: spec.binding_layers.clone(),
        ..base_spec(
            &tmp.path().to_string_lossy(),
            None,
            None,
            None,
            None,
            HashMap::new(),
            "fallback",
        )
    };
    let resolved = resolve_remote_task_binding_on_worker(&worker_db, &worker_spec)
        .await
        .expect("worker resolves lower role layer");
    assert_eq!(resolved.agent.id, worker_claude.id);
    assert_eq!(resolved.report.agent.source, "workflowRole:reviewer");
    assert_eq!(
        resolved.report.model.resolved_value.as_deref(),
        Some("claude-opus-4-5")
    );
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    let skipped = resolved
        .warnings
        .iter()
        .find(|warning| warning.code == "UNKNOWN_AGENT_KIND")
        .expect("skipped step layer recorded");
    assert_eq!(skipped.layer, "step");
    assert_eq!(skipped.reference, "missing-on-worker");
}

#[tokio::test]
async fn worker_keeps_top_level_mapping_pin_when_binding_layers_are_present() {
    // Worker DB: default agent A + node-mapping pin agent B with a model catalog.
    let worker_db = init_memory_db().await.expect("init worker db");
    let _worker_default = seed_agent(&worker_db, "Worker Default", Some("omp")).await;
    let worker_pinned = seed_agent(&worker_db, "Worker Pinned", Some("claude-code")).await;
    seed_catalog(
        &worker_db,
        &worker_pinned.id,
        &model_catalog(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                ("claude-opus-4-5", "Claude Opus 4.5"),
            ],
        ),
    )
    .await;

    // Coordinator workflow: remote-target step declares only a model (no agent ref), so
    // bindingLayers is non-empty while the node mapping/default pin lives top-level.
    let coord_db = init_memory_db().await.expect("init coord db");
    let tmp = TempDirGuard::new("helix-remote-mapping-layer");
    let node = create_remote_node(&coord_db, "Remote Box").await;
    let project = service::create_project(
        &coord_db,
        "Remote Mapping Project".to_string(),
        String::new(),
        String::new(),
        tmp.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Remote Mapping Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-mapping-layer
name: Remote Mapping Layer
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        targetNodeName: Remote Box
        model: Claude Opus 4.5
        prompt: "Review"
"#;
    let (run, tasks) = compile_persist_yaml(&coord_db, &session.id, &project.id, yaml).await;
    let task = tasks[0].clone();
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    let run_cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    let role_cfg = helix_core::teamwork::find_role_config(&run_cfg.roles, "reviewer");
    let coordinator_agents = service::list_agent_connections(&coord_db)
        .await
        .unwrap();
    let spec_binding = resolve_remote_task_spec_binding(
        &task,
        role_cfg,
        Some(&worker_pinned.id),
        Some("worker-node-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        spec_binding.agent_connection_id.as_deref(),
        Some(worker_pinned.id.as_str()),
        "node mapping pin must be carried top-level"
    );
    assert!(
        !spec_binding.binding_layers.is_empty(),
        "model-only step must still carry its declared layer"
    );
    let worker_spec = RemoteTaskSpec {
        agent_connection_id: spec_binding.agent_connection_id.clone(),
        agent_kind: spec_binding.agent_kind.clone(),
        agent_name: spec_binding.agent_name.clone(),
        model: spec_binding.model.clone(),
        config_options: spec_binding.config_options.clone(),
        binding_policy: spec_binding.binding_policy.clone(),
        binding_layers: spec_binding.binding_layers.clone(),
        ..base_spec(
            &tmp.path().to_string_lossy(),
            None,
            None,
            None,
            None,
            HashMap::new(),
            "strict",
        )
    };
    let resolved = resolve_remote_task_binding_on_worker(&worker_db, &worker_spec)
        .await
        .expect("worker resolves mapping pin + model layer");
    assert_eq!(
        resolved.agent.id, worker_pinned.id,
        "top-level mapping pin must win over the worker default when bindingLayers are present"
    );
    assert_eq!(resolved.report.agent.source, "remoteTaskSpec");
    assert_eq!(
        resolved.report.model.resolved_value.as_deref(),
        Some("claude-opus-4-5")
    );
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("model")
            .map(String::as_str),
        Some("claude-opus-4-5")
    );
}

#[tokio::test]
async fn worker_top_level_pin_survives_model_layer_chain_directly() {
    let worker_db = init_memory_db().await.expect("init worker db");
    let _worker_default = seed_agent(&worker_db, "Worker Default", Some("omp")).await;
    let worker_pinned = seed_agent(&worker_db, "Worker Pinned", Some("claude-code")).await;
    seed_catalog(
        &worker_db,
        &worker_pinned.id,
        &model_catalog(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                ("claude-opus-4-5", "Claude Opus 4.5"),
            ],
        ),
    )
    .await;
    let tmp = TempDirGuard::new("helix-worker-top-pin-layers");
    let mut spec = base_spec(
        &tmp.path().to_string_lossy(),
        Some(&worker_pinned.id),
        None,
        None,
        None,
        HashMap::new(),
        "strict",
    );
    spec.binding_layers = vec![DeclaredBindingLayer {
        source: "step".to_string(),
        model: Some("claude-opus-4-5".to_string()),
        ..Default::default()
    }];
    let resolved = resolve_remote_task_binding_on_worker(&worker_db, &spec)
        .await
        .expect("resolve top-level pin with model-only declared layer");
    assert_eq!(resolved.agent.id, worker_pinned.id);
    assert_eq!(resolved.report.agent.source, "remoteTaskSpec");
    assert_eq!(resolved.report.model.source.as_deref(), Some("step"));
    assert_eq!(
        resolved.report.model.resolved_value.as_deref(),
        Some("claude-opus-4-5")
    );
}

#[tokio::test]
async fn remote_loop_substep_carries_full_binding_layers_for_worker_fallback() {
    let coord_db = init_memory_db().await.expect("init coord db");
    let tmp = TempDirGuard::new("helix-remote-loop-layers");
    let node = create_remote_node(&coord_db, "GPU Box").await;
    let project = service::create_project(
        &coord_db,
        "Remote Loop Layers Project".to_string(),
        String::new(),
        String::new(),
        tmp.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Remote Loop Layers Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-loop-layers
name: Remote Loop Layers
version: 1
mode: strict
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: claude-code
    model: Claude Opus 4.5
    configOptions:
      thought_level: high
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        targetNodeName: GPU Box
        evaluator:
          role: reviewer
          agentKind: missing-on-worker
          prompt: "Evaluate"
        optimizer:
          role: implementer
          agentKind: claude-code
          prompt: "Fix"
"#;
    let (run, tasks) = compile_persist_yaml(&coord_db, &session.id, &project.id, yaml).await;
    let task = tasks[0].clone();
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    let ncfg = parse_workflow_node_config(task.node_config_json.as_deref()).expect("node config");
    let evaluator = ncfg.evaluator.expect("evaluator");
    assert_eq!(evaluator.agent_kind.as_deref(), Some("missing-on-worker"));
    let layer_sources: Vec<&str> = evaluator
        .binding_layers
        .iter()
        .map(|layer| layer.source.as_str())
        .collect();
    assert_eq!(
        layer_sources,
        vec!["loopSpec", "workflowRole:reviewer"],
        "loop spec layer chain must be persisted in node_config"
    );
    assert_eq!(
        evaluator.binding_layers[0].agent_kind.as_deref(),
        Some("missing-on-worker")
    );
    assert_eq!(
        evaluator.binding_layers[1].agent_kind.as_deref(),
        Some("claude-code")
    );

    // Build the remote substep node config the same way the loop runner does.
    let sub_ncfg = build_remote_loop_substep_node_config(
        &evaluator,
        None,
        WorkflowBindingPolicy::Fallback,
    );
    assert_eq!(
        sub_ncfg
            .binding_layers
            .iter()
            .map(|layer| layer.source.as_str())
            .collect::<Vec<_>>(),
        vec!["loopSpec", "workflowRole:reviewer"]
    );
    let mut sub_task = task.clone();
    sub_task.agent_connection_id = None;
    sub_task.node_config_json = Some(
        serde_json::to_string(&sub_ncfg).expect("serialize substep node config"),
    );
    sub_task.config_options_json = "{}".to_string();
    let run_cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    let role_cfg = helix_core::teamwork::find_role_config(&run_cfg.roles, "reviewer");
    let coordinator_agents = service::list_agent_connections(&coord_db)
        .await
        .unwrap();
    let spec = resolve_remote_task_spec_binding(
        &sub_task,
        role_cfg,
        None,
        Some("worker-default-pin"),
        &coordinator_agents,
        WorkflowBindingPolicy::Fallback,
    );
    assert_eq!(spec.binding_policy, "fallback");
    assert_eq!(
        spec.binding_layers
            .iter()
            .map(|layer| layer.source.as_str())
            .collect::<Vec<_>>(),
        vec!["loopSpec", "workflowRole:reviewer"]
    );

    let worker_db = init_memory_db().await.expect("init worker db");
    let _worker_default = seed_agent(&worker_db, "Worker Default OMP", Some("omp")).await;
    let worker_claude = seed_agent(&worker_db, "Worker Claude", Some("claude-code")).await;
    seed_catalog(
        &worker_db,
        &worker_claude.id,
        &model_catalog_with_thought_level(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                ("claude-opus-4-5", "Claude Opus 4.5"),
            ],
        ),
    )
    .await;
    let worker_spec = RemoteTaskSpec {
        agent_connection_id: spec.agent_connection_id.clone(),
        agent_kind: spec.agent_kind.clone(),
        agent_name: spec.agent_name.clone(),
        model: spec.model.clone(),
        config_options: spec.config_options.clone(),
        binding_policy: spec.binding_policy.clone(),
        binding_layers: spec.binding_layers.clone(),
        ..base_spec(
            &tmp.path().to_string_lossy(),
            None,
            None,
            None,
            None,
            HashMap::new(),
            "fallback",
        )
    };
    let resolved = resolve_remote_task_binding_on_worker(&worker_db, &worker_spec)
        .await
        .expect("worker resolves role layer under remote loop fallback");
    assert_eq!(resolved.agent.id, worker_claude.id);
    assert_eq!(resolved.report.agent.source, "workflowRole:reviewer");
    assert_eq!(
        resolved.report.model.resolved_value.as_deref(),
        Some("claude-opus-4-5")
    );
    assert_eq!(
        resolved
            .binding
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("high")
    );
    let skipped = resolved
        .warnings
        .iter()
        .find(|warning| warning.code == "UNKNOWN_AGENT_KIND")
        .expect("skipped loopSpec layer recorded");
    assert_eq!(skipped.layer, "loopSpec");
    assert_eq!(skipped.reference, "missing-on-worker");
}

// ---------------------------------------------------------------------------
// 3. Coordinator bridge: worker:binding_resolved -> task snapshot + run notes
// ---------------------------------------------------------------------------

#[tokio::test]
async fn binding_resolved_event_updates_task_snapshot_and_adds_run_notes() {
    let db = init_memory_db().await.expect("init memory db");
    let agent = seed_agent(&db, "Local Claude", Some("claude-code")).await;
    let compiled_node_config = WorkflowNodeConfig {
        workflow_name: Some("Remote Portable".to_string()),
        stage_id: "work".to_string(),
        stage_name: "Work".to_string(),
        agent_kind: Some("omp".to_string()),
        agent_name: Some("oh my pi".to_string()),
        model: Some("homelab/auto".to_string()),
        binding_policy: Some("strict".to_string()),
        ..Default::default()
    };
    let compiled_json = serde_json::to_string(&compiled_node_config).unwrap();
    let (_project, _session, run, task) = seed_run_task_for_binding(
        &db,
        Some(agent.id.clone()),
        "{}",
        Some(compiled_json.as_str()),
    )
    .await;

    let recorder = Arc::new(RecordingSink::default());
    let sink: Option<&Arc<dyn EventSink>> = Some(&(recorder.clone() as Arc<dyn EventSink>));
    let mut state = PeerStreamBridgeState::default();

    let first_event = json!({
        "event": "worker:binding_resolved",
        "payload": {
            "remoteTaskId": "rt-bridge-1",
            "taskKey": "T1",
            "bindingPolicy": "strict",
            "agent": {
                "id": "worker-omp-id",
                "name": "Oh My Pi",
                "kind": "omp",
                "isDefault": true,
                "source": "remoteTaskSpec"
            },
            "model": {
                "value": "homelab/auto",
                "displayName": "Auto (Homelab)",
                "status": "canonical",
                "source": "remoteTaskSpec"
            },
            "warnings": [
                {
                    "code": "MODEL_UNVERIFIED",
                    "layer": "remoteTaskSpec",
                    "reference": "Auto (Homelab)",
                    "reason": "catalog not cached yet"
                }
            ]
        }
    })
    .to_string();
    assert!(
        !bridge_peer_worker_event(
            &db,
            sink,
            &run.id,
            &task.id,
            &task.task_key,
            "node-1",
            "rt-bridge-1",
            "child-1",
            Some(&_project.id),
            &first_event,
            &mut state,
        )
        .await
    );

    let updated = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let node_json: Value =
        serde_json::from_str(updated.node_config_json.as_deref().unwrap_or("{}"))
            .expect("parse node config json");
    assert_eq!(
        node_json["stageId"], "work",
        "compiled node config fields must not be clobbered"
    );
    assert_eq!(node_json["agentKind"], "omp");
    assert_eq!(node_json["bindingPolicy"], "strict");
    assert_eq!(node_json["resolvedBinding"]["agent"]["id"], "worker-omp-id");
    assert_eq!(node_json["resolvedBinding"]["agent"]["name"], "Oh My Pi");
    assert_eq!(node_json["resolvedBinding"]["agent"]["kind"], "omp");
    assert_eq!(node_json["resolvedBinding"]["agent"]["isDefault"], true);
    assert_eq!(
        node_json["resolvedBinding"]["agent"]["source"],
        "remoteTaskSpec"
    );
    assert_eq!(
        node_json["resolvedBinding"]["model"]["value"],
        "homelab/auto"
    );
    assert_eq!(
        node_json["resolvedBinding"]["model"]["displayName"],
        "Auto (Homelab)"
    );
    assert_eq!(node_json["resolvedBinding"]["model"]["status"], "canonical");
    assert_eq!(
        node_json["resolvedBinding"]["warnings"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let parsed_node_cfg =
        parse_workflow_node_config(updated.node_config_json.as_deref()).expect("typed node cfg");
    assert!(parsed_node_cfg.resolved_binding.is_some());

    let notes = list_teamwork_notes(&db, &run.id).await.expect("list notes");
    assert!(
        notes.iter().any(
            |n| n.content.contains("Worker resolved binding for task 'T1'")
                && n.content.contains("Oh My Pi")
                && n.content.contains("homelab/auto")
        ),
        "notes={:?}",
        notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
    assert_eq!(
        notes
            .iter()
            .filter(|n| n.content.contains("MODEL_UNVERIFIED"))
            .count(),
        1,
        "one note per warning"
    );
    assert!(
        notes
            .iter()
            .all(|n| n.task_id.as_deref() == Some(task.id.as_str())),
        "worker binding notes should be task-scoped"
    );

    // Second event (post-apply) repeats the previous warning + adds MODEL_APPLY_FAILED:
    // snapshot is updated, only the new warning produces a note, summary is not duplicated.
    let second_event = json!({
        "event": "worker:binding_resolved",
        "payload": {
            "remoteTaskId": "rt-bridge-1",
            "taskKey": "T1",
            "bindingPolicy": "fallback",
            "agent": {
                "id": "worker-omp-id",
                "name": "Oh My Pi",
                "kind": "omp",
                "isDefault": true,
                "source": "remoteTaskSpec"
            },
            "model": {
                "value": "homelab/auto",
                "displayName": "Auto (Homelab)",
                "status": "canonical",
                "source": "remoteTaskSpec"
            },
            "warnings": [
                {
                    "code": "MODEL_UNVERIFIED",
                    "layer": "remoteTaskSpec",
                    "reference": "Auto (Homelab)",
                    "reason": "catalog not cached yet"
                },
                {
                    "code": "MODEL_APPLY_FAILED",
                    "layer": "runtimeApply",
                    "reference": "model=homelab/auto",
                    "reason": "agent rejected model"
                }
            ]
        }
    })
    .to_string();
    assert!(
        !bridge_peer_worker_event(
            &db,
            sink,
            &run.id,
            &task.id,
            &task.task_key,
            "node-1",
            "rt-bridge-1",
            "child-1",
            Some(&_project.id),
            &second_event,
            &mut state,
        )
        .await
    );

    let updated = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let node_json: Value =
        serde_json::from_str(updated.node_config_json.as_deref().unwrap_or("{}"))
            .expect("parse node config json");
    assert_eq!(node_json["resolvedBinding"]["bindingPolicy"], "fallback");
    assert_eq!(
        node_json["resolvedBinding"]["warnings"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let notes = list_teamwork_notes(&db, &run.id).await.expect("list notes");
    assert_eq!(
        notes
            .iter()
            .filter(|n| n.content.contains("Worker resolved binding for task 'T1'"))
            .count(),
        1,
        "summary note is only added once"
    );
    assert_eq!(
        notes
            .iter()
            .filter(|n| n.content.contains("MODEL_UNVERIFIED"))
            .count(),
        1,
        "previous warning must not be re-noted"
    );
    assert_eq!(
        notes
            .iter()
            .filter(|n| n.content.contains("MODEL_APPLY_FAILED"))
            .count(),
        1,
        "new warning adds exactly one note"
    );
    let events = recorder.events();
    assert!(
        events
            .iter()
            .any(|(name, payload)| name == "teamwork:worker-stream"
                && payload["kind"] == "binding_resolved"
                && payload["agent"]["id"] == "worker-omp-id"),
        "binding_resolved must be streamed to coordinator UI events"
    );
}

// ---------------------------------------------------------------------------
// 4. Remote-native team runs pass logical refs; worker resolves them
// ---------------------------------------------------------------------------

fn role_with(
    role: &str,
    agent_connection_id: Option<&str>,
    agent_kind: Option<&str>,
    agent_name: Option<&str>,
) -> TeamRoleConfig {
    TeamRoleConfig {
        role: role.to_string(),
        label: role.to_string(),
        agent_connection_id: agent_connection_id.map(str::to_string),
        agent_kind: agent_kind.map(str::to_string),
        agent_name: agent_name.map(str::to_string),
        config_options: HashMap::new(),
        instructions: String::new(),
        enabled: true,
        target_node_id: None,
    }
}

#[tokio::test]
async fn remote_native_roles_pass_logical_refs_and_worker_resolves_them() {
    let coord_db = init_memory_db().await.expect("init coordinator db");
    let worker_db = init_memory_db().await.expect("init worker db");
    let local_claude = seed_agent(&coord_db, "Claude Code", Some("claude-code")).await;
    let custom_local = seed_agent(&coord_db, "My Custom CLI", None).await;

    let mut planner = role_with("planner", Some(&local_claude.id), None, None);
    planner
        .config_options
        .insert("model".to_string(), "claude-opus-4-5".to_string());
    let mut implementer = role_with("implementer", Some(&local_claude.id), None, None);
    implementer
        .config_options
        .insert("thought_level".to_string(), "high".to_string());
    let implicit_default = role_with("reviewer", None, None, None);
    let local_custom_pin = role_with("tester", Some(&custom_local.id), None, None);
    let worker_pin = role_with("deployer", Some("worker-only-pin"), None, None);
    let logical_role = role_with(
        "logical",
        Some(&local_claude.id),
        Some("OMP"),
        Some("Oh My Pi"),
    );

    let remote_roles = build_remote_native_roles(
        &[
            planner,
            implementer,
            implicit_default,
            local_custom_pin,
            worker_pin,
            logical_role,
        ],
        &service::list_agent_connections(&coord_db).await.unwrap(),
        Some("worker-default-agent"),
    );
    assert_eq!(remote_roles.len(), 6);

    // Coordinator-local concrete id -> logical kind/name, model/config options preserved.
    assert_eq!(remote_roles[0].agent_connection_id, None);
    assert_eq!(remote_roles[0].agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(remote_roles[0].agent_name.as_deref(), Some("Claude Code"));
    assert_eq!(
        remote_roles[0]
            .config_options
            .get("model")
            .map(String::as_str),
        Some("claude-opus-4-5")
    );
    // Runtime/default local id is translated, never sent as coordinator UUID.
    assert_eq!(remote_roles[1].agent_connection_id, None);
    assert_eq!(remote_roles[1].agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(remote_roles[1].agent_name.as_deref(), Some("Claude Code"));
    // Unspecified role does not get the coordinator default injected.
    assert_eq!(remote_roles[2].agent_connection_id, None);
    assert_eq!(remote_roles[2].agent_kind, None);
    assert_eq!(remote_roles[2].agent_name, None);
    // Explicit local pin with no portable kind maps to the worker default agent.
    assert_eq!(
        remote_roles[3].agent_connection_id.as_deref(),
        Some("worker-default-agent")
    );
    // Explicit worker-side pin passes through.
    assert_eq!(
        remote_roles[4].agent_connection_id.as_deref(),
        Some("worker-only-pin")
    );
    // Declared logical refs win over a coordinator-local id and are normalized.
    assert_eq!(remote_roles[5].agent_connection_id, None);
    assert_eq!(remote_roles[5].agent_kind.as_deref(), Some("omp"));
    assert_eq!(remote_roles[5].agent_name.as_deref(), Some("Oh My Pi"));

    // Worker side: resolve the logical roles against worker-local connections + kind.
    let worker_claude = seed_agent(&worker_db, "Claude Code", Some("claude-code")).await;
    let worker_omp = seed_agent(&worker_db, "Oh My Pi", Some("omp")).await;
    let worker_session =
        service::create_session(&worker_db, None, "Worker Native Session".to_string(), None)
            .await
            .expect("create worker session");
    let mut worker_roles: Vec<TeamRoleConfig> =
        vec![remote_roles[0].clone(), remote_roles[5].clone()];
    resolve_teamwork_role_logical_bindings(&worker_db, &worker_session, &mut worker_roles)
        .await
        .expect("resolve worker role logical refs");
    assert_eq!(
        worker_roles[0].agent_connection_id.as_deref(),
        Some(worker_claude.id.as_str()),
        "worker resolves claude-code kind against its own connection"
    );
    assert_eq!(
        worker_roles[1].agent_connection_id.as_deref(),
        Some(worker_omp.id.as_str()),
        "worker resolves omp kind against its own connection"
    );

    // Unknown logical kind on worker -> structured BINDING_UNRESOLVED error.
    let mut missing_role = vec![role_with("nope", None, Some("antigravity"), None)];
    let err =
        resolve_teamwork_role_logical_bindings(&worker_db, &worker_session, &mut missing_role)
            .await
            .expect_err("unknown logical kind must fail");
    assert!(err.starts_with("BINDING_UNRESOLVED"), "err={}", err);
    assert!(err.contains("UNKNOWN_AGENT_KIND"), "err={}", err);
}

// ---------------------------------------------------------------------------
// 5. Worker run_remote_task: strict failure, events, apply failures
// ---------------------------------------------------------------------------

#[tokio::test]
async fn worker_strict_unresolved_binding_fails_task_before_session_creation() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-strict-task");
    let omp = seed_agent(&db, "Oh My Pi", Some("omp")).await;
    seed_catalog(&db, &omp.id, &worker_agent_catalog()).await;

    let acp = ephemeral_acp_manager();
    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();
    let mgr = PeerWorkerManager::new();
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("antigravity"),
        None,
        None,
        HashMap::new(),
        "strict",
    );
    let remote_task_id = spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), sink, spec)
        .await
        .expect("start task");
    let finished =
        wait_for_worker_finished(&recorder, &remote_task_id, Duration::from_secs(10)).await;
    assert_eq!(finished["status"], json!("failed"));
    let err = finished["error"].as_str().unwrap_or("");
    assert!(err.starts_with("BINDING_UNRESOLVED"), "err={}", err);
    assert!(err.contains("UNKNOWN_AGENT_KIND"), "err={}", err);
    assert!(
        recorder
            .find_for_task("worker:session_created", &remote_task_id)
            .is_none(),
        "strict binding failure must not create a worker session"
    );
    assert!(
        recorder
            .find_for_task("worker:binding_resolved", &remote_task_id)
            .is_none(),
        "strict binding failure emits no resolved binding payload"
    );
    let (projects,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM projects")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(
        projects, 0,
        "ephemeral project must not be created on binding failure"
    );
}

#[tokio::test]
async fn worker_fallback_binding_emits_warnings_and_resolves_own_agent() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-fallback-task");
    let agent_url =
        start_mock_worker_acp_agent(MockWorkerAgentState::new(worker_agent_catalog())).await;
    let omp = seed_agent_with_transport(
        &db,
        "Oh My Pi",
        Some("omp"),
        "websocket",
        json!({ "url": agent_url }),
    )
    .await;
    seed_catalog(&db, &omp.id, &worker_agent_catalog()).await;

    let acp = ephemeral_acp_manager();
    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();
    let mgr = PeerWorkerManager::new();
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("antigravity"),
        None,
        Some("gemini-pro"),
        HashMap::new(),
        "fallback",
    );
    let remote_task_id = spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), sink, spec)
        .await
        .expect("start task");
    let finished =
        wait_for_worker_finished(&recorder, &remote_task_id, Duration::from_secs(20)).await;
    assert_eq!(
        finished["status"],
        json!("completed"),
        "finished={}",
        finished
    );

    let binding_events = recorder.payloads("worker:binding_resolved");
    assert_eq!(binding_events.len(), 1, "events={:?}", binding_events);
    let payload: WorkerBindingResolvedPayload =
        serde_json::from_value(binding_events[0].clone()).expect("deserialize binding event");
    assert_eq!(payload.remote_task_id, remote_task_id);
    assert_eq!(payload.agent.id, omp.id);
    assert_eq!(payload.agent.kind.as_deref(), Some("omp"));
    assert_eq!(payload.agent.source, "globalDefault");
    assert_eq!(payload.model.status, "default");
    assert!(payload
        .warnings
        .iter()
        .any(|w| w.code == "UNKNOWN_AGENT_KIND"));
    assert!(payload.warnings.iter().any(|w| w.code == "MODEL_FALLBACK"));

    let resolved_index = recorder
        .index_for_task("worker:binding_resolved", &remote_task_id)
        .expect("binding_resolved index");
    let session_index = recorder
        .index_for_task("worker:session_created", &remote_task_id)
        .expect("session_created index");
    assert!(
        resolved_index < session_index,
        "binding_resolved must be emitted before session_created"
    );
}

#[tokio::test]
async fn worker_resolves_spec_on_own_catalog_and_emits_binding_resolved_payload() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-resolved-task");
    let state = MockWorkerAgentState::new(worker_agent_catalog());
    let agent_url = start_mock_worker_acp_agent(Arc::clone(&state)).await;
    let omp = seed_agent_with_transport(
        &db,
        "Oh My Pi Worker",
        Some("omp"),
        "websocket",
        json!({ "url": agent_url }),
    )
    .await;
    seed_catalog(&db, &omp.id, &worker_agent_catalog()).await;

    let acp = ephemeral_acp_manager();
    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();
    let mgr = PeerWorkerManager::new();
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi worker"),
        Some("Auto (Homelab)"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "strict",
    );
    let remote_task_id = spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), sink, spec)
        .await
        .expect("start task");
    let finished =
        wait_for_worker_finished(&recorder, &remote_task_id, Duration::from_secs(20)).await;
    assert_eq!(
        finished["status"],
        json!("completed"),
        "finished={}",
        finished
    );

    let binding_events = recorder.payloads("worker:binding_resolved");
    assert_eq!(binding_events.len(), 1);
    let payload: WorkerBindingResolvedPayload =
        serde_json::from_value(binding_events[0].clone()).expect("deserialize binding event");
    assert_eq!(payload.binding_policy, "strict");
    assert_eq!(payload.agent.id, omp.id);
    assert_eq!(payload.agent.name, "Oh My Pi Worker");
    assert_eq!(payload.agent.kind.as_deref(), Some("omp"));
    assert_eq!(payload.agent.source, "remoteTaskSpec");
    assert_eq!(payload.model.value.as_deref(), Some("homelab/auto"));
    assert_eq!(
        payload.model.display_name.as_deref(),
        Some("Auto (Homelab)")
    );
    assert_eq!(payload.model.status, "canonical");
    assert_eq!(payload.model.source.as_deref(), Some("remoteTaskSpec"));
    assert!(payload.warnings.is_empty());
    assert!(
        recorder
            .index_for_task("worker:binding_resolved", &remote_task_id)
            .unwrap()
            < recorder
                .index_for_task("worker:session_created", &remote_task_id)
                .unwrap()
    );

    let calls = state.calls();
    assert!(
        calls
            .iter()
            .any(|(_, k, v)| k == "model" && v == "homelab/auto"),
        "canonical model must be applied on worker, calls={:?}",
        calls
    );
    assert!(
        calls
            .iter()
            .any(|(_, k, v)| k == "thought_level" && v == "high"),
        "non-model config options must survive worker resolution, calls={:?}",
        calls
    );
    assert!(state.prompt_count.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn worker_apply_failure_fails_strict_task_and_warns_under_fallback() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-apply-failure");

    // Strict: model apply rejection fails the task with MODEL_APPLY_FAILED.
    let state = MockWorkerAgentState::new(worker_agent_catalog());
    state.reject_config("model");
    let agent_url = start_mock_worker_acp_agent(Arc::clone(&state)).await;
    let omp = seed_agent_with_transport(
        &db,
        "Oh My Pi Strict",
        Some("omp"),
        "websocket",
        json!({ "url": agent_url }),
    )
    .await;
    seed_catalog(&db, &omp.id, &worker_agent_catalog()).await;
    let acp = ephemeral_acp_manager();
    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();
    let mgr = PeerWorkerManager::new();
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi strict"),
        Some("homelab/auto"),
        HashMap::new(),
        "strict",
    );
    let remote_task_id = spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), sink, spec)
        .await
        .expect("start strict task");
    let finished =
        wait_for_worker_finished(&recorder, &remote_task_id, Duration::from_secs(20)).await;
    assert_eq!(finished["status"], json!("failed"), "finished={}", finished);
    let err = finished["error"].as_str().unwrap_or("");
    assert!(err.contains("MODEL_APPLY_FAILED"), "err={}", err);
    assert!(err.contains("model=homelab/auto"), "err={}", err);
    let strict_events: Vec<WorkerBindingResolvedPayload> = recorder
        .payloads("worker:binding_resolved")
        .into_iter()
        .map(|v| serde_json::from_value(v).expect("parse binding event"))
        .collect();
    assert_eq!(
        strict_events.len(),
        2,
        "initial binding event + updated event carrying apply warning"
    );
    assert!(strict_events[1]
        .warnings
        .iter()
        .any(|w| w.code == "MODEL_APPLY_FAILED"));

    // Fallback: apply rejection becomes a warning and the task still runs.
    let fb_state = MockWorkerAgentState::new(worker_agent_catalog());
    fb_state.reject_config("model");
    let fb_agent_url = start_mock_worker_acp_agent(Arc::clone(&fb_state)).await;
    let omp_fb = seed_agent_with_transport(
        &db,
        "Oh My Pi Fallback",
        Some("omp"),
        "websocket",
        json!({ "url": fb_agent_url }),
    )
    .await;
    seed_catalog(&db, &omp_fb.id, &worker_agent_catalog()).await;
    let fb_recorder = Arc::new(RecordingSink::default());
    let fb_sink: Arc<dyn EventSink> = fb_recorder.clone();
    let fb_spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi fallback"),
        Some("homelab/auto"),
        HashMap::new(),
        "fallback",
    );
    let fb_task_id = fb_spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), fb_sink, fb_spec)
        .await
        .expect("start fallback task");
    let fb_finished =
        wait_for_worker_finished(&fb_recorder, &fb_task_id, Duration::from_secs(20)).await;
    assert_eq!(
        fb_finished["status"],
        json!("completed"),
        "fallback apply failure must continue: {}",
        fb_finished
    );
    let fb_events: Vec<WorkerBindingResolvedPayload> = fb_recorder
        .payloads("worker:binding_resolved")
        .into_iter()
        .map(|v| serde_json::from_value(v).expect("parse binding event"))
        .collect();
    assert_eq!(fb_events.len(), 2);
    assert!(fb_events[1]
        .warnings
        .iter()
        .any(|w| w.code == "MODEL_APPLY_FAILED" && w.reference.contains("model=homelab/auto")));
    assert!(fb_state.prompt_count.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn worker_skips_unsupported_config_option_and_labels_non_model_apply_failure() {
    // Worker-side resolution: unsupported non-model option is skipped with a distinct
    // warning under fallback (never emitted verbatim, never MODEL_APPLY_FAILED).
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDirGuard::new("helix-worker-config-option");
    let omp = seed_agent(&db, "Oh My Pi No Thought", Some("omp")).await;
    seed_catalog(
        &db,
        &omp.id,
        &model_catalog(
            "model",
            "homelab/auto",
            &[
                ("homelab/auto", "Auto (Homelab)"),
                ("homelab/fast", "Fast (Homelab)"),
            ],
        ),
    )
    .await;
    let spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi no thought"),
        Some("homelab/auto"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "fallback",
    );
    let resolved = resolve_remote_task_binding_on_worker(&db, &spec)
        .await
        .expect("fallback resolution skips unsupported option");
    assert_eq!(resolved.agent.id, omp.id);
    assert!(
        !resolved.binding.config_options.contains_key("thought_level"),
        "unsupported option must not survive worker resolution: {:?}",
        resolved.binding.config_options
    );
    let skipped = resolved
        .warnings
        .iter()
        .find(|w| w.code == "CONFIG_OPTION_SKIPPED")
        .expect("CONFIG_OPTION_SKIPPED worker warning");
    assert_eq!(skipped.layer, "remoteTaskSpec");
    assert_eq!(skipped.reference, "thought_level=high");
    assert!(
        skipped.reason.contains("Oh My Pi No Thought")
            && skipped.reason.contains("thought_level")
            && skipped.reason.contains("Advertised config options: <none>"),
        "reason={}",
        skipped.reason
    );
    assert!(
        resolved
            .warnings
            .iter()
            .all(|w| w.code != "MODEL_APPLY_FAILED"),
        "warnings={:?}",
        resolved.warnings
    );
    let payload = resolved.to_event_payload(&spec, &resolved.warnings);
    assert!(payload
        .warnings
        .iter()
        .any(|w| w.code == "CONFIG_OPTION_SKIPPED"));

    // Strict worker resolution rejects the same unsupported option with actionable
    // diagnostics instead of silently applying it.
    let strict_spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi no thought"),
        Some("homelab/auto"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "strict",
    );
    let err = resolve_remote_task_binding_on_worker(&db, &strict_spec)
        .await
        .expect_err("strict worker resolution must reject unsupported option");
    assert!(err.starts_with("BINDING_UNRESOLVED"), "err={}", err);
    assert!(err.contains("CONFIG_OPTION_UNSUPPORTED"), "err={}", err);
    assert!(err.contains("thought_level"), "err={}", err);
    assert!(err.contains("Oh My Pi No Thought"), "err={}", err);
    assert!(!err.contains("MODEL_APPLY_FAILED"), "err={}", err);

    // Runtime apply: a non-model option rejected by the worker agent gets
    // CONFIG_OPTION_APPLY_FAILED (not MODEL_APPLY_FAILED) and continues under fallback.
    let fb_state = MockWorkerAgentState::new(worker_agent_catalog());
    fb_state.reject_config("thought_level");
    let fb_agent_url = start_mock_worker_acp_agent(Arc::clone(&fb_state)).await;
    let omp_fb = seed_agent_with_transport(
        &db,
        "Oh My Pi Config Fallback",
        Some("omp"),
        "websocket",
        json!({ "url": fb_agent_url }),
    )
    .await;
    seed_catalog(&db, &omp_fb.id, &worker_agent_catalog()).await;
    let acp = ephemeral_acp_manager();
    let fb_recorder = Arc::new(RecordingSink::default());
    let fb_sink: Arc<dyn EventSink> = fb_recorder.clone();
    let mgr = PeerWorkerManager::new();
    let fb_spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi config fallback"),
        Some("homelab/auto"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "fallback",
    );
    let fb_task_id = fb_spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), fb_sink, fb_spec)
        .await
        .expect("start fallback config task");
    let fb_finished =
        wait_for_worker_finished(&fb_recorder, &fb_task_id, Duration::from_secs(20)).await;
    assert_eq!(
        fb_finished["status"],
        json!("completed"),
        "fallback config apply warning must continue: {}",
        fb_finished
    );
    let fb_events: Vec<WorkerBindingResolvedPayload> = fb_recorder
        .payloads("worker:binding_resolved")
        .into_iter()
        .map(|v| serde_json::from_value(v).expect("parse binding event"))
        .collect();
    assert_eq!(fb_events.len(), 2);
    let fb_warning = fb_events[1]
        .warnings
        .iter()
        .find(|w| w.code == "CONFIG_OPTION_APPLY_FAILED")
        .expect("CONFIG_OPTION_APPLY_FAILED worker warning");
    assert!(fb_warning.reference.contains("thought_level=high"));
    assert!(
        fb_warning.reason.contains("task continued with the agent default"),
        "reason={}",
        fb_warning.reason
    );
    assert!(
        fb_events[1]
            .warnings
            .iter()
            .all(|w| w.code != "MODEL_APPLY_FAILED"),
        "warnings={:?}",
        fb_events[1].warnings
    );
    assert!(fb_state.prompt_count.load(Ordering::SeqCst) >= 1);

    // Strict runtime apply fails the task with CONFIG_OPTION_APPLY_FAILED.
    let strict_state = MockWorkerAgentState::new(worker_agent_catalog());
    strict_state.reject_config("thought_level");
    let strict_agent_url = start_mock_worker_acp_agent(Arc::clone(&strict_state)).await;
    let omp_strict = seed_agent_with_transport(
        &db,
        "Oh My Pi Config Strict",
        Some("omp"),
        "websocket",
        json!({ "url": strict_agent_url }),
    )
    .await;
    seed_catalog(&db, &omp_strict.id, &worker_agent_catalog()).await;
    let strict_recorder = Arc::new(RecordingSink::default());
    let strict_sink: Arc<dyn EventSink> = strict_recorder.clone();
    let strict_spec = base_spec(
        &tmp.path().to_string_lossy(),
        None,
        Some("omp"),
        Some("oh my pi config strict"),
        Some("homelab/auto"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "strict",
    );
    let strict_task_id = strict_spec.remote_task_id.clone();
    mgr.start_task(db.clone(), acp.clone(), strict_sink, strict_spec)
        .await
        .expect("start strict config task");
    let strict_finished =
        wait_for_worker_finished(&strict_recorder, &strict_task_id, Duration::from_secs(20)).await;
    assert_eq!(strict_finished["status"], json!("failed"));
    let err = strict_finished["error"].as_str().unwrap_or("");
    assert!(
        err.contains("CONFIG_OPTION_APPLY_FAILED") && err.contains("thought_level=high"),
        "err={}",
        err
    );
    assert!(!err.contains("MODEL_APPLY_FAILED"), "err={}", err);
    let strict_events: Vec<WorkerBindingResolvedPayload> = strict_recorder
        .payloads("worker:binding_resolved")
        .into_iter()
        .map(|v| serde_json::from_value(v).expect("parse binding event"))
        .collect();
    assert_eq!(strict_events.len(), 2);
    assert!(strict_events[1]
        .warnings
        .iter()
        .any(|w| w.code == "CONFIG_OPTION_APPLY_FAILED" && w.reference.contains("thought_level=high")));
    assert!(strict_events[1]
        .warnings
        .iter()
        .all(|w| w.code != "MODEL_APPLY_FAILED"));
}

// ---------------------------------------------------------------------------
// 6. Shared resolver parse helper sanity
// ---------------------------------------------------------------------------

#[test]
fn remote_task_spec_serde_defaults_and_logical_fields_roundtrip() {
    let raw = json!({
        "title": "Legacy task",
        "prompt": "Check",
        "workingDir": "/tmp/repo"
    });
    let parsed: RemoteTaskSpec = serde_json::from_value(raw).expect("parse legacy spec");
    assert_eq!(parsed.binding_policy, "strict");
    assert_eq!(parsed.agent_kind, None);
    assert_eq!(parsed.agent_name, None);
    assert_eq!(parsed.model, None);
    assert_eq!(parsed.agent_connection_id, None);

    let spec = base_spec(
        "/tmp/repo",
        Some("worker-pin"),
        Some("omp"),
        Some("Oh My Pi"),
        Some("homelab/auto"),
        HashMap::from([("thought_level".to_string(), "high".to_string())]),
        "fallback",
    );
    let value = serde_json::to_value(&spec).expect("serialize spec");
    assert_eq!(value["agentConnectionId"], "worker-pin");
    assert_eq!(value["agentKind"], "omp");
    assert_eq!(value["agentName"], "Oh My Pi");
    assert_eq!(value["model"], "homelab/auto");
    assert_eq!(value["bindingPolicy"], "fallback");
    assert_eq!(value["configOptions"]["thought_level"], "high");
    let back: RemoteTaskSpec = serde_json::from_value(value).expect("roundtrip spec");
    assert_eq!(back.agent_kind.as_deref(), Some("omp"));
    assert_eq!(back.agent_name.as_deref(), Some("Oh My Pi"));
    assert_eq!(back.model.as_deref(), Some("homelab/auto"));
    assert_eq!(back.binding_policy, "fallback");
}
