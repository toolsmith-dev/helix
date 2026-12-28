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
use helix_core::db::init_memory_db;
use helix_core::models::{
    Session, REMOTE_SYNC_MODE_EXISTING_PATH, REMOTE_SYNC_MODE_GIT_BUNDLE,
};
use helix_core::service;
use helix_core::source_control::{upsert_project_source_control, SourceControlProviderKind};
use helix_core::worker_nodes::{
    create_worker_node, list_project_node_mappings, UpsertWorkerNodeInput, SYNC_STRATEGY_NONE,
    WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::oneshot;

fn unique_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{:x}-{}", nanos, n)
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, unique_id()));
        fs::create_dir_all(&dir).unwrap();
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
    fs::write(dir.join("README.md"), "# Peer Repo\ninitial line\n").unwrap();
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("src").join("lib.rs"), "pub fn hello() -> &'static str { \"hi\" }\n")
        .unwrap();
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[derive(Clone, Default)]
struct MockAgentRecorder {
    observed_prompts: Arc<Mutex<Vec<String>>>,
    observed_cwds: Arc<Mutex<Vec<String>>>,
    check_file_in_cwd: Arc<Mutex<Option<String>>>,
}

async fn start_mock_ws_acp_agent(recorder: MockAgentRecorder) -> (String, oneshot::Sender<()>) {
    let app = Router::new()
        .route("/acp", get(mock_acp_ws_handler))
        .with_state(recorder);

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
    (format!("ws://127.0.0.1:{}/acp", addr.port()), tx)
}

async fn mock_acp_ws_handler(
    ws: WebSocketUpgrade,
    State(recorder): State<MockAgentRecorder>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_acp_ws(socket, recorder))
}

async fn handle_mock_acp_ws(mut socket: WebSocket, recorder: MockAgentRecorder) {
    let mut current_cwd = String::new();
    while let Some(Ok(msg)) = socket.recv().await {
        let AxumWsMessage::Text(text) = msg else {
            continue;
        };
        let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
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
                        "agentCapabilities": {}
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/new" => {
                if let Some(cwd) = params.get("cwd").and_then(|v| v.as_str()) {
                    current_cwd = cwd.to_string();
                    recorder.observed_cwds.lock().unwrap().push(cwd.to_string());
                }
                let acp_sid = format!("mock-acp-{}", unique_id());
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": acp_sid,
                        "configOptions": []
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            "session/prompt" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mut prompt_text = String::new();
                if let Some(arr) = params.get("prompt").and_then(|v| v.as_array()) {
                    for part in arr {
                        if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                            prompt_text.push_str(t);
                        }
                    }
                }
                recorder
                    .observed_prompts
                    .lock()
                    .unwrap()
                    .push(prompt_text.clone());

                let mut reply = format!("MOCK_REPLY:{}", prompt_text.trim());
                if let Some(check_rel) = recorder.check_file_in_cwd.lock().unwrap().clone() {
                    let exists = Path::new(&current_cwd).join(&check_rel).is_file();
                    reply = format!("{}|FILE_PRESENT={}", reply, exists);
                }

                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": reply }
                        }
                    }
                });
                let _ = socket.send(AxumWsMessage::Text(notif.to_string().into())).await;

                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "stopReason": "end_turn" }
                });
                let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
            }
            _ => {
                if let Some(req_id) = id {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {}
                    });
                    let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
                }
            }
        }
    }
}

async fn start_test_helix_server(
    acp_ws_url: Option<String>,
) -> (
    String,
    String,
    String,
    Arc<ServerState>,
    oneshot::Sender<()>,
) {
    let db = init_memory_db().await.unwrap();
    if let Some(ws_url) = acp_ws_url {
        let cfg = json!({ "url": ws_url }).to_string();
        let _ = service::create_agent_connection(
            &db,
            "Mock ACP".to_string(),
            "websocket".to_string(),
            cfg,
            None,
        )
        .await
        .unwrap();
    }

    let state = ServerState::new(db);
    let pairing = state.auth.generate_pairing_code().await;
    let router = build_router(state.clone(), None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = start_server_on(listener, router, shutdown_rx).await;
    });

    let client = reqwest::Client::new();
    let device_id = format!("test-dev-{}", unique_id());
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": pairing.code,
            "deviceId": device_id,
            "deviceName": "Test Coordinator"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, device_id, state, shutdown_tx)
}

