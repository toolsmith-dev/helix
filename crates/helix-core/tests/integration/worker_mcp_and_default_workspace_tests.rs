use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker::{
    default_remote_working_dir, delegate_remote_task, DelegateRemoteTaskInput, PeerWorkerManager,
    RemoteSyncSpec, RemoteTaskSpec, WorkerDelegationContext, WorkerMcpServer,
};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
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
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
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

async fn start_mock_peer_server(
    env_id: &str,
) -> (String, Arc<Mutex<Vec<RemoteTaskSpec>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{}", port);
    let env_id_owned = env_id.to_string();
    let received_specs: Arc<Mutex<Vec<RemoteTaskSpec>>> = Arc::new(Mutex::new(Vec::new()));
    let specs_clone = received_specs.clone();
    let (events_tx, _) = broadcast::channel::<String>(64);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let env_id = env_id_owned.clone();
            let specs_slot = specs_clone.clone();
            let tx = events_tx.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let n = match stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req_str.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                if path.starts_with("/api/events") {
                    let mut rx = tx.subscribe();
                    let key_header = req_str
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("sec-websocket-key:"))
                        .and_then(|l| l.split_once(':'))
                        .map(|(_, v)| v.trim().to_string())
                        .unwrap_or_default();
                    let accept =
                        tokio_tungstenite::tungstenite::handshake::derive_accept_key(key_header.as_bytes());
                    let handshake = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                        accept
                    );
                    if stream.write_all(handshake.as_bytes()).await.is_err() {
                        return;
                    }
                    let ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    let (mut ws_tx, mut ws_rx) = ws.split();
                    let send_task = tokio::spawn(async move {
                        while let Ok(msg) = rx.recv().await {
                            if ws_tx.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                    });
                    while let Some(Ok(_)) = ws_rx.next().await {}
                    send_task.abort();
                    return;
                }

                let (status, body) = if method == "GET" && path == "/api/health" {
                    ("200 OK", json!({ "status": "ok", "environmentId": env_id }))
                } else if method == "POST" && path == "/api/auth/ws-ticket" {
                    ("200 OK", json!({ "ticket": "wst_mock" }))
                } else if method == "POST" && path == "/api/worker/tasks" {
                    let body_str = req_str.split("\r\n\r\n").nth(1).unwrap_or("{}");
                    let spec: RemoteTaskSpec = serde_json::from_str(body_str).unwrap();
                    let rtid = spec.remote_task_id.clone();
                    let wd = spec.working_dir.clone();
                    specs_slot.lock().unwrap().push(spec);

                    let tx_emit = tx.clone();
                    let rtid_bg = rtid.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        let _ = tx_emit.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid_bg,
                                    "kind": "text",
                                    "delta": "Linux tests green!"
                                }
                            })
                            .to_string(),
                        );
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = tx_emit.send(
                            json!({
                                "event": "worker:finished",
                                "payload": {
                                    "remoteTaskId": rtid_bg,
                                    "status": "completed",
                                    "error": null,
                                    "durationMs": 50,
                                    "remoteSessionId": null,
                                    "remoteWorkingDir": wd
                                }
                            })
                            .to_string(),
                        );
                    });

                    ("200 OK", json!({ "remoteTaskId": rtid, "status": "accepted" }))
                } else {
                    ("404 Not Found", json!({ "error": "not found" }))
                };

                let payload = body.to_string();
                let resp = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    payload.len(),
                    payload
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    (base_url, received_specs)
}

#[test]
fn default_remote_working_dir_sanitizes_repo_and_project_names() {
    assert_eq!(
        default_remote_working_dir(Some("My App"), Some(Path::new("C:\\dev\\helix-acp"))),
        "~/helix-workspaces/helix-acp"
    );
    assert_eq!(
        default_remote_working_dir(Some("My App"), Some(Path::new("C:\\dev\\helix-acp\\"))),
        "~/helix-workspaces/helix-acp"
    );
    assert_eq!(
        default_remote_working_dir(Some("My App"), Some(Path::new("/home/dev/helix-acp/"))),
        "~/helix-workspaces/helix-acp"
    );
    assert_eq!(
        default_remote_working_dir(Some("My App"), Some(Path::new("C:\\"))),
        "~/helix-workspaces/My-App"
    );
    assert_eq!(
        default_remote_working_dir(None, Some(Path::new("C:\\"))),
        "~/helix-workspaces/default"
    );
    assert_eq!(
        default_remote_working_dir(Some("Helix ACP Harness!"), None),
        "~/helix-workspaces/Helix-ACP-Harness"
    );
    assert_eq!(
        default_remote_working_dir(None, None),
        "~/helix-workspaces/default"
    );
}

