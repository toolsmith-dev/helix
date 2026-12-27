use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service;
use helix_core::teamwork::engine::{
    RemoteHelixWorkerExecutor, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_task, update_teamwork_task, upsert_teamwork_tasks, TeamworkRunConfig,
    UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use helix_core::worker_nodes::{
    set_coordinator_advertise_url, UpsertProjectNodeMappingInput, UpsertWorkerNodeInput,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::oneshot;

struct TempDirGuard(PathBuf);

fn unique_id(prefix: &str) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let s = RandomState::new();
    let mut h = s.build_hasher();
    h.write_u64(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64,
    );
    format!("{}-{:x}", prefix, h.finish())
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let unique = std::env::temp_dir().join(unique_id(prefix));
        fs::create_dir_all(&unique).unwrap();
        Self(unique)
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

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .expect("git command failed");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_test_repo(dir: &Path) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Helix Test"]);
    run_git(dir, &["config", "user.email", "test@helix.local"]);
    fs::write(dir.join("README.md"), "# Helix Test Repo\n").unwrap();
    run_git(dir, &["add", "README.md"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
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

#[derive(Clone)]
struct MockAgentState {
    expected_file: String,
    expected_content: String,
}

async fn start_mock_ws_acp_agent(state: MockAgentState) -> (String, oneshot::Sender<()>) {
    let app = Router::new()
        .route("/acp", get(mock_acp_ws_handler))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });
    (format!("ws://{}/acp", addr), tx)
}

async fn mock_acp_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<MockAgentState>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_acp_ws(socket, state))
}

async fn handle_mock_acp_ws(mut socket: WebSocket, state: MockAgentState) {
    let mut mcp_url: Option<String> = None;
    let mut mcp_auth_header: Option<String> = None;
    let mut cwd: Option<String> = None;

    while let Some(Ok(msg)) = socket.recv().await {
        let AxumWsMessage::Text(text) = msg else {
            continue;
        };
        let Ok(req) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let id = req.get("id").cloned();

        match method {
            "initialize" => {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": 1,
                        "agentCapabilities": {
                            "mcpCapabilities": { "http": true }
                        }
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/new" => {
                let params = req.get("params").cloned().unwrap_or(Value::Null);
                if let Some(c) = params.get("cwd").and_then(|v| v.as_str()) {
                    cwd = Some(c.to_string());
                }
                if let Some(servers) = params.get("mcpServers").and_then(|v| v.as_array()) {
                    for srv in servers {
                        if srv.get("name").and_then(|v| v.as_str()) == Some("helix-teamwork") {
                            mcp_url = srv
                                .get("url")
                                .and_then(|v| v.as_str())
                                .map(String::from);
                            if let Some(headers) = srv.get("headers").and_then(|v| v.as_array()) {
                                for h in headers {
                                    if h.get("name")
                                        .and_then(|v| v.as_str())
                                        .map(|n| n.eq_ignore_ascii_case("authorization"))
                                        .unwrap_or(false)
                                    {
                                        mcp_auth_header = h
                                            .get("value")
                                            .and_then(|v| v.as_str())
                                            .map(String::from);
                                    }
                                }
                            }
                        }
                    }
                }
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "sessionId": "mock-acp-session-1" }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/prompt" => {
                let file_ok = cwd
                    .as_deref()
                    .map(|c| {
                        fs::read_to_string(Path::new(c).join(&state.expected_file))
                            .map(|content| content.replace("\r\n", "\n") == state.expected_content)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false);

                let notifications = vec![
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "mock-acp-session-1",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "Verified dirty snapshot on peer!" }
                            }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "mock-acp-session-1",
                            "update": {
                                "sessionUpdate": "usage_update",
                                "usage": { "inputTokens": 50, "outputTokens": 25, "totalTokens": 75 }
                            }
                        }
                    }),
                ];
                for n in notifications {
                    let _ = socket.send(AxumWsMessage::Text(n.to_string().into())).await;
                }

                // Call Coordinator Teamwork MCP endpoint to report completion
                if let (Some(url), Some(auth)) = (&mcp_url, &mcp_auth_header) {
                    let client = reqwest::Client::new();
                    let outcome = if file_ok { "completed" } else { "failed" };
                    let summary = if file_ok {
                        "Dirty snapshot verified on remote peer"
                    } else {
                        "Expected synced file not found"
                    };
                    let _ = client
                        .post(url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/call",
                            "params": {
                                "name": "teamwork_report_task_result",
                                "arguments": {
                                    "outcome": outcome,
                                    "summary": summary
                                }
                            }
                        }))
                        .send()
                        .await;
                }

                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "stopReason": "end_turn" }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            _ => {}
        }
    }
}

async fn start_helix_server(state: Arc<ServerState>) -> (String, oneshot::Sender<()>) {
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = start_server_on(listener, router, rx).await;
    });
    (format!("http://{}", addr), tx)
}