async fn rpc_post(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    device_id: &str,
    command: &str,
    body: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, command))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", device_id)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "RPC '{}' failed (HTTP {}): {}",
        command,
        status,
        text
    );
    serde_json::from_str(&text).unwrap()
}

#[tokio::test]
async fn remote_bound_session_initial_followup_and_rehydration_e2e() {
    let recorder = MockAgentRecorder::default();
    let (acp_ws_url, _acp_shutdown) = start_mock_ws_acp_agent(recorder.clone()).await;
    let (peer_url, peer_token, peer_device_id, peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (coord_url, coord_token, coord_device_id, coord_state, _coord_shutdown) =
        start_test_helix_server(None).await;

    let peer_repo = TempDirGuard::new("helix-peer-existing");
    init_test_repo(peer_repo.path());
    let peer_repo_str = peer_repo.path().to_string_lossy().to_string();

    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &coord_state.db,
        "Existing Path Proj".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/does-not-matter-local".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap();

    // 1. Create remote-bound session via HTTP RPC with `existing_path`
    let created_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "create_session",
        json!({
            "projectId": project.id,
            "title": "Remote Linux Chat",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_repo_str,
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
            "saveProjectMapping": true
        }),
    )
    .await;
    let created: Session = serde_json::from_value(created_val).unwrap();
    assert_eq!(created.worker_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(
        created.remote_sync_mode.as_deref(),
        Some(REMOTE_SYNC_MODE_EXISTING_PATH)
    );
    assert_eq!(created.remote_session_id, None);

    // Mapping was saved with sync_strategy = none
    let mappings = list_project_node_mappings(&coord_state.db, Some(&project.id), Some(&node.id))
        .await
        .unwrap();
    assert_eq!(mappings.len(), 1);
    assert_eq!(mappings[0].sync_strategy, SYNC_STRATEGY_NONE);

    // 2. Initial prompt routes to peer and persists remote_session_id
    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "First turn on peer"
        }),
    )
    .await;

    let after_first = service::get_session(&coord_state.db, created.id.clone())
        .await
        .unwrap();
    let first_remote_sid = after_first
        .remote_session_id
        .clone()
        .expect("remote_session_id should be persisted after first turn");
    assert_eq!(
        after_first.remote_working_dir.as_deref(),
        Some(peer_repo_str.as_str())
    );

    let msgs_after_first =
        service::list_messages_for_session(&coord_state.db, created.id.clone())
            .await
            .unwrap();
    assert!(msgs_after_first
        .iter()
        .any(|m| m.role == "assistant" && m.content.contains("MOCK_REPLY:First turn on peer")));

    // 3. Follow-up prompt reuses the SAME live remote_session_id!
    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "Second follow-up turn"
        }),
    )
    .await;

    let after_second = service::get_session(&coord_state.db, created.id.clone())
        .await
        .unwrap();
    assert_eq!(
        after_second.remote_session_id.as_deref(),
        Some(first_remote_sid.as_str()),
        "Follow-up turn must reuse the same live remote_session_id"
    );
    let msgs_after_second =
        service::list_messages_for_session(&coord_state.db, created.id.clone())
            .await
            .unwrap();
    assert!(msgs_after_second
        .iter()
        .any(|m| m.role == "assistant" && m.content.contains("MOCK_REPLY:Second follow-up turn")));

    // 4. Simulate peer losing the remote session -> third prompt transparently rehydrates!
    service::delete_session(
        &peer_state.db,
        &peer_state.acp_manager,
        first_remote_sid.clone(),
    )
    .await
    .unwrap();

    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "Third turn after reconnect"
        }),
    )
    .await;

    let after_third = service::get_session(&coord_state.db, created.id.clone())
        .await
        .unwrap();
    let rehydrated_remote_sid = after_third
        .remote_session_id
        .clone()
        .expect("rehydrated remote_session_id should be persisted");
    assert_ne!(
        rehydrated_remote_sid, first_remote_sid,
        "Rehydration should establish a new remote session ID"
    );

    let prompts = recorder.observed_prompts.lock().unwrap().clone();
    let last_prompt = prompts.last().unwrap();
    assert!(
        last_prompt.contains("Reconnected Remote Session Context"),
        "Rehydrated prompt should carry prior conversation context, got: {}",
        last_prompt
    );
    assert!(last_prompt.contains("Third turn after reconnect"));
}

