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
use helix_core::auth::{SCOPE_WORKER_EXEC, SCOPE_WORKER_READ};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service;
use helix_core::teamwork::engine::{
    RemoteHelixWorkerExecutor, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_task, list_teamwork_notes, update_teamwork_task, upsert_teamwork_tasks,
    TeamworkRunConfig, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use helix_core::worker::{create_git_bundle_bytes, WsMcpBridge};
use helix_core::worker_nodes::{
    get_coordinator_advertise_url, UpsertProjectNodeMappingInput, UpsertWorkerNodeInput,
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
    expected_file: Option<(String, String)>,
    observed_mcp_url: Arc<Mutex<Option<String>>>,
    observed_board_goal: Arc<Mutex<Option<String>>>,
    observed_tools_count: Arc<Mutex<usize>>,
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
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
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
                            *state.observed_mcp_url.lock().unwrap() = mcp_url.clone();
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
                    "result": { "sessionId": "mock-acp-session-ws-mcp" }
                });
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
            }
            "session/prompt" => {
                let file_ok = match &state.expected_file {
                    Some((filename, expected_content)) => cwd
                        .as_deref()
                        .map(|c| {
                            fs::read_to_string(Path::new(c).join(filename))
                                .map(|content| content.replace("\r\n", "\n") == *expected_content)
                                .unwrap_or(false)
                        })
                        .unwrap_or(false),
                    None => true,
                };

                let chunk = json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "mock-acp-session-ws-mcp",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "Executed via push-bundle + WS-proxied MCP" }
                        }
                    }
                });
                let _ = socket
                    .send(AxumWsMessage::Text(chunk.to_string().into()))
                    .await;

                if let (Some(url), Some(auth)) = (&mcp_url, &mcp_auth_header) {
                    let client = reqwest::Client::new();

                    // 1. tools/list over WS-proxied MCP
                    if let Ok(resp) = client
                        .post(url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/list",
                            "params": {}
                        }))
                        .send()
                        .await
                    {
                        if let Ok(v) = resp.json::<Value>().await {
                            let count = v["result"]["tools"]
                                .as_array()
                                .map(|a| a.len())
                                .unwrap_or(0);
                            *state.observed_tools_count.lock().unwrap() = count;
                        }
                    }

                    // 2. teamwork_get_board over WS-proxied MCP
                    if let Ok(resp) = client
                        .post(url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "tools/call",
                            "params": {
                                "name": "teamwork_get_board",
                                "arguments": {}
                            }
                        }))
                        .send()
                        .await
                    {
                        if let Ok(v) = resp.json::<Value>().await {
                            if let Some(txt) = v["result"]["content"][0]["text"].as_str() {
                                if let Ok(board) = serde_json::from_str::<Value>(txt) {
                                    *state.observed_board_goal.lock().unwrap() =
                                        board["goal"].as_str().map(String::from);
                                }
                            }
                        }
                    }

                    // 3. teamwork_post_note over WS-proxied MCP
                    let _ = client
                        .post(url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 3,
                            "method": "tools/call",
                            "params": {
                                "name": "teamwork_post_note",
                                "arguments": {
                                    "kind": "finding",
                                    "content": format!("WS-proxied note (file_ok={})", file_ok)
                                }
                            }
                        }))
                        .send()
                        .await;

                    // 4. teamwork_report_task_result over WS-proxied MCP
                    let _ = client
                        .post(url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 4,
                            "method": "tools/call",
                            "params": {
                                "name": "teamwork_report_task_result",
                                "arguments": {
                                    "outcome": if file_ok { "completed" } else { "failed" },
                                    "summary": format!("Completed via push-bundle + WS MCP (file_ok={})", file_ok)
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
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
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
async fn remote_worker_push_bundle_and_ws_mcp_e2e_without_coordinator_url() {
    let coord_repo = TempDirGuard::new("helix-t3-coord");
    let peer_repo = TempDirGuard::new("helix-t3-peer");
    init_test_repo(coord_repo.path());
    init_test_repo(peer_repo.path());

    // Create an uncommitted dirty file on coordinator (must be snapshotted and pushed via bundle)
    fs::write(
        coord_repo.path().join("nat_friendly_feature.txt"),
        "pushed-via-bundle-no-inbound-url\n",
    )
    .unwrap();

    // Coordinator has NO HTTP server running and NO coordinator_advertise_url configured!
    let coord_db = init_memory_db().await.unwrap();
    let coord_acp = Arc::new(service::AcpSessionManager::default());
    assert_eq!(get_coordinator_advertise_url(&coord_db).await, None);

    // Start ONLY the Peer helix-server + mock ACP agent
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;

    let observed_mcp_url = Arc::new(Mutex::new(None));
    let observed_board_goal = Arc::new(Mutex::new(None));
    let observed_tools_count = Arc::new(Mutex::new(0));
    let (mock_agent_ws_url, agent_shutdown) = start_mock_ws_acp_agent(MockAgentState {
        expected_file: Some((
            "nat_friendly_feature.txt".to_string(),
            "pushed-via-bundle-no-inbound-url\n".to_string(),
        )),
        observed_mcp_url: observed_mcp_url.clone(),
        observed_board_goal: observed_board_goal.clone(),
        observed_tools_count: observed_tools_count.clone(),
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

    // Pair coordinator with peer using least-privilege worker scopes
    let pairing = peer_state.auth.generate_pairing_code().await;
    let scopes = vec![
        SCOPE_WORKER_EXEC.to_string(),
        SCOPE_WORKER_READ.to_string(),
    ];
    let paired = peer_state
        .auth
        .pair_device_with_scopes(
            &peer_db,
            &pairing.code,
            "coord-nat-dev",
            "NAT Coordinator",
            Some(&scopes),
        )
        .await
        .unwrap();

    let project = service::create_project(
        &coord_db,
        "NAT Push Bundle Project".to_string(),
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
        &coord_acp,
        UpsertWorkerNodeInput {
            name: "Remote Peer Behind NAT".to_string(),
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

    let parent_session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Teamwork Parent NAT".to_string(),
        None,
    )
    .await
    .unwrap();

    let run_id = "run-nat-push-1".to_string();
    let goal = "Verify push-bundle + WS-proxied MCP with no inbound coordinator URL";
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', '{}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&parent_session.id)
    .bind(goal)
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
            title: "Push bundle and call WS MCP".to_string(),
            description: "Verify dirty file and report result via WS MCP".to_string(),
            acceptance_criteria: "File matches and board is readable".to_string(),
            assigned_role: "implementer".to_string(),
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

    let sink = Arc::new(RecordingSink::default());
    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());
    let outcome = exec
        .execute(WorkerExecContext {
            sink: Some(sink.clone()),
            db: coord_db.clone(),
            acp_manager: coord_acp.clone(),
            run,
            cfg: TeamworkRunConfig::default(),
            task: task.clone(),
        })
        .await;

    assert_eq!(outcome.status, "completed", "outcome error: {:?}", outcome.error);
    assert!(outcome.error.is_none());

    // Verify peer ACP agent received local loopback WS MCP bridge URL
    let mcp_url = observed_mcp_url.lock().unwrap().clone().unwrap_or_default();
    assert!(
        mcp_url.starts_with("http://127.0.0.1:") && mcp_url.contains("/mcp/remote-task/"),
        "expected local loopback WS MCP bridge URL, got: {}",
        mcp_url
    );
    assert!(
        *observed_tools_count.lock().unwrap() >= 4,
        "expected worker tools from tools/list over WS MCP"
    );
    assert_eq!(
        observed_board_goal.lock().unwrap().as_deref(),
        Some(goal),
        "expected teamwork_get_board over WS MCP to return coordinator run goal"
    );

    // Verify coordinator DB state updated via WS-proxied MCP
    let final_task = get_teamwork_task(&coord_db, &task.id).await.unwrap();
    assert_eq!(final_task.status, "completed");
    assert!(final_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("file_ok=true"));

    let notes = list_teamwork_notes(&coord_db, &run_id).await.unwrap();
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains("WS-proxied note (file_ok=true)")),
        "expected finding note posted via WS-proxied MCP, got: {:?}",
        notes
    );

    // Verify pushed bundle was cleaned up on peer after task exit
    let remote_task_id = final_task.remote_task_id.expect("remote_task_id persisted");
    assert!(
        !peer_state
            .peer_workers
            .has_pushed_bundle(&remote_task_id)
            .await,
        "pushed bundle must be cleaned up on task exit"
    );

    // Verify coordinator snapshot ref was cleaned up
    let refs = run_git(coord_repo.path(), &["for-each-ref", "refs/helix-snapshots"]);
    assert!(
        refs.trim().is_empty(),
        "expected coordinator snapshot refs to be cleaned up, found: {}",
        refs
    );

    // Verify stream events reached coordinator sink
    let events = sink.events();
    assert!(events.iter().any(|(e, _)| e == "teamwork:worker-stream"));

    let _ = agent_shutdown.send(());
    let _ = peer_shutdown.send(());
}

#[tokio::test]
async fn worker_bundle_upload_endpoint_enforces_scope_and_validates_payload() {
    let repo = TempDirGuard::new("helix-t3-bundle-scope");
    init_test_repo(repo.path());
    let (_sha, bundle_bytes) =
        create_git_bundle_bytes(&repo.path().to_string_lossy(), "HEAD").unwrap();

    let db = init_memory_db().await.unwrap();
    let state = ServerState::new(db.clone());
    let (base_url, shutdown) = start_helix_server(state.clone()).await;

    let read_code = state.auth.generate_pairing_code().await;
    let read_scopes = vec![SCOPE_WORKER_READ.to_string()];
    let read_dev = state
        .auth
        .pair_device_with_scopes(&db, &read_code.code, "dev-read", "Read", Some(&read_scopes))
        .await
        .unwrap();

    let exec_code = state.auth.generate_pairing_code().await;
    let exec_scopes = vec![SCOPE_WORKER_EXEC.to_string()];
    let exec_dev = state
        .auth
        .pair_device_with_scopes(&db, &exec_code.code, "dev-exec", "Exec", Some(&exec_scopes))
        .await
        .unwrap();

    let client = reqwest::Client::new();
    let url = format!("{}/api/worker/tasks/remote-task-42/bundle", base_url);

    // Unauthenticated -> 401
    let resp = client.post(&url).body(bundle_bytes.clone()).send().await.unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // worker:read -> 403 Forbidden
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", read_dev.token))
        .header("X-Helix-Device-Id", &read_dev.device_id)
        .body(bundle_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);

    // worker:exec with empty body -> 400 Bad Request
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", exec_dev.token))
        .header("X-Helix-Device-Id", &exec_dev.device_id)
        .body(Vec::<u8>::new())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST);

    // worker:exec with valid bundle -> 200 OK
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", exec_dev.token))
        .header("X-Helix-Device-Id", &exec_dev.device_id)
        .body(bundle_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["remoteTaskId"], "remote-task-42");
    assert_eq!(body["sizeBytes"], bundle_bytes.len());
    assert!(!body["bundleId"].as_str().unwrap_or("").is_empty());

    assert!(state.peer_workers.has_pushed_bundle("remote-task-42").await);
    state.peer_workers.remove_pushed_bundle("remote-task-42").await;
    assert!(!state.peer_workers.has_pushed_bundle("remote-task-42").await);

    let _ = shutdown.send(());
}

#[tokio::test]
async fn remote_worker_ws_mcp_works_with_sync_none_and_no_coordinator_url() {
    let peer_dir = TempDirGuard::new("helix-t3-sync-none");

    let coord_db = init_memory_db().await.unwrap();
    let coord_acp = Arc::new(service::AcpSessionManager::default());
    assert_eq!(get_coordinator_advertise_url(&coord_db).await, None);

    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;

    let observed_mcp_url = Arc::new(Mutex::new(None));
    let observed_board_goal = Arc::new(Mutex::new(None));
    let observed_tools_count = Arc::new(Mutex::new(0));
    let (mock_agent_ws_url, agent_shutdown) = start_mock_ws_acp_agent(MockAgentState {
        expected_file: None,
        observed_mcp_url: observed_mcp_url.clone(),
        observed_board_goal: observed_board_goal.clone(),
        observed_tools_count: observed_tools_count.clone(),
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

    let pairing = peer_state.auth.generate_pairing_code().await;
    let paired = peer_state
        .auth
        .pair_device(&peer_db, &pairing.code, "coord-sync-none", "Coordinator")
        .await
        .unwrap();

    let project = service::create_project(
        &coord_db,
        "Sync None Project".to_string(),
        String::new(),
        String::new(),
        peer_dir.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let node = service::create_worker_node(
        &coord_db,
        &coord_acp,
        UpsertWorkerNodeInput {
            name: "Sync None Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url.clone(),
            auth_token: Some(paired.token),
            device_id: Some(paired.device_id),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: Some(peer_agent.id.clone()),
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    service::upsert_project_node_mapping(
        &coord_db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: peer_dir.path().to_string_lossy().to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: Some(peer_agent.id.clone()),
        },
    )
    .await
    .unwrap();

    let parent_session = service::create_session(
        &coord_db,
        Some(project.id.clone()),
        "Sync None Parent".to_string(),
        None,
    )
    .await
    .unwrap();

    let run_id = "run-sync-none-ws-mcp".to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Sync none WS MCP goal', 'running', '{}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&parent_session.id)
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
            title: "Run with sync none".to_string(),
            description: "Call WS MCP without git sync".to_string(),
            acceptance_criteria: "Completed".to_string(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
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

    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());
    let outcome = exec
        .execute(WorkerExecContext {
            sink: None,
            db: coord_db.clone(),
            acp_manager: coord_acp.clone(),
            run,
            cfg: TeamworkRunConfig::default(),
            task: task.clone(),
        })
        .await;

    assert_eq!(outcome.status, "completed", "error: {:?}", outcome.error);
    assert_eq!(
        observed_board_goal.lock().unwrap().as_deref(),
        Some("Sync none WS MCP goal")
    );

    let _ = agent_shutdown.send(());
    let _ = peer_shutdown.send(());
}

#[tokio::test]
async fn ws_mcp_bridge_rejects_invalid_bearer_and_routes_valid_request() {
    let bridge = WsMcpBridge::start().await.unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();

    struct ChannelSink(tokio::sync::mpsc::UnboundedSender<(String, Value)>);
    impl EventSink for ChannelSink {
        fn emit(&self, event: &str, payload: Value) {
            let _ = self.0.send((event.to_string(), payload));
        }
    }

    bridge
        .register_task(
            "rt-auth-1".to_string(),
            Arc::new(ChannelSink(tx)),
            "expected-secret-tok".to_string(),
        )
        .await;

    let url = bridge.url_for_task("rt-auth-1");
    let client = reqwest::Client::new();

    // Wrong token -> 401
    let bad = client
        .post(&url)
        .header("Authorization", "Bearer wrong-tok")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Valid token -> emits worker:mcp_request and resolves via complete_response
    let bridge_responder = Arc::clone(&bridge);
    tokio::spawn(async move {
        let (event, payload) = rx.recv().await.expect("expected worker:mcp_request");
        assert_eq!(event, "worker:mcp_request");
        assert_eq!(payload["remoteTaskId"], "rt-auth-1");
        let req_id = payload["requestId"].as_str().unwrap().to_string();
        let delivered = bridge_responder
            .complete_response(
                &req_id,
                Some("rt-auth-1"),
                Ok(json!({ "jsonrpc": "2.0", "id": 99, "result": { "ok": true } }).to_string()),
            )
            .await;
        assert!(delivered);
    });

    let ok_resp = client
        .post(&url)
        .header("Authorization", "Bearer expected-secret-tok")
        .json(&json!({ "jsonrpc": "2.0", "id": 99, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
    let body: Value = ok_resp.json().await.unwrap();
    assert_eq!(body["id"], 99);
    assert_eq!(body["result"]["ok"], true);

    bridge.unregister_task("rt-auth-1").await;
    // After unregister -> 404
    let gone = client
        .post(&url)
        .header("Authorization", "Bearer expected-secret-tok")
        .json(&json!({ "jsonrpc": "2.0", "id": 100, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), reqwest::StatusCode::NOT_FOUND);
}
