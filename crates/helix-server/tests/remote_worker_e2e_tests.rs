use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use chrono::Utc;
use futures::StreamExt;
use helix_core::db::init_memory_db;
use helix_core::service;
use helix_core::teamwork::{
    get_teamwork_task, list_teamwork_notes, upsert_teamwork_tasks, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
};
use helix_core::worker::{
    delete_local_ref, delete_remote_branch, push_ephemeral_branch, snapshot_working_tree,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message as ClientWsMessage;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{}-{}",
            prefix,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let unique = dir.with_file_name(format!(
            "{}-{}",
            prefix,
            format!("{:x}", rand_u64())
        ));
        fs::create_dir_all(&unique).unwrap();
        Self(unique)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

fn rand_u64() -> u64 {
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
    h.finish()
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

#[derive(Clone)]
struct MockAgentState {
    expected_file: String,
    expected_content: String,
    block_for_cancel: bool,
    observed_cwd: Arc<Mutex<Option<String>>>,
    observed_mcp_url: Arc<Mutex<Option<String>>>,
    observed_cancel: Arc<Mutex<bool>>,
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
                    *state.observed_cwd.lock().unwrap() = Some(c.to_string());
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
                    "result": {
                        "sessionId": "mock-acp-session-1"
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/prompt" => {
                if state.block_for_cancel {
                    // Emit a chunk so the coordinator knows prompt execution is active,
                    // then wait until session/cancel arrives or socket closes.
                    let chunk = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "mock-acp-session-1",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "Working on long task..." }
                            }
                        }
                    });
                    let _ = socket.send(AxumWsMessage::Text(chunk.to_string().into())).await;

                    while let Some(Ok(next_msg)) = socket.recv().await {
                        if let AxumWsMessage::Text(t) = next_msg {
                            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                                if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel")
                                {
                                    *state.observed_cancel.lock().unwrap() = true;
                                    let resp = json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": { "stopReason": "cancelled" }
                                    });
                                    let _ = socket
                                        .send(AxumWsMessage::Text(resp.to_string().into()))
                                        .await;
                                    break;
                                }
                            }
                        }
                    }
                    continue;
                }

                // Verify synced file exists in cwd (normalize CRLF for Windows autocrlf)!
                let file_ok = cwd
                    .as_deref()
                    .map(|c| {
                        fs::read_to_string(Path::new(c).join(&state.expected_file))
                            .map(|content| content.replace("\r\n", "\n") == state.expected_content)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false);

                // Stream text chunk, tool call, and usage update
                let notifications = vec![
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "mock-acp-session-1",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "Running verification on peer..." }
                            }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "mock-acp-session-1",
                            "update": {
                                "sessionUpdate": "tool_call",
                                "toolCallId": "tc-1",
                                "title": "Verify synced file",
                                "kind": "read",
                                "status": "completed"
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
                                "used": 250,
                                "size": 100000
                            }
                        }
                    }),
                ];
                for notif in notifications {
                    let _ = socket
                        .send(AxumWsMessage::Text(notif.to_string().into()))
                        .await;
                }

                // Call back to Coordinator's Teamwork MCP endpoint with the injected bearer token!
                if let (Some(url), Some(auth)) = (mcp_url.as_deref(), mcp_auth_header.as_deref()) {
                    let http = reqwest::Client::new();
                    let note_req = json!({
                        "jsonrpc": "2.0",
                        "id": 10,
                        "method": "tools/call",
                        "params": {
                            "name": "teamwork_post_note",
                            "arguments": {
                                "kind": "finding",
                                "content": format!("Peer verified file_ok={}", file_ok)
                            }
                        }
                    });
                    let _ = http
                        .post(url)
                        .header("Authorization", auth)
                        .json(&note_req)
                        .send()
                        .await;

                    let report_req = json!({
                        "jsonrpc": "2.0",
                        "id": 11,
                        "method": "tools/call",
                        "params": {
                            "name": "teamwork_report_task_result",
                            "arguments": {
                                "outcome": if file_ok { "completed" } else { "failed" },
                                "summary": format!("Peer completed verification (file_ok={})", file_ok)
                            }
                        }
                    });
                    let _ = http
                        .post(url)
                        .header("Authorization", auth)
                        .json(&report_req)
                        .send()
                        .await;
                }

                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "stopReason": "end_turn",
                        "usage": { "inputTokens": 120, "outputTokens": 80, "totalTokens": 200 }
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/cancel" => {
                *state.observed_cancel.lock().unwrap() = true;
            }
            _ => {
                if let Some(req_id) = id {
                    let resp = json!({ "jsonrpc": "2.0", "id": req_id, "result": {} });
                    let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
                }
            }
        }
    }
}

