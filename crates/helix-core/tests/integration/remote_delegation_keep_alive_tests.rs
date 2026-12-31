use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::{SinkExt, StreamExt};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker::{
    delegate_remote_task, delegate_remote_task_with_transports, CliContainerRuntime,
    DelegateRemoteTaskInput, PeerWorkerManager, RemoteSyncSpec, RemoteTaskSpec, SshTransport,
    SshTunnelManager, SshWorkerConfig,
};
use helix_core::worker_nodes::{
    create_worker_node, upsert_project_node_mapping, UpsertProjectNodeMappingInput,
    UpsertWorkerNodeInput, SYNC_STRATEGY_NONE, WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4().simple()));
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
    fs::write(dir.join("README.md"), "# Helix Keep-Alive Test\n").unwrap();
    run_git(dir, &["add", "README.md"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn find_worker_finished(&self, remote_task_id: &str) -> Option<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .find(|(ev, payload)| {
                ev == "worker:finished"
                    && payload.get("remoteTaskId").and_then(|v| v.as_str()) == Some(remote_task_id)
            })
            .map(|(_, p)| p.clone())
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

/// Minimal WebSocket ACP mock agent that completes `initialize`, `session/new`, and `session/prompt`.
async fn start_mock_ws_acp_agent() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                while let Some(Ok(msg)) = ws.next().await {
                    let WsMessage::Text(text) = msg else {
                        continue;
                    };
                    let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let id = req.get("id").cloned();

                    match method {
                        "initialize" => {
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "protocolVersion": 1,
                                        "agentInfo": { "name": "mock-keepalive-agent", "version": "1.0" },
                                        "capabilities": {}
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/new" => {
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "sessionId": format!("acp-sess-{}", Uuid::new_v4().simple()),
                                        "configOptions": []
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/prompt" => {
                            let session_id = req
                                .get("params")
                                .and_then(|p| p.get("sessionId"))
                                .and_then(|s| s.as_str())
                                .unwrap_or("acp-sess");
                            let chunk = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": "Keep-alive task done." }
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
                        _ => {}
                    }
                }
            });
        }
    });

    format!("ws://{}/acp", addr)
}

#[test]
fn remote_task_spec_keep_alive_defaults_false_and_roundtrips() {
    let raw = json!({
        "title": "Standalone task",
        "prompt": "Check git status",
        "workingDir": "/tmp/repo"
    });
    let parsed: RemoteTaskSpec = serde_json::from_value(raw).unwrap();
    assert!(!parsed.keep_alive);
    assert!(parsed.run_id.is_empty());

    let raw_true = json!({
        "title": "Keep-alive task",
        "prompt": "Start interactive work",
        "workingDir": "/tmp/repo",
        "keepAlive": true
    });
    let parsed_true: RemoteTaskSpec = serde_json::from_value(raw_true).unwrap();
    assert!(parsed_true.keep_alive);

    let serialized = serde_json::to_value(&parsed_true).unwrap();
    assert_eq!(serialized["keepAlive"], json!(true));
}

