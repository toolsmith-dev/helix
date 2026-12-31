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
use helix_core::teamwork::remote_run::stop_remote_run_bridge;
use helix_core::teamwork::{TeamworkRun, TeamworkRunConfig, TeamworkRunSnapshot};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK,
    PERMISSION_MODE_READ_ONLY, WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_REMOTE_HELIX,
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

fn init_test_repo(dir: &Path, marker_file: Option<(&str, &str)>) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Helix Test"]);
    run_git(dir, &["config", "user.email", "test@helix.local"]);
    fs::write(dir.join("README.md"), "# Peer Teamwork Repo\n").unwrap();
    if let Some((name, content)) = marker_file {
        fs::write(dir.join(name), content).unwrap();
    }
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[derive(Clone, Default)]
struct MockPlannerRecorder {
    observed_cwds: Arc<Mutex<Vec<String>>>,
    observed_prompts: Arc<Mutex<Vec<String>>>,
    check_file_in_cwd: Arc<Mutex<Option<String>>>,
    file_seen: Arc<Mutex<bool>>,
}

async fn start_mock_planner_acp_agent(
    recorder: MockPlannerRecorder,
) -> (String, oneshot::Sender<()>) {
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
    State(recorder): State<MockPlannerRecorder>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_acp_ws(socket, recorder))
}

async fn handle_mock_acp_ws(mut socket: WebSocket, recorder: MockPlannerRecorder) {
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
                let acp_sid = format!("mock-tw-acp-{}", unique_id());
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

                if let Some(rel) = recorder.check_file_in_cwd.lock().unwrap().clone() {
                    if Path::new(&current_cwd).join(&rel).is_file() {
                        *recorder.file_seen.lock().unwrap() = true;
                    }
                }

                let reply = r#"Here is the execution plan on the remote host:

```json teamwork-plan
[
  {
    "taskKey": "T1",
    "title": "Build backend module",
    "description": "Implement core backend logic on peer host",
    "acceptanceCriteria": "cargo test passes",
    "assignedRole": "implementer",
    "dependsOn": [],
    "useWorktree": true
  },
  {
    "taskKey": "T2",
    "title": "Verify build and tests",
    "description": "Run test suite against T1 output",
    "acceptanceCriteria": "All tests green",
    "assignedRole": "tester",
    "dependsOn": ["T1"],
    "useWorktree": false
  }
]
```"#;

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
    Option<String>,
    Arc<ServerState>,
    oneshot::Sender<()>,
) {
    let db = init_memory_db().await.unwrap();
    let agent_id = if let Some(ws_url) = acp_ws_url {
        let cfg = json!({ "url": ws_url }).to_string();
        let agent = service::create_agent_connection(
            &db,
            "Mock Peer ACP".to_string(),
            "websocket".to_string(),
            cfg,
            None,
        )
        .await
        .unwrap();
        Some(agent.id)
    } else {
        None
    };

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
            "deviceName": "Test Client"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, device_id, agent_id, state, shutdown_tx)
}

async fn rpc_post<T: serde::de::DeserializeOwned>(
    base_url: &str,
    token: &str,
    device_id: &str,
    cmd: &str,
    body: Value,
) -> T {
    let url = format!("{}/api/rpc/{}", base_url, cmd);
    let auth = format!("Bearer {}", token);
    let dev = device_id.to_string();
    let cmd_name = cmd.to_string();
    let text = Box::pin(async move {
        let client = reqwest::Client::new();
        let resp = client
            .post(&url)
            .header("Authorization", auth)
            .header("X-Helix-Device-Id", dev)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = resp.status();
        let text = resp.text().await.unwrap();
        assert!(
            status.is_success(),
            "RPC '{}' failed ({}): {}",
            cmd_name,
            status,
            text
        );
        text
    })
    .await;
    serde_json::from_str(&text).unwrap_or_else(|e| {
        panic!("Failed to decode RPC '{}' response ({}): {}", cmd, e, text);
    })
}