#[tokio::test]
async fn remote_helix_worker_executor_dispatches_snapshots_streams_and_completes_e2e() {
    let coord_repo = TempDirGuard::new("helix-p3-coord");
    let peer_repo = TempDirGuard::new("helix-p3-peer");
    init_test_repo(coord_repo.path());
    init_test_repo(peer_repo.path());

    // Create an uncommitted dirty file on coordinator to verify snapshot_working_tree
    fs::write(
        coord_repo.path().join("dirty_feature.txt"),
        "phase-3-dirty-edit\n",
    )
    .unwrap();

    // 1. Start Coordinator server
    let coord_db = init_memory_db().await.unwrap();
    let coord_state = ServerState::new(coord_db.clone());
    let (coord_url, coord_shutdown) = start_helix_server(coord_state.clone()).await;

    // 2. Start Peer server + mock ACP agent
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;

    let (mock_agent_ws_url, agent_shutdown) = start_mock_ws_acp_agent(MockAgentState {
        expected_file: "dirty_feature.txt".to_string(),
        expected_content: "phase-3-dirty-edit\n".to_string(),
    })
    .await;

    let peer_agent = service::create_agent_connection(
        &peer_db,
        "Mock Peer ACP".to_string(),
        "websocket".to_string(),
        json!({ "url": mock_agent_ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    // Pair coordinator with peer
    let pairing = peer_state.auth.generate_pairing_code().await;
    let paired = peer_state
        .auth
        .pair_device(&peer_db, &pairing.code, "coord-dev-p3", "Coordinator")
        .await
        .unwrap();

    // Configure coordinator advertise URL, worker node, and project mapping (git_bundle)
    set_coordinator_advertise_url(&coord_db, Some(coord_url.clone()))
        .await
        .unwrap();

    let project = service::create_project(
        &coord_db,
        "Phase 3 E2E".to_string(),
        String::new(),
        String::new(),
        coord_repo.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let node = service::create_worker_node(
        &coord_db,
        &coord_state.acp_manager,
        UpsertWorkerNodeInput {
            name: "Peer Linux".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url.clone(),
            auth_token: Some(paired.token),
            device_id: Some(paired.device_id),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: Some(peer_agent.id.clone()),
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Probe node so node.os is populated
    let probe = service::probe_worker_node(&coord_db, &coord_state.acp_manager, node.id.clone())
        .await
        .unwrap();
    assert!(probe.online);

    service::upsert_project_node_mapping(
        &coord_db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: peer_repo.path().to_string_lossy().to_string(),
            sync_strategy: "git_bundle".to_string(),
            remote_agent_connection_id: Some(peer_agent.id.clone()),
        },
    )
    .await
    .unwrap();

    // Create coordinator session, run, and remote task
    let session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Teamwork Coordinator".to_string(),
        None,
    )
    .await
    .unwrap();

    let run_id = unique_id("run-p3");
    let cfg = TeamworkRunConfig::default();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind("Verify dirty edit on remote peer")
    .bind(serde_json::to_string(&cfg).unwrap())
    .bind(&now)
    .bind(&now)
    .execute(&coord_db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        &coord_db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Remote Verify".to_string(),
            description: "Check dirty_feature.txt on peer".to_string(),
            acceptance_criteria: "dirty_feature.txt matches".to_string(),
            assigned_role: "tester".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: true,
        }],
    )
    .await
    .unwrap();

    let task = update_teamwork_task(
        &coord_db,
        None,
        tasks[0].id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(Some(node.id.clone())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(&coord_db)
        .await
        .unwrap();
    let task = get_teamwork_task(&coord_db, &task.id).await.unwrap();
    let run = helix_core::teamwork::get_teamwork_run(&coord_db, &run_id)
        .await
        .unwrap();

    let recorder = Arc::new(RecordingSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // Execute via RemoteHelixWorkerExecutor!
    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());
    let outcome = exec
        .execute(WorkerExecContext {
            sink: Some(sink),
            db: coord_db.clone(),
            acp_manager: coord_state.acp_manager.clone(),
            run,
            cfg,
            task: task.clone(),
        })
        .await;

    assert_eq!(outcome.status, "completed", "outcome={:?}", outcome);

    // Verify DB fields persisted: remote_task_id, resolved_os, worker_session_id, result_summary
    let final_task = get_teamwork_task(&coord_db, &task.id).await.unwrap();
    assert_eq!(final_task.status, "completed");
    assert!(final_task.remote_task_id.is_some());
    assert_eq!(
        final_task.resolved_os.as_deref(),
        Some(std::env::consts::OS)
    );
    assert!(final_task.worker_session_id.is_some());
    assert!(final_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("Dirty snapshot verified"));

    // Verify bridged events were emitted into coordinator EventSink
    let events = recorder.events();
    assert!(
        events.iter().any(|(e, _)| e == "teamwork:worker-stream"),
        "expected teamwork:worker-stream event"
    );
    assert!(
        events.iter().any(|(e, _)| e == "teamwork:stats-updated"),
        "expected teamwork:stats-updated event"
    );

    // Verify assistant message was persisted to mirror child session
    let mirror_msgs = service::list_messages_for_session(
        &coord_db,
        final_task.worker_session_id.unwrap(),
    )
    .await
    .unwrap();
    assert!(mirror_msgs
        .iter()
        .any(|m| m.content.contains("Verified dirty snapshot on peer!")));

    let _ = agent_shutdown.send(());
    let _ = peer_shutdown.send(());
    let _ = coord_shutdown.send(());
}