#[tokio::test]
async fn peer_worker_manager_keep_alive_retains_session_and_worktree_and_emits_info() {
    let repo_dir = TempDirGuard::new("helix-peer-keepalive");
    init_test_repo(repo_dir.path());

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let agent_url = start_mock_ws_acp_agent().await;

    let agent = service::create_agent_connection(
        &db,
        "Mock WS Agent".to_string(),
        "websocket".to_string(),
        json!({ "url": agent_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let mgr = PeerWorkerManager::new();
    let recorder = Arc::new(RecordingEventSink::default());
    let sink: Arc<dyn EventSink> = recorder.clone();

    // 1. Run with keep_alive: true -> session & worktree must be retained and emitted in worker:finished
    let keep_task_id = format!("keep-{}", Uuid::new_v4().simple());
    mgr.start_task(
        db.clone(),
        acp.clone(),
        sink.clone(),
        RemoteTaskSpec {
            remote_task_id: keep_task_id.clone(),
            run_id: String::new(),
            task_id: keep_task_id.clone(),
            task_key: "DELEGATE".to_string(),
            title: "Keep alive check".to_string(),
            prompt: "Run keep alive check".to_string(),
            working_dir: repo_dir.path().to_string_lossy().to_string(),
            sync: RemoteSyncSpec::None,
            use_worktree: true,
            agent_connection_id: Some(agent.id.clone()),
            agent_kind: None,
            agent_name: None,
            model: None,
            config_options: HashMap::new(),
            binding_policy: "fallback".to_string(),
            binding_layers: Vec::new(),
            coordinator_mcp_url: String::new(),
            coordinator_mcp_token: String::new(),
            mcp_via_ws: false,
            auto_approve: true,
            max_permission_mode: None,
            max_continuations: 0,
            keep_alive: true,
            propagated_skills: vec![],
            inject_skills_catalog: None,
        },
    )
    .await
    .unwrap();

    let finished_keep = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Some(ev) = recorder.find_worker_finished(&keep_task_id) {
                return ev;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Timed out waiting for keep_alive worker:finished");

    assert_eq!(finished_keep["status"], json!("completed"));
    let retained_session_id = finished_keep["remoteSessionId"]
        .as_str()
        .expect("keep_alive worker:finished must include remoteSessionId")
        .to_string();
    let retained_working_dir = finished_keep["remoteWorkingDir"]
        .as_str()
        .expect("keep_alive worker:finished must include remoteWorkingDir")
        .to_string();

    assert!(!retained_session_id.is_empty());
    assert!(
        Path::new(&retained_working_dir).exists(),
        "Retained worktree path '{}' should still exist on disk",
        retained_working_dir
    );
    let db_session = service::get_session(&db, retained_session_id.clone())
        .await
        .expect("Retained remote session should still exist in SQLite DB");
    assert_eq!(db_session.id, retained_session_id);

    // 2. Run with keep_alive: false -> ephemeral session & worktree must be cleaned up
    let ephemeral_task_id = format!("eph-{}", Uuid::new_v4().simple());
    let (sessions_before,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sessions")
        .fetch_one(&db)
        .await
        .unwrap();
    mgr.start_task(
        db.clone(),
        acp.clone(),
        sink.clone(),
        RemoteTaskSpec {
            remote_task_id: ephemeral_task_id.clone(),
            run_id: String::new(),
            task_id: ephemeral_task_id.clone(),
            task_key: "DELEGATE".to_string(),
            title: "Ephemeral check".to_string(),
            prompt: "Run ephemeral check".to_string(),
            working_dir: repo_dir.path().to_string_lossy().to_string(),
            sync: RemoteSyncSpec::None,
            use_worktree: true,
            agent_connection_id: Some(agent.id.clone()),
            agent_kind: None,
            agent_name: None,
            model: None,
            config_options: HashMap::new(),
            binding_policy: "fallback".to_string(),
            binding_layers: Vec::new(),
            coordinator_mcp_url: String::new(),
            coordinator_mcp_token: String::new(),
            mcp_via_ws: false,
            auto_approve: true,
            max_permission_mode: None,
            max_continuations: 0,
            keep_alive: false,
            propagated_skills: vec![],
            inject_skills_catalog: None,
        },
    )
    .await
    .unwrap();

    let finished_eph = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Some(ev) = recorder.find_worker_finished(&ephemeral_task_id) {
                return ev;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Timed out waiting for ephemeral worker:finished");

    assert_eq!(finished_eph["status"], json!("completed"));
    assert!(finished_eph["remoteSessionId"].is_null());
    assert!(finished_eph["remoteWorkingDir"].is_null());

    let (sessions_after,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sessions")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(
        sessions_after, sessions_before,
        "Ephemeral session should be deleted when keep_alive is false"
    );
}

/// Lightweight mock peer `helix-server` for testing `delegate_remote_task`.
async fn start_mock_peer_server(
    env_id: &str,
) -> (String, u16, Arc<Mutex<Vec<RemoteTaskSpec>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{}", addr);
    let port = addr.port();

    let env_id_owned = env_id.to_string();
    let received_specs = Arc::new(Mutex::new(Vec::<RemoteTaskSpec>::new()));
    let received_specs_srv = received_specs.clone();
    let (ws_tx, _) = broadcast::channel::<String>(32);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let env_id = env_id_owned.clone();
            let specs = received_specs_srv.clone();
            let ws_tx = ws_tx.clone();

            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = stream.peek(&mut buf).await else {
                    return;
                };
                let preview = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = preview.lines().next().unwrap_or("");

                if first_line.starts_with("GET /api/events") {
                    if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                        let mut rx = ws_tx.subscribe();
                        while let Ok(msg) = rx.recv().await {
                            if ws.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    return;
                }

                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let Ok(read_n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if read_n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..read_n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let headers_str = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in headers_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(hend) = header_end {
                        if req_buf.len() >= hend + content_length {
                            break;
                        }
                    }
                }

                let req_text = String::from_utf8_lossy(&req_buf);
                let req_line = req_text.lines().next().unwrap_or("");
                let body_bytes = header_end
                    .map(|hend| &req_buf[hend..])
                    .unwrap_or(&[]);

                if req_line.starts_with("GET /api/health") {
                    let body = json!({
                        "status": "ok",
                        "os": "linux",
                        "environmentId": env_id,
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if req_line.starts_with("POST /api/auth/ws-ticket") {
                    let body = json!({ "ticket": "hwt_mock_ticket" }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if req_line.starts_with("POST /api/worker/tasks") {
                    let spec: RemoteTaskSpec = serde_json::from_slice(body_bytes).unwrap();
                    let rtid = spec.remote_task_id.clone();
                    let keep_alive = spec.keep_alive;
                    let wd = spec.working_dir.clone();
                    specs.lock().unwrap().push(spec);

                    let resp_body = json!({
                        "remoteTaskId": rtid,
                        "status": "accepted"
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;

                    let ws_tx_bg = ws_tx.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "kind": "text",
                                    "delta": "Remote delegation complete!"
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:finished",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "status": "completed",
                                    "error": null,
                                    "durationMs": 42,
                                    "remoteSessionId": if keep_alive { Some("remote-sess-keep-42") } else { None },
                                    "remoteWorkingDir": if keep_alive { Some(format!("{}/.helix-worktrees/remote-{}", wd, rtid)) } else { None },
                                }
                            })
                            .to_string(),
                        );
                    });
                }
            });
        }
    });

    (base_url, port, received_specs)
}

#[tokio::test]
async fn delegate_remote_task_dispatches_to_remote_helix_with_keep_alive_and_returns_session_info()
{
    let (peer_url, _port, received_specs) = start_mock_peer_server("env-delegate-1").await;

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Demo Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = service::create_session(
        &db,
        Some(project.id.clone()),
        "Parent Chat".to_string(),
        None,
    )
    .await
    .unwrap();

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Build Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-delegate-123".to_string()),
            pairing_code: None,
            device_id: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/srv/demo-repo".to_string(),
            sync_strategy: SYNC_STRATEGY_NONE.to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    let res = delegate_remote_task(
        None,
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: node.id.clone(),
            prompt: "Run integration tests remotely".to_string(),
            title: None,
            agent_connection_id: None,
            use_worktree: true,
            keep_alive: true,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: false,
            propagate_skills: None,
            render_markdown: true,
        },
    )
    .await
    .unwrap();

    assert_eq!(res.status, "completed");
    assert!(res.keep_alive);
    assert_eq!(res.node_id, node.id);
    assert_eq!(res.node_name, "Linux Build Box");
    assert_eq!(res.remote_session_id.as_deref(), Some("remote-sess-keep-42"));
    assert!(res
        .remote_working_dir
        .as_deref()
        .unwrap_or("")
        .starts_with("/srv/demo-repo/.helix-worktrees/remote-"));
    assert_eq!(res.output, "Remote delegation complete!");

    // Verify mirror child session & persisted messages in local DB
    let child = service::get_session(&db, res.session_id.clone())
        .await
        .unwrap();
    assert_eq!(child.parent_session_id.as_deref(), Some(parent.id.as_str()));
    let msgs = service::list_messages_for_session(&db, child.id)
        .await
        .unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[1].role, "assistant");
    assert_eq!(msgs[1].content, "Remote delegation complete!");
    let prompt_meta: Value = serde_json::from_str(
        msgs[0]
            .metadata_json
            .as_deref()
            .expect("remote delegation prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(prompt_meta["renderMarkdown"], json!(true));

    // Verify peer received keep_alive: true and empty run_id (standalone outside Teamwork)
    let specs = received_specs.lock().unwrap();
    assert_eq!(specs.len(), 1);
    assert!(specs[0].keep_alive);
    assert!(specs[0].run_id.is_empty());
}

struct MockSshDelegateTransport {
    target_port: u16,
    closed_count: Arc<Mutex<usize>>,
    forwarders: Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
}

#[async_trait]
impl SshTransport for MockSshDelegateTransport {
    async fn open_tunnel(
        &self,
        _config: &SshWorkerConfig,
        local_port: u16,
    ) -> Result<String, String> {
        let listener = TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|e| format!("mock tunnel bind failed: {}", e))?;
        let target_port = self.target_port;
        let handle = tokio::spawn(async move {
            while let Ok((mut inbound, _)) = listener.accept().await {
                tokio::spawn(async move {
                    if let Ok(mut outbound) =
                        tokio::net::TcpStream::connect(("127.0.0.1", target_port)).await
                    {
                        let _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
                    }
                });
            }
        });
        let id = format!("mock-tunnel-{}", local_port);
        self.forwarders.lock().unwrap().insert(id.clone(), handle);
        Ok(id)
    }

    async fn close_tunnel(&self, tunnel_id: &str) -> Result<(), String> {
        if let Some(h) = self.forwarders.lock().unwrap().remove(tunnel_id) {
            h.abort();
        }
        *self.closed_count.lock().unwrap() += 1;
        Ok(())
    }

    async fn launch_remote_server(
        &self,
        _config: &SshWorkerConfig,
        _token: &str,
        _device_id: &str,
    ) -> Result<(), String> {
        Ok(())
    }
}

#[tokio::test]
async fn delegate_remote_task_rejects_disabled_node_and_supports_ssh_remote() {
    let (peer_url, port, received_specs) = start_mock_peer_server("env-ssh-delegate").await;
    let _ = peer_url;

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let parent = service::create_session(&db, None, "Standalone Chat".to_string(), None)
        .await
        .unwrap();

    // 1. Disabled node must be rejected
    let disabled_node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Disabled Node".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9999".to_string(),
            auth_token: Some("tok".to_string()),
            pairing_code: None,
            device_id: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let err = delegate_remote_task(
        None,
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: disabled_node.id.clone(),
            prompt: "Should fail".to_string(),
            title: None,
            agent_connection_id: None,
            use_worktree: false,
            keep_alive: false,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: false,
            propagate_skills: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap_err();
    assert!(err.contains("disabled"), "Expected disabled error, got: {}", err);

    // 2. Enabled ssh_remote node dispatches over tunnel and closes tunnel on completion
    let ssh_cfg = json!({
        "destination": "dev@ssh-box.internal",
        "remotePort": port,
        "workingDir": "/home/dev/workspace",
        "autoStartServer": false
    });
    let ssh_node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "SSH Box".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            url: "ssh://dev@ssh-box.internal".to_string(),
            auth_token: Some("ssh-tok".to_string()),
            pairing_code: None,
            device_id: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: ssh_cfg.to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let closed_count = Arc::new(Mutex::new(0usize));
    let transport = Arc::new(MockSshDelegateTransport {
        target_port: port,
        closed_count: closed_count.clone(),
        forwarders: Mutex::new(HashMap::new()),
    });
    let ssh_mgr = Arc::new(SshTunnelManager::with_transport(
        transport,
        Duration::from_millis(20),
        Duration::from_secs(5),
        Duration::from_millis(500),
    ));

    let res = delegate_remote_task_with_transports(
        None,
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: ssh_node.id.clone(),
            prompt: "Inspect SSH workspace".to_string(),
            title: None,
            agent_connection_id: None,
            use_worktree: false,
            keep_alive: true,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: false,
            propagate_skills: None,
            render_markdown: false,
        },
        Some(ssh_mgr),
        Arc::new(CliContainerRuntime),
    )
    .await
    .unwrap();

    assert_eq!(res.status, "completed");
    assert_eq!(res.node_kind, WORKER_KIND_SSH_REMOTE);
    assert_eq!(res.remote_session_id.as_deref(), Some("remote-sess-keep-42"));
    assert_eq!(*closed_count.lock().unwrap(), 1, "SSH tunnel should be closed after completion");
    assert_eq!(received_specs.lock().unwrap().len(), 1);
}

#[derive(Default)]
struct CollectingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl EventSink for CollectingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

#[tokio::test]
async fn delegate_remote_task_detach_returns_running_and_streams_live_in_background() {
    let (peer_url, _port, _received_specs) = start_mock_peer_server("env-detach-1").await;

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = Arc::new(CollectingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "Detach Demo".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = service::create_session(
        &db,
        Some(project.id.clone()),
        "Parent Chat".to_string(),
        None,
    )
    .await
    .unwrap();

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Live Stream Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-detach-123".to_string()),
            pairing_code: None,
            device_id: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/srv/detach-repo".to_string(),
            sync_strategy: SYNC_STRATEGY_NONE.to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    let res = delegate_remote_task(
        Some(sink_dyn),
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: node.id.clone(),
            prompt: "Stream live output".to_string(),
            title: None,
            agent_connection_id: None,
            use_worktree: true,
            keep_alive: true,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: true,
            propagate_skills: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    // Returns immediately with status "running" and the local mirror child session ID
    assert_eq!(res.status, "running");
    assert!(!res.session_id.is_empty());

    // Wait for background task to finish streaming, persist the assistant message,
    // and emit the canonical prompt-update "stop" event.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let has_stop = sink.events.lock().unwrap().iter().any(|(name, payload)| {
            name == "prompt-update"
                && payload.get("session_id").and_then(|v| v.as_str()) == Some(res.session_id.as_str())
                && payload.get("type").and_then(|v| v.as_str()) == Some("stop")
        });
        if has_stop {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Timed out waiting for background remote delegation to emit prompt-update stop"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // By the time "stop" is emitted, the assistant message must already be persisted
    // and live state must be cleared.
    let msgs = service::list_messages_for_session(&db, res.session_id.clone())
        .await
        .unwrap();
    assert!(msgs.len() >= 2);
    assert_eq!(msgs[1].role, "assistant");
    assert!(msgs[1].content.contains("Remote delegation complete!"));
    assert!(msgs[1].content.contains("remote-sess-keep-42"));
    assert!(
        service::get_session_live_state(&acp, res.session_id.clone())
            .await
            .is_none(),
        "Live state should be cleared once prompt-update stop is emitted"
    );

    let events = sink.events.lock().unwrap();
    assert!(events.iter().any(|(name, payload)| {
        name == "prompt-update"
            && payload.get("session_id").and_then(|v| v.as_str()) == Some(res.session_id.as_str())
            && payload.get("type").and_then(|v| v.as_str()) == Some("delta")
    }));
    assert!(events.iter().any(|(name, payload)| {
        name == "prompt-update"
            && payload.get("session_id").and_then(|v| v.as_str()) == Some(res.session_id.as_str())
            && payload.get("type").and_then(|v| v.as_str()) == Some("stop")
    }));
}

#[tokio::test]
async fn delegate_remote_task_hydrates_live_state_mid_flight_and_persists_before_stop() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::Notify;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let peer_url = format!("http://127.0.0.1:{}", port);

    let (ws_tx, _) = tokio::sync::broadcast::channel::<String>(32);
    let release_finish = Arc::new(Notify::new());
    let release_finish_srv = Arc::clone(&release_finish);
    let ws_tx_srv = ws_tx.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_tx = ws_tx_srv.clone();
            let release_finish = Arc::clone(&release_finish_srv);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let raw = &buf[..n];
                let header_end = raw
                    .windows(4)
                    .position(|w| w == b"\r\n\r\n")
                    .map(|p| p + 4)
                    .unwrap_or(n);
                let headers_str = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let req_line = headers_str.lines().next().unwrap_or("");
                let body_bytes = &raw[header_end..];

                if req_line.starts_with("GET /api/events") {
                    let ws_key = headers_str
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            if k.eq_ignore_ascii_case("sec-websocket-key") {
                                Some(v.trim().to_string())
                            } else {
                                None
                            }
                        })
                        .unwrap_or_default();
                    let accept =
                        tokio_tungstenite::tungstenite::handshake::derive_accept_key(ws_key.as_bytes());
                    let resp = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                        accept
                    );
                    if stream.write_all(resp.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    let mut rx = ws_tx.subscribe();
                    while let Ok(msg) = rx.recv().await {
                        if ws
                            .send(tokio_tungstenite::tungstenite::Message::Text(msg.into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                } else if req_line.starts_with("GET /api/health") {
                    let body = json!({ "status": "ok" }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if req_line.starts_with("GET /api/worker/info") {
                    let body = json!({
                        "environmentId": "env-live-1",
                        "capabilities": ["rust"]
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if req_line.starts_with("POST /api/auth/ws-ticket") {
                    let body = json!({ "ticket": "hwt_live_ticket" }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if req_line.starts_with("POST /api/worker/tasks") {
                    let spec: RemoteTaskSpec = serde_json::from_slice(body_bytes).unwrap();
                    let rtid = spec.remote_task_id.clone();
                    let resp_body = json!({
                        "remoteTaskId": rtid,
                        "status": "accepted"
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;

                    let ws_tx_bg = ws_tx.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "kind": "thought",
                                    "delta": "Checking tests..."
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:tool_call",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "toolCallId": "tc-1",
                                    "title": "Run cargo test",
                                    "name": "run_command",
                                    "status": "running",
                                    "kind": "execute",
                                    "command": "cargo test"
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:tool_call",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "toolCallId": "tc-1",
                                    "title": "Run cargo test",
                                    "name": "run_command",
                                    "status": "completed",
                                    "kind": "execute",
                                    "command": "cargo test",
                                    "output": "10 passed"
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "kind": "text",
                                    "delta": "All 10 tests passed."
                                }
                            })
                            .to_string(),
                        );
                        release_finish.notified().await;
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:finished",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "status": "completed",
                                    "error": null,
                                    "durationMs": 50
                                }
                            })
                            .to_string(),
                        );
                    });
                }
            });
        }
    });

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "Live Hydration Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = service::create_session(
        &db,
        Some(project.id.clone()),
        "Parent".to_string(),
        None,
    )
    .await
    .unwrap();

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-live-123".to_string()),
            pairing_code: None,
            device_id: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/srv/live-repo".to_string(),
            sync_strategy: SYNC_STRATEGY_NONE.to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    let res = delegate_remote_task(
        Some(sink_dyn),
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: node.id.clone(),
            prompt: "Run tests".to_string(),
            title: Some("Run tests".to_string()),
            agent_connection_id: None,
            use_worktree: false,
            keep_alive: false,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: true,
            propagate_skills: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    // Wait until mid-flight chunks and tool calls have been ingested into live state.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(live) = service::get_session_live_state(&acp, res.session_id.clone()).await {
            if live.is_running
                && live.streaming_text == "All 10 tests passed."
                && live.streaming_thought == "Checking tests..."
                && live.tool_calls.len() == 1
                && live.tool_calls[0].status == "completed"
            {
                assert_eq!(live.tool_calls[0].tool_call_id, "tc-1");
                assert_eq!(live.tool_calls[0].command.as_deref(), Some("cargo test"));
                assert_eq!(live.tool_calls[0].output.as_deref(), Some("10 passed"));
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Timed out waiting for mid-flight remote live state hydration"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Release worker:finished and wait for prompt-update "stop".
    release_finish.notify_one();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let has_stop = sink.events.lock().unwrap().iter().any(|(name, payload)| {
            name == "prompt-update"
                && payload.get("session_id").and_then(|v| v.as_str()) == Some(res.session_id.as_str())
                && payload.get("type").and_then(|v| v.as_str()) == Some("stop")
        });
        if has_stop {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Timed out waiting for prompt-update stop"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Immediately after "stop", live state must be cleared and both tool + assistant messages persisted.
    assert!(
        service::get_session_live_state(&acp, res.session_id.clone())
            .await
            .is_none()
    );
    let msgs = service::list_messages_for_session(&db, res.session_id.clone())
        .await
        .unwrap();
    assert!(
        msgs.iter()
            .any(|m| m.role == "tool" && m.content.contains("tc-1")),
        "Expected persisted tool call message before stop; msgs={:?}",
        msgs
    );
    assert!(
        msgs.iter()
            .any(|m| m.role == "assistant" && m.content == "All 10 tests passed."),
        "Expected persisted assistant message before stop; msgs={:?}",
        msgs
    );
}