#[tokio::test]
async fn remote_bound_session_git_bundle_dispatch_and_handoff_e2e() {
    let recorder = MockAgentRecorder::default();
    *recorder.check_file_in_cwd.lock().unwrap() = Some("local_feature.txt".to_string());
    let (acp_ws_url, _acp_shutdown) = start_mock_ws_acp_agent(recorder.clone()).await;
    let (peer_url, peer_token, peer_device_id, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (coord_url, coord_token, coord_device_id, coord_state, _coord_shutdown) =
        start_test_helix_server(None).await;

    let local_repo = TempDirGuard::new("helix-local-bundle-src");
    init_test_repo(local_repo.path());
    fs::write(local_repo.path().join("local_feature.txt"), "bundle content\n").unwrap();

    let peer_target_dir = TempDirGuard::new("helix-peer-bundle-dst");
    let peer_target_str = peer_target_dir.path().to_string_lossy().to_string();

    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Bundle Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &coord_state.db,
        "Bundle Proj".to_string(),
        "".to_string(),
        "".to_string(),
        local_repo.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap();

    let created_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "create_session",
        json!({
            "projectId": project.id,
            "title": "Git Bundle Chat",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_target_str,
            "remoteSyncMode": REMOTE_SYNC_MODE_GIT_BUNDLE
        }),
    )
    .await;
    let created: Session = serde_json::from_value(created_val).unwrap();

    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "Verify bundled file"
        }),
    )
    .await;

    let msgs = service::list_messages_for_session(&coord_state.db, created.id.clone())
        .await
        .unwrap();
    assert!(
        msgs.iter()
            .any(|m| m.role == "assistant" && m.content.contains("FILE_PRESENT=true")),
        "Git bundle sync should have materialized local_feature.txt on the peer"
    );

    // Handoff back to Local via HTTP RPC
    let handed_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "handoff_session_worker",
        json!({
            "input": {
                "sessionId": created.id,
                "targetWorkerNodeId": null,
                "contextMode": "recent"
            }
        }),
    )
    .await;
    let handed: Session = serde_json::from_value(handed_val).unwrap();
    assert_eq!(handed.worker_node_id, None);
    assert_eq!(handed.remote_session_id, None);
}

#[tokio::test]
async fn remote_bound_session_workspace_files_git_diff_and_pty_routing_e2e() {
    let (peer_url, peer_token, peer_device_id, _peer_state, _peer_shutdown) =
        start_test_helix_server(None).await;
    let (coord_url, coord_token, coord_device_id, coord_state, _coord_shutdown) =
        start_test_helix_server(None).await;

    let peer_repo = TempDirGuard::new("helix-peer-workspace-routing");
    init_test_repo(peer_repo.path());
    fs::write(
        peer_repo.path().join("README.md"),
        "# Peer Repo\nmodified on remote worker\n",
    )
    .unwrap();
    let peer_repo_str = peer_repo.path().to_string_lossy().to_string();

    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Workspace Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap();

    let created_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "create_session",
        json!({
            "title": "Remote Workspace Session",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_repo_str,
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH
        }),
    )
    .await;
    let session: Session = serde_json::from_value(created_val).unwrap();

    // 1. Workspace file list routes to peer's remote_working_dir
    let files_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "list_session_workspace_files",
        json!({ "sessionId": session.id }),
    )
    .await;
    let files: Vec<String> = serde_json::from_value(files_val).unwrap();
    assert!(files.iter().any(|f| f.ends_with("README.md")));
    assert!(files.iter().any(|f| f.ends_with("lib.rs")));

    // 2. Remote directory listing routes to peer
    let dir_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "list_session_remote_directory",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(dir_val["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["name"] == "README.md"));

    // 3. Reading workspace file routes to peer
    let file_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "read_session_workspace_file",
        json!({ "sessionId": session.id, "path": "README.md" }),
    )
    .await;
    assert!(file_val["content"]
        .as_str()
        .unwrap()
        .contains("modified on remote worker"));

    // 4. Git branch & git diff route to peer
    let branch_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_branch",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(branch_val.as_str().is_some());

    let diff_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff",
        json!({ "sessionId": session.id }),
    )
    .await;
    let diffs = diff_val.as_array().unwrap();
    assert!(diffs.iter().any(|d| d["path"] == "README.md" && d["status"] == "modified"));

    let diff_view_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff_view",
        json!({ "sessionId": session.id, "scope": "auto" }),
    )
    .await;
    assert_eq!(diff_view_val["scope"], "workingTree");
    assert_eq!(diff_view_val["isGit"], true);
    assert!(diff_view_val["branch"].as_str().is_some());
    let view_files = diff_view_val["files"].as_array().unwrap();
    assert!(view_files
        .iter()
        .any(|d| d["path"] == "README.md" && d["status"] == "modified"));

    // 5. Revert diff file routes to peer
    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "revert_diff_file",
        json!({ "sessionId": session.id, "filePath": "README.md" }),
    )
    .await;
    let diff_after = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(diff_after.as_array().unwrap().is_empty());

    // 6. Terminal PTY routes to peer at remote_working_dir
    let pty_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_create",
        json!({
            "sessionId": session.id,
            "cols": 80,
            "rows": 24,
            "title": "Remote Term"
        }),
    )
    .await;
    let pty_id = pty_val["id"].as_str().unwrap().to_string();
    assert!(pty_id.starts_with("rpty-"));

    let pty_list_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_list",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(pty_list_val
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == pty_id));

    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_resize",
        json!({ "ptyId": pty_id, "cols": 100, "rows": 30 }),
    )
    .await;

    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_write",
        json!({ "ptyId": pty_id, "data": "echo HELIX_REMOTE_PTY_OK\r\n" }),
    )
    .await;

    tokio::time::sleep(Duration::from_millis(600)).await;
    let sb_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_get_scrollback",
        json!({ "ptyId": pty_id }),
    )
    .await;
    assert_eq!(sb_val["ptyId"].as_str(), Some(pty_id.as_str()));

    let _ = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "pty_close",
        json!({ "ptyId": pty_id }),
    )
    .await;
}