async fn start_helix_server(state: Arc<ServerState>) -> (String, oneshot::Sender<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state, None);
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = start_server_on(listener, router, rx).await;
    });
    (format!("http://{}", addr), tx)
}

async fn pair_with_server(base_url: &str, state: &ServerState, device_id: &str) -> String {
    let pairing = state.auth.generate_pairing_code().await;
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": pairing.code,
            "deviceId": device_id,
            "deviceName": "Coordinator Test"
        }))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let body: Value = resp.json().await.unwrap();
    body["token"].as_str().unwrap().to_string()
}

async fn setup_coordinator_run_and_task(
    coord_db: &helix_core::db::Db,
    coord_repo_dir: &Path,
) -> (String, String) {
    let proj = service::create_project(
        coord_db,
        "Coord Project".to_string(),
        String::new(),
        String::new(),
        coord_repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(coord_db, Some(proj.id), "Coord Session".to_string(), None)
        .await
        .unwrap();

    let run_id = format!("run-{}", rand_u64());
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Verify remote worker', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(coord_db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        coord_db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Remote verification".to_string(),
            description: "Verify dirty worktree sync on peer".to_string(),
            acceptance_criteria: "File matches expected content".to_string(),
            assigned_role: "tester".to_string(),
            depends_on: vec![],
            use_worktree: true,
            agent_connection_id: None,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    let task_id = tasks[0].id.clone();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task_id)
        .execute(coord_db)
        .await
        .unwrap();

    (run_id, task_id)
}