#[tokio::test]
async fn remote_native_teamwork_dispatches_on_peer_streams_dag_and_survives_local_reconnect() {
    let peer_repo = TempDirGuard::new("helix-peer-tw-repo");
    init_test_repo(peer_repo.path(), None);

    // 1. Start mock ACP agent + peer helix-server
    let recorder = MockPlannerRecorder::default();
    let (mock_ws_url, _mock_shutdown) = start_mock_planner_acp_agent(recorder.clone()).await;
    let (peer_url, peer_token, peer_device_id, peer_agent_id, peer_state, _peer_shutdown) =
        start_test_helix_server(Some(mock_ws_url)).await;
    let peer_agent_id = peer_agent_id.unwrap();

    // 2. Start local helix-server and register peer as a `remote_helix` worker node
    let (local_url, local_token, local_device_id, _, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Peer Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            default_agent_connection_id: Some(peer_agent_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // 3. Create a remote-bound session on local pointing at the peer's existing repo path
    let local_session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "title": "Remote Teamwork Session",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_repo.path().to_string_lossy().to_string(),
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
            "agentConnectionId": peer_agent_id,
        }),
    )
    .await;

    // Subscribe to local server's broadcast events to verify live streaming back to local UI
    let mut local_events_rx = local_state.events_tx.subscribe();

    // 4. Start Teamwork via local RPC (autoRunPlan = false so it pauses at awaiting_approval)
    let started_run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": local_session.id,
                "goalPrompt": "Build and verify remote module",
                "autoRunPlan": false,
                "maxParallelWorkers": 2,
                "maxRetries": 2
            }
        }),
    )
    .await;

    assert_eq!(started_run.session_id, local_session.id);
    assert_eq!(started_run.worker_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(
        started_run.remote_run_id.as_deref(),
        Some(started_run.id.as_str())
    );
    assert!(started_run.remote_session_id.is_some());

    // 5. Wait for peer Planner to complete and stream DAG tasks & awaiting_approval back to local
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let mut saw_run_event = false;
    let mut saw_task_event = false;
    loop {
        while let Ok(raw) = local_events_rx.try_recv() {
            if let Ok(ev) = serde_json::from_str::<Value>(&raw) {
                let ev_name = ev.get("event").and_then(|v| v.as_str()).unwrap_or("");
                let payload = ev.get("payload").unwrap_or(&Value::Null);
                if ev_name == "teamwork:run_updated"
                    && payload.get("session_id").and_then(|v| v.as_str())
                        == Some(local_session.id.as_str())
                {
                    saw_run_event = true;
                }
                if ev_name == "teamwork:task_updated"
                    && payload.get("run_id").and_then(|v| v.as_str())
                        == Some(started_run.id.as_str())
                {
                    saw_task_event = true;
                }
            }
        }
        let local_snap: TeamworkRunSnapshot = rpc_post(
            &local_url,
            &local_token,
            &local_device_id,
            "get_teamwork_run_snapshot",
            json!({ "runId": started_run.id }),
        )
        .await;
        if local_snap.run.status == "awaiting_approval"
            && local_snap.tasks.len() == 2
            && saw_run_event
            && saw_task_event
        {
            assert_eq!(local_snap.tasks[0].task_key, "T1");
            assert_eq!(local_snap.tasks[1].task_key, "T2");
            assert!(local_snap.tasks[0].use_worktree);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Timed out waiting for remote-native Teamwork plan to stream back; status={}, tasks={}",
            local_snap.run.status,
            local_snap.tasks.len()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    assert!(saw_run_event, "expected live teamwork:run_updated event on local");
    assert!(saw_task_event, "expected live teamwork:task_updated event on local");

    // Verify the Planner actually ran natively on the peer in the run's isolated integration
    // worktree under `<peer_repo>/.helix-worktrees/helix-tw-<short_run_id>`
    let peer_run = helix_core::teamwork::get_teamwork_run(&peer_state.db, &started_run.id)
        .await
        .expect("run must exist natively on peer DB");
    assert_eq!(peer_run.status, "awaiting_approval");
    let integration_wt_str = peer_run
        .integration_worktree_path
        .as_deref()
        .expect("expected peer run to have an integration_worktree_path");
    let integration_wt = Path::new(integration_wt_str);
    let expected_worktrees_dir = peer_repo.path().join(".helix-worktrees");
    let canonical_wt_parent = std::fs::canonicalize(
        integration_wt
            .parent()
            .expect("integration worktree should have a parent directory"),
    )
    .unwrap_or_else(|_| integration_wt.parent().unwrap().to_path_buf());
    let canonical_expected_dir = std::fs::canonicalize(&expected_worktrees_dir)
        .unwrap_or_else(|_| expected_worktrees_dir.clone());
    assert_eq!(
        canonical_wt_parent, canonical_expected_dir,
        "expected integration worktree under {:?}, got {:?}",
        expected_worktrees_dir, integration_wt
    );
    let wt_dir_name = integration_wt
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    assert!(
        wt_dir_name.starts_with("helix-tw-"),
        "expected integration worktree dir name to start with 'helix-tw-', got {:?}",
        wt_dir_name
    );
    let canonical_wt =
        std::fs::canonicalize(integration_wt).unwrap_or_else(|_| integration_wt.to_path_buf());
    let cwds = recorder.observed_cwds.lock().unwrap().clone();
    assert!(
        cwds.iter().any(|c| {
            let p = Path::new(c);
            std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()) == canonical_wt
        }),
        "expected peer planner cwd to match peer run integration_worktree_path {:?}, got {:?}",
        integration_wt,
        cwds
    );

    // 6. Verify mutating RPCs proxy transparently to peer (add_teamwork_note)
    let added_note: helix_core::teamwork::TeamworkNote = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "add_teamwork_note",
        json!({
            "runId": started_run.id,
            "kind": "handoff",
            "content": "Note posted from local UI"
        }),
    )
    .await;
    let peer_notes = helix_core::teamwork::list_teamwork_notes(&peer_state.db, &started_run.id)
        .await
        .unwrap();
    assert!(
        peer_notes.iter().any(|n| n.id == added_note.id),
        "note added via local RPC must be persisted on peer"
    );

    // 7. Simulate local reconnect: stop the live bridge, mutate state directly on peer,
    //    then call local get_teamwork_run_snapshot
    stop_remote_run_bridge(&local_state.acp_manager, &started_run.id).await;
    let peer_only_note = helix_core::teamwork::add_teamwork_note(
        &peer_state.db,
        Some(&peer_state.event_sink),
        started_run.id.clone(),
        None,
        "implementer".to_string(),
        "Peer Worker".to_string(),
        "finding".to_string(),
        "Progress recorded while local UI was disconnected".to_string(),
    )
    .await
    .unwrap();

    let reconnected_snap: TeamworkRunSnapshot = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "get_teamwork_run_snapshot",
        json!({ "runId": started_run.id }),
    )
    .await;
    assert!(
        reconnected_snap
            .notes
            .iter()
            .any(|n| n.id == peer_only_note.id),
        "reconnected local snapshot must catch up with peer notes created while disconnected"
    );

    // 8. Cancel via local RPC and verify peer run is cancelled too
    let cancelled: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "cancel_teamwork_run",
        json!({ "runId": started_run.id }),
    )
    .await;
    assert_eq!(cancelled.status, "cancelled");
    let peer_cancelled = helix_core::teamwork::get_teamwork_run(&peer_state.db, &started_run.id)
        .await
        .unwrap();
    assert_eq!(peer_cancelled.status, "cancelled");
}