#[tokio::test]
async fn legacy_peer_diff_fallback_preserves_unknown_git_state() {
    let mock_app = Router::new()
        .route("/api/health", get(|| async { axum::Json(json!({})) }))
        .route(
            "/api/rpc/get_directory_git_diff_view",
            axum::routing::post(|| async {
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    axum::Json(json!({
                        "error": "Unknown command get_directory_git_diff_view"
                    })),
                )
            }),
        )
        .route(
            "/api/rpc/get_directory_git_diff",
            axum::routing::post(|| async { axum::Json(json!([])) }),
        )
        .route(
            "/api/rpc/get_directory_git_branch",
            axum::routing::post(|| async { axum::Json(serde_json::Value::Null) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(listener, mock_app).await.unwrap();
    });

    let (coord_url, coord_token, coord_device_id, coord_state, _coord_shutdown) =
        start_test_helix_server(None).await;
    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Legacy Diff Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", mock_addr),
            auth_token: Some("legacy-peer-token".to_string()),
            device_id: Some("legacy-peer-device".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let created_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "create_session",
        json!({
            "title": "Legacy Remote Diff",
            "workerNodeId": node.id,
            "remoteWorkingDir": "/tmp/legacy-peer",
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH
        }),
    )
    .await;
    let session: Session = serde_json::from_value(created_val).unwrap();

    let view = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff_view",
        json!({ "sessionId": session.id, "scope": "auto" }),
    )
    .await;
    assert_eq!(view["scope"], "workingTree");
    assert_eq!(view["isGit"], false);
    assert_eq!(view["files"], json!([]));

    mock_server.abort();
}