#[tokio::test]
async fn e2e_coordinator_and_peer_git_bundle_streaming_and_mcp_result() {
    let tmp = TempDirGuard::new("helix-e2e-bundle");
    let coord_repo = tmp.path().join("coord-repo");
    let peer_repo = tmp.path().join("peer-repo");
    fs::create_dir_all(&coord_repo).unwrap();
    init_test_repo(&coord_repo);
    run_git(
        tmp.path(),
        &[
            "clone",
            &coord_repo.to_string_lossy(),
            &peer_repo.to_string_lossy(),
        ],
    );

    // Add uncommitted dirty file on coordinator
    let expected_content = "dirty feature from coordinator\n";
    fs::write(coord_repo.join("dirty_feature.txt"), expected_content).unwrap();
    let snap = snapshot_working_tree(&coord_repo.to_string_lossy(), None).unwrap();
    assert!(snap.is_ephemeral_snapshot);

    // 1. Start Coordinator server
    let coord_db = init_memory_db().await.unwrap();
    let (run_id, task_id) = setup_coordinator_run_and_task(&coord_db, &coord_repo).await;
    let coord_state = ServerState::new(coord_db.clone());
    let (coord_url, coord_shutdown) = start_helix_server(coord_state.clone()).await;

    // Mint task-scoped bearer token
    let task_token = coord_state
        .acp_manager
        .task_tokens
        .mint(&run_id, &task_id, None)
        .await;

    // Verify Coordinator endpoints reject missing / wrong-scope tokens
    let http = reqwest::Client::new();
    let mcp_url = format!("{}/api/teamwork/mcp/run/{}/task/{}", coord_url, run_id, task_id);
    let wrong_mcp_url = format!("{}/api/teamwork/mcp/run/{}/task/other-task", coord_url, run_id);
    let bundle_url = format!(
        "{}/api/teamwork/runs/{}/bundle?ref={}",
        coord_url, run_id, snap.commit_sha
    );

    assert_eq!(
        http.post(&mcp_url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.post(&wrong_mcp_url)
            .header("Authorization", format!("Bearer {}", task_token))
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.get(&bundle_url).send().await.unwrap().status(),
        reqwest::StatusCode::UNAUTHORIZED
    );

    // 2. Start mock ACP WebSocket agent & Peer server
    let mock_state = MockAgentState {
        expected_file: "dirty_feature.txt".to_string(),
        expected_content: expected_content.to_string(),
        block_for_cancel: false,
        observed_cwd: Arc::new(Mutex::new(None)),
        observed_mcp_url: Arc::new(Mutex::new(None)),
        observed_cancel: Arc::new(Mutex::new(false)),
    };
    let (mock_ws_url, mock_shutdown) = start_mock_ws_acp_agent(mock_state.clone()).await;

    let peer_db = init_memory_db().await.unwrap();
    let peer_agent = service::create_agent_connection(
        &peer_db,
        "Mock Peer Agent".to_string(),
        "websocket".to_string(),
        json!({ "url": mock_ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();
    let peer_state = ServerState::new(peer_db);
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;
    let peer_device_id = "coord-dev-1";
    let peer_token = pair_with_server(&peer_url, &peer_state, peer_device_id).await;

    // 3. Subscribe to Peer /api/events WebSocket
    let ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        peer_url.replace("http://", "ws://"),
        peer_token,
        peer_device_id
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

    // 4. Dispatch task to Peer via POST /api/worker/tasks (using git_bundle)
    let remote_task_id = format!("rtask-{}", rand_u64());
    let dispatch_resp = http
        .post(format!("{}/api/worker/tasks", peer_url))
        .header("Authorization", format!("Bearer {}", peer_token))
        .header("X-Helix-Device-Id", peer_device_id)
        .json(&json!({
            "remoteTaskId": remote_task_id,
            "runId": run_id,
            "taskId": task_id,
            "taskKey": "T1",
            "title": "Remote verification",
            "prompt": "Verify dirty_feature.txt and report result.",
            "workingDir": peer_repo.to_string_lossy(),
            "sync": {
                "strategy": "git_bundle",
                "bundleUrl": bundle_url,
                "bundleToken": task_token,
                "commitSha": snap.commit_sha
            },
            "useWorktree": true,
            "agentConnectionId": peer_agent.id,
            "coordinatorMcpUrl": mcp_url,
            "coordinatorMcpToken": task_token,
            "autoApprove": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dispatch_resp.status(), reqwest::StatusCode::ACCEPTED);

    // 5. Collect live worker:* events from Peer /api/events until worker:finished
    let mut events: Vec<(String, Value)> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "Timed out waiting for worker:finished; events={:?}", events);
        let msg = tokio::time::timeout(remaining, ws_stream.next())
            .await
            .expect("WS recv timeout")
            .expect("WS stream ended")
            .expect("WS error");
        if let ClientWsMessage::Text(text) = msg {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                let ev = parsed["event"].as_str().unwrap_or("").to_string();
                let payload = parsed["payload"].clone();
                if ev.starts_with("worker:")
                    && payload["remoteTaskId"].as_str() == Some(remote_task_id.as_str())
                {
                    let is_done = ev == "worker:finished";
                    events.push((ev, payload));
                    if is_done {
                        break;
                    }
                }
            }
        }
    }

    assert!(events.iter().any(|(e, _)| e == "worker:status"));
    assert!(events.iter().any(|(e, p)| e == "worker:chunk" && p["delta"].as_str().unwrap_or("").contains("Running verification")));
    assert!(events.iter().any(|(e, _)| e == "worker:tool_call"));
    assert!(events.iter().any(|(e, _)| e == "worker:stats"));
    let finished = events
        .iter()
        .find(|(e, _)| e == "worker:finished")
        .expect("worker:finished event");
    assert_eq!(finished.1["status"], "completed", "finished payload: {:?}", finished.1);

    // Verify isolated worktree was used and then cleaned up
    let used_cwd = mock_state.observed_cwd.lock().unwrap().clone().unwrap();
    assert!(
        used_cwd.contains(".helix-worktrees"),
        "expected isolated worktree cwd, got {}",
        used_cwd
    );
    assert!(
        !Path::new(&used_cwd).exists(),
        "expected ephemeral worktree {} to be cleaned up",
        used_cwd
    );

    // Verify Coordinator DB received MCP note + completed result
    let updated_task = get_teamwork_task(&coord_db, &task_id).await.unwrap();
    assert_eq!(updated_task.status, "completed");
    assert!(
        updated_task
            .result_summary
            .as_deref()
            .unwrap_or("")
            .contains("file_ok=true")
    );
    let notes = list_teamwork_notes(&coord_db, &run_id).await.unwrap();
    assert!(notes.iter().any(|n| n.content.contains("file_ok=true")));

    // Revoke token and verify Coordinator endpoints now reject it
    assert!(coord_state.acp_manager.task_tokens.revoke(&task_token).await);
    assert_eq!(
        http.get(&bundle_url)
            .header("Authorization", format!("Bearer {}", task_token))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );

    if let Some(ref_name) = snap.snapshot_ref {
        let _ = delete_local_ref(&coord_repo.to_string_lossy(), &ref_name);
    }
    let _ = mock_shutdown.send(());
    let _ = peer_shutdown.send(());
    let _ = coord_shutdown.send(());
}

#[tokio::test]
async fn e2e_coordinator_and_peer_git_remote_sync() {
    let tmp = TempDirGuard::new("helix-e2e-remote");
    let bare_repo = tmp.path().join("origin.git");
    let coord_repo = tmp.path().join("coord-repo");
    let peer_repo = tmp.path().join("peer-repo");
    fs::create_dir_all(&bare_repo).unwrap();
    run_git(&bare_repo, &["init", "--bare"]);

    fs::create_dir_all(&coord_repo).unwrap();
    init_test_repo(&coord_repo);
    run_git(
        &coord_repo,
        &["remote", "add", "origin", &bare_repo.to_string_lossy()],
    );
    run_git(&coord_repo, &["push", "-u", "origin", "HEAD"]);
    run_git(
        tmp.path(),
        &[
            "clone",
            &bare_repo.to_string_lossy(),
            &peer_repo.to_string_lossy(),
        ],
    );

    // Dirty edit on coordinator -> snapshot -> push ephemeral branch
    let expected_content = "synced via git_remote e2e\n";
    fs::write(coord_repo.join("remote_feature.txt"), expected_content).unwrap();
    let snap = snapshot_working_tree(&coord_repo.to_string_lossy(), None).unwrap();
    let ephemeral_branch = format!("helix-tw/e2e-{}", rand_u64());
    let pushed_sha = push_ephemeral_branch(
        &coord_repo.to_string_lossy(),
        "origin",
        &snap.commit_sha,
        &ephemeral_branch,
    )
    .unwrap();

    // Coordinator + Peer + Mock Agent
    let coord_db = init_memory_db().await.unwrap();
    let (run_id, task_id) = setup_coordinator_run_and_task(&coord_db, &coord_repo).await;
    let coord_state = ServerState::new(coord_db.clone());
    let (coord_url, coord_shutdown) = start_helix_server(coord_state.clone()).await;
    let task_token = coord_state
        .acp_manager
        .task_tokens
        .mint(&run_id, &task_id, None)
        .await;
    let mcp_url = format!("{}/api/teamwork/mcp/run/{}/task/{}", coord_url, run_id, task_id);

    let mock_state = MockAgentState {
        expected_file: "remote_feature.txt".to_string(),
        expected_content: expected_content.to_string(),
        block_for_cancel: false,
        observed_cwd: Arc::new(Mutex::new(None)),
        observed_mcp_url: Arc::new(Mutex::new(None)),
        observed_cancel: Arc::new(Mutex::new(false)),
    };
    let (mock_ws_url, mock_shutdown) = start_mock_ws_acp_agent(mock_state.clone()).await;

    let peer_db = init_memory_db().await.unwrap();
    let peer_agent = service::create_agent_connection(
        &peer_db,
        "Mock Peer Agent".to_string(),
        "websocket".to_string(),
        json!({ "url": mock_ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();
    let peer_state = ServerState::new(peer_db);
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;
    let peer_device_id = "coord-dev-2";
    let peer_token = pair_with_server(&peer_url, &peer_state, peer_device_id).await;

    let ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        peer_url.replace("http://", "ws://"),
        peer_token,
        peer_device_id
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

    let remote_task_id = format!("rtask-remote-{}", rand_u64());
    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{}/api/worker/tasks", peer_url))
        .header("Authorization", format!("Bearer {}", peer_token))
        .header("X-Helix-Device-Id", peer_device_id)
        .json(&json!({
            "remoteTaskId": remote_task_id,
            "runId": run_id,
            "taskId": task_id,
            "taskKey": "T1",
            "title": "Remote git_remote test",
            "prompt": "Verify remote_feature.txt.",
            "workingDir": peer_repo.to_string_lossy(),
            "sync": {
                "strategy": "git_remote",
                "remote": "origin",
                "branch": ephemeral_branch,
                "commitSha": pushed_sha
            },
            "useWorktree": true,
            "agentConnectionId": peer_agent.id,
            "coordinatorMcpUrl": mcp_url,
            "coordinatorMcpToken": task_token,
            "autoApprove": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::ACCEPTED);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let finished_status = loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "Timed out waiting for git_remote worker:finished");
        if let Some(Ok(ClientWsMessage::Text(text))) =
            tokio::time::timeout(remaining, ws_stream.next())
                .await
                .unwrap()
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                if parsed["event"] == "worker:finished"
                    && parsed["payload"]["remoteTaskId"] == remote_task_id
                {
                    break parsed["payload"]["status"].as_str().map(String::from);
                }
            }
        }
    };
    assert_eq!(finished_status.as_deref(), Some("completed"));

    let updated_task = get_teamwork_task(&coord_db, &task_id).await.unwrap();
    assert_eq!(updated_task.status, "completed");
    assert!(updated_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("file_ok=true"));

    let _ = delete_remote_branch(&coord_repo.to_string_lossy(), "origin", &ephemeral_branch);
    if let Some(ref_name) = snap.snapshot_ref {
        let _ = delete_local_ref(&coord_repo.to_string_lossy(), &ref_name);
    }
    let _ = mock_shutdown.send(());
    let _ = peer_shutdown.send(());
    let _ = coord_shutdown.send(());
}

#[tokio::test]
async fn e2e_peer_worker_task_cancellation_and_worktree_cleanup() {
    let tmp = TempDirGuard::new("helix-e2e-cancel");
    let peer_repo = tmp.path().join("peer-repo");
    fs::create_dir_all(&peer_repo).unwrap();
    init_test_repo(&peer_repo);

    let mock_state = MockAgentState {
        expected_file: "README.md".to_string(),
        expected_content: "# Helix Test Repo\n".to_string(),
        block_for_cancel: true,
        observed_cwd: Arc::new(Mutex::new(None)),
        observed_mcp_url: Arc::new(Mutex::new(None)),
        observed_cancel: Arc::new(Mutex::new(false)),
    };
    let (mock_ws_url, mock_shutdown) = start_mock_ws_acp_agent(mock_state.clone()).await;

    let peer_db = init_memory_db().await.unwrap();
    let peer_agent = service::create_agent_connection(
        &peer_db,
        "Mock Blocking Agent".to_string(),
        "websocket".to_string(),
        json!({ "url": mock_ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();
    let peer_state = ServerState::new(peer_db);
    let (peer_url, peer_shutdown) = start_helix_server(peer_state.clone()).await;
    let peer_device_id = "coord-dev-cancel";
    let peer_token = pair_with_server(&peer_url, &peer_state, peer_device_id).await;

    let ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        peer_url.replace("http://", "ws://"),
        peer_token,
        peer_device_id
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();

    let remote_task_id = format!("rtask-cancel-{}", rand_u64());
    let http = reqwest::Client::new();
    let dispatch = http
        .post(format!("{}/api/worker/tasks", peer_url))
        .header("Authorization", format!("Bearer {}", peer_token))
        .header("X-Helix-Device-Id", peer_device_id)
        .json(&json!({
            "remoteTaskId": remote_task_id,
            "runId": "run-cancel",
            "taskId": "task-cancel",
            "taskKey": "T9",
            "title": "Long running task",
            "prompt": "Run until cancelled",
            "workingDir": peer_repo.to_string_lossy(),
            "sync": { "strategy": "none" },
            "useWorktree": true,
            "agentConnectionId": peer_agent.id,
            "coordinatorMcpUrl": "http://127.0.0.1:1/unused",
            "coordinatorMcpToken": "unused",
            "autoApprove": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dispatch.status(), reqwest::StatusCode::ACCEPTED);

    // Wait until the worker emits its first chunk (meaning prompt is actively running in worktree)
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "Timed out waiting for worker:chunk before cancel");
        if let Some(Ok(ClientWsMessage::Text(text))) =
            tokio::time::timeout(remaining, ws_stream.next())
                .await
                .unwrap()
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                if parsed["event"] == "worker:chunk"
                    && parsed["payload"]["remoteTaskId"] == remote_task_id
                {
                    break;
                }
            }
        }
    }

    // Cancel the remote task
    let cancel_resp = http
        .post(format!(
            "{}/api/worker/tasks/{}/cancel",
            peer_url, remote_task_id
        ))
        .header("Authorization", format!("Bearer {}", peer_token))
        .header("X-Helix-Device-Id", peer_device_id)
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_resp.status(), reqwest::StatusCode::OK);

    // Wait for worker:finished with status = cancelled
    let cancel_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let finished_status = loop {
        let remaining = cancel_deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "Timed out waiting for cancelled worker:finished");
        if let Some(Ok(ClientWsMessage::Text(text))) =
            tokio::time::timeout(remaining, ws_stream.next())
                .await
                .unwrap()
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                if parsed["event"] == "worker:finished"
                    && parsed["payload"]["remoteTaskId"] == remote_task_id
                {
                    break parsed["payload"]["status"].as_str().map(String::from);
                }
            }
        }
    };
    assert_eq!(finished_status.as_deref(), Some("cancelled"));

    // Verify isolated worktree was cleaned up after cancel
    let used_cwd = mock_state.observed_cwd.lock().unwrap().clone().unwrap();
    assert!(used_cwd.contains(".helix-worktrees"));
    assert!(
        !Path::new(&used_cwd).exists(),
        "expected cancelled worktree {} to be removed",
        used_cwd
    );

    let _ = mock_shutdown.send(());
    let _ = peer_shutdown.send(());
}