#[tokio::test]
async fn remote_native_teamwork_git_bundle_materializes_workspace_on_peer() {
    let local_repo = TempDirGuard::new("helix-local-tw-bundle-src");
    init_test_repo(local_repo.path(), Some(("marker.txt", "hello-from-local-bundle\n")));
    let peer_target_dir = TempDirGuard::new("helix-peer-tw-bundle-dst");

    let recorder = MockPlannerRecorder::default();
    *recorder.check_file_in_cwd.lock().unwrap() = Some("marker.txt".to_string());
    let (mock_ws_url, _mock_shutdown) = start_mock_planner_acp_agent(recorder.clone()).await;

    let (peer_url, peer_token, peer_device_id, peer_agent_id, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(mock_ws_url)).await;
    let peer_agent_id = peer_agent_id.unwrap();

    let (local_url, local_token, local_device_id, _, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let local_proj = service::create_project(
        &local_state.db,
        "Local Bundle Project".to_string(),
        String::new(),
        String::new(),
        local_repo.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Bundle Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            default_agent_connection_id: Some(peer_agent_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let local_session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "projectId": local_proj.id,
            "title": "Git Bundle Teamwork",
            "workerNodeId": node.id,
            "remoteWorkingDir": peer_target_dir.path().to_string_lossy().to_string(),
            "remoteSyncMode": REMOTE_SYNC_MODE_GIT_BUNDLE,
            "agentConnectionId": peer_agent_id,
        }),
    )
    .await;

    let started_run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": local_session.id,
                "goalPrompt": "Verify synced bundle files",
                "autoRunPlan": false
            }
        }),
    )
    .await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        let snap: TeamworkRunSnapshot = rpc_post(
            &local_url,
            &local_token,
            &local_device_id,
            "get_teamwork_run_snapshot",
            json!({ "runId": started_run.id }),
        )
        .await;
        if snap.run.status == "awaiting_approval" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Timed out waiting for git_bundle remote Teamwork plan"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    assert!(
        *recorder.file_seen.lock().unwrap(),
        "expected peer planner to see marker.txt synced via git_bundle"
    );
}