#[tokio::test]
async fn remote_git_diff_view_passes_coordinator_base_branch_to_peer() {
    let (peer_url, peer_token, peer_device_id, peer_state, _peer_shutdown) =
        start_test_helix_server(None).await;
    let (coord_url, coord_token, coord_device_id, coord_state, _coord_shutdown) =
        start_test_helix_server(None).await;

    let peer_repo = TempDirGuard::new("helix-peer-base-branch-diff");
    run_git(peer_repo.path(), &["init", "-q", "-b", "main"]);
    run_git(peer_repo.path(), &["config", "user.name", "Helix Test"]);
    run_git(peer_repo.path(), &["config", "user.email", "test@helix.local"]);
    fs::write(peer_repo.path().join("base.txt"), "base\n").unwrap();
    fs::write(peer_repo.path().join("ws-only.txt"), "alpha beta\n").unwrap();
    run_git(peer_repo.path(), &["add", "."]);
    run_git(peer_repo.path(), &["commit", "-q", "-m", "base"]);

    run_git(peer_repo.path(), &["checkout", "-q", "-b", "release"]);
    fs::write(peer_repo.path().join("release-only.txt"), "release\n").unwrap();
    run_git(peer_repo.path(), &["add", "."]);
    run_git(peer_repo.path(), &["commit", "-q", "-m", "release work"]);

    run_git(peer_repo.path(), &["checkout", "-q", "-b", "feat/remote"]);
    fs::write(peer_repo.path().join("feature.txt"), "feature\n").unwrap();
    run_git(peer_repo.path(), &["add", "."]);
    run_git(peer_repo.path(), &["commit", "-q", "-m", "feature work"]);
    // Uncommitted whitespace-only modification; hidden by default and visible with ignoreWhitespace=false.
    fs::write(peer_repo.path().join("ws-only.txt"), "alpha  beta\n").unwrap();
    let peer_repo_str = peer_repo.path().to_string_lossy().to_string();

    // Peer-local session has no source-control binding; only the RPC baseBranch override
    // should make it compare against release instead of the main fallback.
    let peer_project = service::create_project(
        &peer_state.db,
        "Peer Diff Project".to_string(),
        String::new(),
        String::new(),
        peer_repo_str.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let peer_session = service::create_session(
        &peer_state.db,
        Some(peer_project.id.clone()),
        "Peer local diff".to_string(),
        None,
    )
    .await
    .unwrap();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap();
    let fallback_view = rpc_post(
        &client,
        &peer_url,
        &peer_token,
        &peer_device_id,
        "get_session_git_diff_view",
        json!({ "sessionId": peer_session.id, "scope": "auto" }),
    )
    .await;
    assert_eq!(fallback_view["scope"], "branch");
    assert_eq!(fallback_view["baseBranch"], "main");
    assert!(fallback_view["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "release-only.txt"));

    let overridden_view = rpc_post(
        &client,
        &peer_url,
        &peer_token,
        &peer_device_id,
        "get_session_git_diff_view",
        json!({
            "sessionId": peer_session.id,
            "scope": "auto",
            "baseBranch": "release"
        }),
    )
    .await;
    assert_eq!(overridden_view["scope"], "branch");
    assert_eq!(overridden_view["branch"], "feat/remote");
    assert_eq!(overridden_view["baseBranch"], "release");
    let overridden_files = overridden_view["files"].as_array().unwrap();
    assert!(overridden_files.iter().any(|f| f["path"] == "feature.txt"));
    assert!(overridden_files
        .iter()
        .all(|f| f["path"] != "release-only.txt" && f["path"] != "base.txt"));

    // Coordinator project binding flows through the remote directory RPC path as well.
    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Diff Base Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let coord_project = service::create_project(
        &coord_state.db,
        "Coord Diff Project".to_string(),
        String::new(),
        String::new(),
        peer_repo_str.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    upsert_project_source_control(
        &coord_state.db,
        &coord_project.id,
        SourceControlProviderKind::Github,
        "github.com",
        "owner/repo",
        "all",
        "release",
        false,
        true,
    )
    .await
    .unwrap();
    let created_val = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "create_session",
        json!({
            "projectId": coord_project.id,
            "title": "Remote branch diff",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_repo_str,
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH
        }),
    )
    .await;
    let session: Session = serde_json::from_value(created_val).unwrap();
    let coord_view = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff_view",
        json!({ "sessionId": session.id, "scope": "auto" }),
    )
    .await;
    assert_eq!(coord_view["scope"], "branch");
    assert_eq!(coord_view["branch"], "feat/remote");
    assert_eq!(coord_view["baseBranch"], "release");
    let coord_files = coord_view["files"].as_array().unwrap();
    assert!(coord_files.iter().any(|f| f["path"] == "feature.txt"));
    assert!(coord_files.iter().all(|f| f["path"] != "release-only.txt"));
    assert!(
        coord_files.iter().all(|f| f["path"] != "ws-only.txt"),
        "default ignoreWhitespace=true should propagate to the peer and hide whitespace-only files"
    );

    let coord_unfiltered = rpc_post(
        &client,
        &coord_url,
        &coord_token,
        &coord_device_id,
        "get_session_git_diff_view",
        json!({
            "sessionId": session.id,
            "scope": "auto",
            "ignoreWhitespace": false
        }),
    )
    .await;
    let coord_unfiltered_files = coord_unfiltered["files"].as_array().unwrap();
    let ws_entry = coord_unfiltered_files
        .iter()
        .find(|f| f["path"] == "ws-only.txt")
        .expect("ignoreWhitespace=false should propagate to the peer");
    assert_eq!(ws_entry["status"], "modified");
    let ws_diff = ws_entry["diff"].as_str().unwrap();
    assert!(ws_diff.contains("-alpha beta"), "diff was {}", ws_diff);
    assert!(ws_diff.contains("+alpha  beta"), "diff was {}", ws_diff);
}