#[tokio::test]
async fn delegate_remote_task_uses_default_workspace_fallback_without_project_mapping() {
    let (peer_url, received_specs) = start_mock_peer_server("env-fallback-1").await;

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Helix ACP".to_string(),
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
        "Windows Main Chat".to_string(),
        None,
    )
    .await
    .unwrap();

    // Notice: NO project_node_mappings created!
    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-fallback".to_string()),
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

    let res = delegate_remote_task(
        None,
        &db,
        &acp,
        DelegateRemoteTaskInput {
            parent_session_id: parent.id.clone(),
            target_node_id: node.id.clone(),
            prompt: "Run cargo test".to_string(),
            title: None,
            agent_connection_id: None,
            use_worktree: true,
            keep_alive: false,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: false,
            propagate_skills: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    assert_eq!(res.status, "completed");
    let child_messages = service::list_messages_for_session(&db, res.session_id.clone())
        .await
        .unwrap();
    let child_prompt = child_messages
        .iter()
        .find(|m| m.role == "user")
        .expect("remote delegation child should persist a user prompt");
    assert!(
        child_prompt.metadata_json.is_none(),
        "human/default remote delegation prompt must stay plain, got {:?}",
        child_prompt.metadata_json
    );
    let specs = received_specs.lock().unwrap();
    assert_eq!(specs.len(), 1);
    assert_eq!(specs[0].working_dir, "~/helix-workspaces/Helix-ACP");
}

#[tokio::test]
async fn peer_worker_start_task_creates_missing_working_dir_when_sync_is_none() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = Arc::new(CollectingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let tmp = TempDirGuard::new("helix-worker-missing-wd");
    let working_dir = tmp.path().join("helix-workspaces").join("default");
    assert!(!working_dir.exists());

    let missing_agent_cmd = tmp.path().join("missing-acp-agent-binary");
    let agent = service::create_agent_connection_with_kind(
        &db,
        "Missing Agent".to_string(),
        "stdio".to_string(),
        json!({
            "command": missing_agent_cmd.to_string_lossy(),
            "args": []
        })
        .to_string(),
        None,
        Some("omp".to_string()),
    )
    .await
    .unwrap();

    let remote_task_id = format!("rt-{}", Uuid::new_v4().simple());
    let spec = RemoteTaskSpec {
        remote_task_id: remote_task_id.clone(),
        run_id: String::new(),
        task_id: remote_task_id.clone(),
        task_key: "T1".to_string(),
        title: "Missing working dir regression".to_string(),
        prompt: "Say ok".to_string(),
        working_dir: working_dir.to_string_lossy().to_string(),
        sync: RemoteSyncSpec::None,
        use_worktree: false,
        agent_connection_id: Some(agent.id.clone()),
        agent_kind: Some("omp".to_string()),
        agent_name: None,
        model: None,
        config_options: HashMap::new(),
        binding_policy: "strict".to_string(),
        binding_layers: Vec::new(),
        coordinator_mcp_url: String::new(),
        coordinator_mcp_token: String::new(),
        mcp_via_ws: false,
        auto_approve: true,
        max_permission_mode: None,
        max_continuations: 0,
        keep_alive: false,
        propagated_skills: Vec::new(),
        inject_skills_catalog: None,
    };

    let mgr = PeerWorkerManager::new();
    mgr.start_task(db.clone(), acp.clone(), sink_dyn, spec)
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let finished = loop {
        let found = sink
            .events
            .lock()
            .unwrap()
            .iter()
            .find(|(name, payload)| {
                name == "worker:finished"
                    && payload.get("remoteTaskId").and_then(|v| v.as_str())
                        == Some(remote_task_id.as_str())
            })
            .map(|(_, payload)| payload.clone());
        if let Some(payload) = found {
            break payload;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for worker:finished; events={:?}",
            sink.events.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };

    assert_eq!(finished["status"], json!("failed"), "finished={}", finished);
    assert!(
        working_dir.is_dir(),
        "worker must create missing working dir '{}' before session/ACP use",
        working_dir.display()
    );
    let created = sink
        .events
        .lock()
        .unwrap()
        .iter()
        .find(|(name, payload)| {
            name == "worker:session_created"
                && payload.get("remoteTaskId").and_then(|v| v.as_str())
                    == Some(remote_task_id.as_str())
        })
        .map(|(_, payload)| payload.clone())
        .expect("worker:session_created must be emitted before the missing agent binary fails");
    assert_eq!(
        created["remoteWorkingDir"],
        json!(working_dir.to_string_lossy().to_string())
    );
    let err = finished["error"].as_str().unwrap_or("");
    assert!(
        err.contains("failed to spawn agent command"),
        "expected ACP spawn failure after working dir creation, err={}",
        err
    );
}

#[tokio::test]
async fn worker_mcp_lists_nodes_dispatches_and_emits_remote_worker_updates() {
    let (peer_url, _received_specs) = start_mock_peer_server("env-mcp-linux").await;

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let sink = Arc::new(CollectingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    // Before adding any enabled worker node, descriptor must not be injected
    let desc_empty = service::resolve_worker_mcp_descriptor(
        &db,
        acp.as_ref(),
        "sess-none",
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(desc_empty.is_none());

    let parent = service::create_session(&db, None, "Main Windows Chat".to_string(), None)
        .await
        .unwrap();

    let _node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-mcp-linux".to_string()),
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

    // Once an enabled worker node exists, helix-workers MCP descriptor is injected
    let desc_active = service::resolve_worker_mcp_descriptor(
        &db,
        acp.as_ref(),
        &parent.id,
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(desc_active.is_some());
    let desc_val = desc_active.unwrap();
    assert_eq!(
        desc_val.get("name").and_then(|v| v.as_str()),
        Some("helix-workers")
    );
    assert_eq!(desc_val["headers"][0]["name"], "Authorization");
    assert!(desc_val["headers"][0]["value"]
        .as_str()
        .unwrap_or("")
        .starts_with("Bearer "));

    let srv = WorkerMcpServer::start(
        db.clone(),
        WorkerDelegationContext::from(acp.as_ref()),
        Some(sink_dyn),
    )
    .await
    .unwrap();
    let mcp_url = srv.url_for_session(&parent.id);
    let client = reqwest::Client::new();
    let auth = format!("Bearer {}", srv.bearer_token());

    // 0. Verify 401/403/202 hardening and no CORS headers
    let unauth = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(unauth.headers().get("access-control-allow-origin").is_none());

    let origin_rej = client
        .post(&mcp_url)
        .header("Authorization", &auth)
        .header("Origin", "https://evil.example")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap();
    assert_eq!(origin_rej.status(), reqwest::StatusCode::FORBIDDEN);

    let notif = client
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);
    assert!(notif.text().await.unwrap().is_empty());

    // 1. tools/list
    let list_resp: Value = client
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
        .collect();
    assert!(names.contains(&"worker_list_nodes"));
    assert!(names.contains(&"worker_dispatch"));
    assert!(names.contains(&"worker_get_status"));

    // 2. worker_list_nodes
    let nodes_resp: Value = client
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "worker_list_nodes", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nodes_resp["result"]["isError"], json!(false));
    let nodes_text = nodes_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(nodes_text.contains("Linux Box"));

    // 3. worker_dispatch by targetNodeName (detached by default)
    let dispatch_resp: Value = client
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "worker_dispatch",
                "arguments": {
                    "targetNodeName": "Linux Box",
                    "prompt": "Run cargo test on Linux",
                    "title": "Linux test run"
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dispatch_resp["result"]["isError"], json!(false));
    let dispatch_json: Value =
        serde_json::from_str(dispatch_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(dispatch_json["status"], json!("running"));
    let rtid = dispatch_json["remoteTaskId"].as_str().unwrap().to_string();

    // 4. Poll worker_get_status until completed
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let status_resp: Value = client
            .post(&mcp_url)
            .header("Authorization", &auth)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "worker_get_status",
                    "arguments": { "remoteTaskId": rtid }
                }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let status_json: Value =
            serde_json::from_str(status_resp["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        if status_json["status"] == json!("completed") {
            assert_eq!(status_json["output"], json!("Linux tests green!"));
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "Timed out waiting for worker completion");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 4b. worker_dispatch (agent/MCP path) persists the child prompt flagged for markdown.
    let child_session_id = dispatch_json["sessionId"]
        .as_str()
        .expect("worker_dispatch result should include sessionId")
        .to_string();
    let child_messages = service::list_messages_for_session(&db, child_session_id)
        .await
        .unwrap();
    let child_prompt = child_messages
        .iter()
        .find(|m| m.role == "user")
        .expect("worker_dispatch child should persist a user prompt");
    let child_meta: Value = serde_json::from_str(
        child_prompt
            .metadata_json
            .as_deref()
            .expect("worker_dispatch prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(child_meta["renderMarkdown"], json!(true));

    // 5. Verify remote-worker-update events were emitted for the Remote Workers badge
    let events = sink.events.lock().unwrap();
    assert!(events.iter().any(|(name, payload)| {
        name == "remote-worker-update"
            && payload.get("parentSessionId").and_then(|v| v.as_str()) == Some(parent.id.as_str())
            && payload.get("status").and_then(|v| v.as_str()) == Some("running")
    }));
    assert!(events.iter().any(|(name, payload)| {
        name == "remote-worker-update"
            && payload.get("parentSessionId").and_then(|v| v.as_str()) == Some(parent.id.as_str())
            && payload.get("status").and_then(|v| v.as_str()) == Some("completed")
    }));
}