#[tokio::test]
async fn container_profile_teamwork_rpc_falls_back_locally_with_role_targets() {
    let (local_url, local_token, local_device_id, _, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Docker Sandbox".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            enabled: true,
            config_json: json!({
                "runtime": "docker",
                "image": "ghcr.io/toolsmith-dev/helix-worker:latest",
                "port": 7070,
                "workingDir": "/workspace"
            })
            .to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "title": "Container Fallback RPC",
            "workerNodeId": node.id,
            "remoteWorkingDir": "/workspace",
            "remoteSyncMode": REMOTE_SYNC_MODE_GIT_BUNDLE
        }),
    )
    .await;

    let run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": session.id,
                "goalPrompt": "Run container fallback teamwork",
                "autoRunPlan": false
            }
        }),
    )
    .await;

    assert!(run.remote_run_id.is_none());
    assert!(run.worker_node_id.is_none());

    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    for role in cfg.roles.iter().filter(|r| r.role != "planner") {
        assert_eq!(role.target_node_id.as_deref(), Some(node.id.as_str()));
    }
}

#[tokio::test]
async fn remote_native_teamwork_clamps_auto_approve_workers_against_node_max_permission_mode() {
    let peer_repo = TempDirGuard::new("helix-peer-tw-perm-repo");
    init_test_repo(peer_repo.path(), None);

    let recorder = MockPlannerRecorder::default();
    let (mock_ws_url, _mock_shutdown) = start_mock_planner_acp_agent(recorder).await;
    let (peer_url, peer_token, peer_device_id, peer_agent_id, peer_state, _peer_shutdown) =
        start_test_helix_server(Some(mock_ws_url)).await;
    let peer_agent_id = peer_agent_id.unwrap();

    let (local_url, local_token, local_device_id, _, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    // 1. Node with max_permission_mode = "ask" must clamp auto_approve_workers = true -> false
    let ask_node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Restricted Ask Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            default_agent_connection_id: Some(peer_agent_id.clone()),
            max_permission_mode: Some(PERMISSION_MODE_ASK.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let ask_session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "title": "Ask Clamped Teamwork",
            "workerNodeId": ask_node.id,
            "remoteWorkingDir": peer_repo.path().to_string_lossy().to_string(),
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
            "agentConnectionId": peer_agent_id,
        }),
    )
    .await;

    let ask_run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": ask_session.id,
                "goalPrompt": "Verify ask permission clamping",
                "autoRunPlan": false,
                "autoApproveWorkers": true
            }
        }),
    )
    .await;

    let peer_ask_run = helix_core::teamwork::get_teamwork_run(&peer_state.db, &ask_run.id)
        .await
        .expect("run must exist on peer DB");
    let peer_ask_cfg: TeamworkRunConfig = serde_json::from_str(&peer_ask_run.config_json).unwrap();
    assert!(
        !peer_ask_cfg.auto_approve_workers,
        "expected auto_approve_workers to be clamped to false when node max_permission_mode is 'ask'"
    );
    let local_ask_cfg: TeamworkRunConfig = serde_json::from_str(&ask_run.config_json).unwrap();
    assert!(!local_ask_cfg.auto_approve_workers);

    // 2. Node with max_permission_mode = "read_only" must also clamp auto_approve_workers = true -> false
    let ro_node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Restricted ReadOnly Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            default_agent_connection_id: Some(peer_agent_id.clone()),
            max_permission_mode: Some(PERMISSION_MODE_READ_ONLY.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let ro_session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "title": "ReadOnly Clamped Teamwork",
            "workerNodeId": ro_node.id,
            "remoteWorkingDir": peer_repo.path().to_string_lossy().to_string(),
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
            "agentConnectionId": peer_agent_id,
        }),
    )
    .await;

    let ro_run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": ro_session.id,
                "goalPrompt": "Verify read_only permission clamping",
                "autoRunPlan": false,
                "autoApproveWorkers": true
            }
        }),
    )
    .await;

    let peer_ro_run = helix_core::teamwork::get_teamwork_run(&peer_state.db, &ro_run.id)
        .await
        .expect("run must exist on peer DB");
    let peer_ro_cfg: TeamworkRunConfig = serde_json::from_str(&peer_ro_run.config_json).unwrap();
    assert!(
        !peer_ro_cfg.auto_approve_workers,
        "expected auto_approve_workers to be clamped to false when node max_permission_mode is 'read_only'"
    );

    // 3. Node with max_permission_mode = "allow_all" preserves auto_approve_workers = true
    let allow_node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "AllowAll Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_device_id.clone()),
            default_agent_connection_id: Some(peer_agent_id.clone()),
            max_permission_mode: Some(PERMISSION_MODE_ALLOW_ALL.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let allow_session: Session = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "create_session",
        json!({
            "title": "AllowAll Teamwork",
            "workerNodeId": allow_node.id,
            "remoteWorkingDir": peer_repo.path().to_string_lossy().to_string(),
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
            "agentConnectionId": peer_agent_id,
        }),
    )
    .await;

    let allow_run: TeamworkRun = rpc_post(
        &local_url,
        &local_token,
        &local_device_id,
        "start_teamwork_run",
        json!({
            "input": {
                "sessionId": allow_session.id,
                "goalPrompt": "Verify allow_all preserves auto_approve_workers",
                "autoRunPlan": false,
                "autoApproveWorkers": true
            }
        }),
    )
    .await;

    let peer_allow_run = helix_core::teamwork::get_teamwork_run(&peer_state.db, &allow_run.id)
        .await
        .expect("run must exist on peer DB");
    let peer_allow_cfg: TeamworkRunConfig =
        serde_json::from_str(&peer_allow_run.config_json).unwrap();
    assert!(
        peer_allow_cfg.auto_approve_workers,
        "expected auto_approve_workers to remain true when node max_permission_mode is 'allow_all'"
    );
}
