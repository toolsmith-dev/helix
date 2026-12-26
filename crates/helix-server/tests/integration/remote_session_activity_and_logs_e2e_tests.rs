use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::WebSocketUpgrade;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use futures::StreamExt;
use helix_core::db::init_memory_db;
use helix_core::models::{Session, REMOTE_SYNC_MODE_EXISTING_PATH};
use helix_core::service;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message as ClientWsMessage;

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

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .expect("git command failed");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_test_repo(dir: &Path) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Helix Test"]);
    run_git(dir, &["config", "user.email", "test@helix.local"]);
    fs::write(dir.join("README.md"), "# Test Repo\n").unwrap();
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "init"]);
}

async fn start_rich_mock_acp_ws_agent() -> (String, oneshot::Sender<()>) {
    let app = Router::new().route("/acp", get(mock_acp_ws_handler));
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

async fn mock_acp_ws_handler(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(handle_mock_acp_ws)
}

async fn handle_mock_acp_ws(mut socket: WebSocket) {
    let mut turn_num = 0usize;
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
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
            }
            "session/new" => {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": format!("acp-rich-{}", unique_id()),
                        "configOptions": []
                    }
                });
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
            }
            "session/prompt" => {
                turn_num += 1;
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                let send_update = |update: Value| {
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": update
                        }
                    })
                    .to_string()
                };

                // 1. Thought chunk
                let _ = socket
                    .send(AxumWsMessage::Text(
                        send_update(json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": { "type": "text", "text": format!("Thinking on turn {}", turn_num) }
                        }))
                        .into(),
                    ))
                    .await;

                // 2. Plan
                let _ = socket
                    .send(AxumWsMessage::Text(
                        send_update(json!({
                            "sessionUpdate": "plan",
                            "entries": [
                                { "content": format!("Plan step turn {}", turn_num), "priority": "high", "status": "in_progress" }
                            ]
                        }))
                        .into(),
                    ))
                    .await;

                // 3. Tool call start & completion
                let call_id = format!("tc-e2e-{}", turn_num);
                let _ = socket
                    .send(AxumWsMessage::Text(
                        send_update(json!({
                            "sessionUpdate": "tool_call",
                            "toolCallId": call_id,
                            "title": format!("Inspect repo turn {}", turn_num),
                            "name": "bash",
                            "kind": "execute",
                            "status": "in_progress",
                            "rawInput": { "command": "git status" }
                        }))
                        .into(),
                    ))
                    .await;
                let _ = socket
                    .send(AxumWsMessage::Text(
                        send_update(json!({
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": call_id,
                            "status": "completed",
                            "rawOutput": { "stdout": format!("turn {} tool output", turn_num) }
                        }))
                        .into(),
                    ))
                    .await;

                // 4. Text chunk
                let _ = socket
                    .send(AxumWsMessage::Text(
                        send_update(json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": format!("Reply from remote turn {}", turn_num) }
                        }))
                        .into(),
                    ))
                    .await;

                // 5. Response
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "stopReason": "end_turn" }
                });
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
            }
            _ => {
                if let Some(req_id) = id {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {}
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(resp.to_string().into()))
                        .await;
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
            "Rich Mock ACP".to_string(),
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
    let device_id = format!("dev-{}", unique_id());
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": pairing.code,
            "deviceId": device_id,
            "deviceName": "E2E Client"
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
async fn hub_to_peer_e2e_streams_live_tool_calls_plan_acp_logs_console_and_remote_live_state() {
    let peer_repo = TempDirGuard::new("helix-e2e-issue49-peer");
    init_test_repo(peer_repo.path());

    let (acp_ws_url, _acp_shutdown) = start_rich_mock_acp_ws_agent().await;
    let (peer_url, peer_token, peer_dev_id, peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (hub_url, hub_token, hub_dev_id, hub_state, _hub_shutdown) =
        start_test_helix_server(None).await;

    let worker_node = create_worker_node(
        &hub_state.db,
        &hub_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Peer E2E Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_dev_id.clone()),
            labels: vec!["e2e".to_string()],
            max_permission_mode: Some("allow_all".to_string()),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let http = reqwest::Client::new();
    let created: Session = serde_json::from_value(
        rpc_post(
            &http,
            &hub_url,
            &hub_token,
            &hub_dev_id,
            "create_session",
            json!({
                "projectId": null,
                "title": "Issue 49 E2E",
                "agentConnectionId": null,
                "workerNodeId": worker_node.id,
                "remoteWorkingDir": peer_repo.path().to_string_lossy(),
                "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
                "saveProjectMapping": false
            }),
        )
        .await,
    )
    .unwrap();

    // Connect a live UI WebSocket client to the Hub's /api/events
    let hub_ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        hub_url.replacen("http://", "ws://", 1),
        hub_token,
        hub_dev_id
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&hub_ws_url).await.unwrap();

    // Collect all events received on the Hub WebSocket in the background
    let collected = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let collected_bg = collected.clone();
    let ws_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_stream.next().await {
            if let ClientWsMessage::Text(text) = msg {
                if let Ok(env) = serde_json::from_str::<Value>(text.as_str()) {
                    if let Some(ev) = env.get("event").and_then(|v| v.as_str()) {
                        let payload = env.get("payload").cloned().unwrap_or(Value::Null);
                        collected_bg
                            .lock()
                            .unwrap()
                            .push((ev.to_string(), payload));
                    }
                }
            }
        }
    });

    // --- Turn 1 (Initial via /api/worker/tasks) ---
    let _ = rpc_post(
        &http,
        &hub_url,
        &hub_token,
        &hub_dev_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "First remote turn"
        }),
    )
    .await;

    tokio::time::sleep(Duration::from_millis(150)).await;
    {
        let evs = collected.lock().unwrap();
        assert!(
            evs.iter().any(|(e, p)| {
                e == "prompt-update"
                    && p["session_id"] == created.id
                    && p["type"] == "toolCall"
                    && p["toolCallId"] == "tc-e2e-1"
                    && p["status"] == "in_progress"
            }),
            "Turn 1 missing live in_progress toolCall on Hub WS; events={:?}",
            *evs
        );
        assert!(
            evs.iter().any(|(e, p)| {
                e == "prompt-update"
                    && p["session_id"] == created.id
                    && p["type"] == "toolCall"
                    && p["toolCallId"] == "tc-e2e-1"
                    && p["status"] == "completed"
            }),
            "Turn 1 missing live completed toolCall on Hub WS"
        );
        assert!(evs.iter().any(|(e, p)| {
            e == "prompt-update"
                && p["session_id"] == created.id
                && p["type"] == "thoughtDelta"
                && p["delta"] == "Thinking on turn 1"
        }));
        assert!(
            evs.iter().any(|(e, p)| {
                e == "prompt-update" && p["session_id"] == created.id && p["type"] == "plan"
            }),
            "Turn 1 missing live plan on Hub WS; events={:?}",
            *evs
        );
        assert!(
            evs.iter().any(|(e, p)| e == "acp-log" && p["sessionId"] == created.id),
            "Turn 1 missing live acp-log on Hub WS"
        );
        assert!(
            evs.iter()
                .any(|(e, p)| e == "acp-console" && p["sessionId"] == created.id),
            "Turn 1 missing live acp-console on Hub WS"
        );
    }

    // Clear recorded events before Turn 2 so we verify follow-up streaming independently
    collected.lock().unwrap().clear();

    // --- Turn 2 (Follow-up via Peer RPC send_prompt) ---
    let _ = rpc_post(
        &http,
        &hub_url,
        &hub_token,
        &hub_dev_id,
        "send_prompt",
        json!({
            "sessionId": created.id,
            "content": "Second remote turn"
        }),
    )
    .await;

    tokio::time::sleep(Duration::from_millis(150)).await;
    {
        let evs = collected.lock().unwrap();
        assert!(
            evs.iter().any(|(e, p)| {
                e == "prompt-update"
                    && p["session_id"] == created.id
                    && p["type"] == "toolCall"
                    && p["toolCallId"] == "tc-e2e-2"
                    && p["status"] == "in_progress"
            }),
            "Turn 2 missing live toolCall on Hub WS; events={:?}",
            *evs
        );
        assert!(evs.iter().any(|(e, p)| {
            e == "prompt-update"
                && p["session_id"] == created.id
                && p["type"] == "thoughtDelta"
                && p["delta"] == "Thinking on turn 2"
        }));
        assert!(
            evs.iter().any(|(e, p)| {
                e == "prompt-update" && p["session_id"] == created.id && p["type"] == "plan"
            }),
            "Turn 1 missing live plan on Hub WS; events={:?}",
            *evs
        );
        assert!(
            evs.iter().any(|(e, p)| e == "acp-log" && p["sessionId"] == created.id),
            "Turn 2 missing live acp-log on Hub WS"
        );
        assert!(
            evs.iter()
                .any(|(e, p)| e == "acp-console" && p["sessionId"] == created.id),
            "Turn 2 missing live acp-console on Hub WS"
        );
    }

    // Verify get_session_live_state RPC returns populated logs EVEN AFTER clearing Hub local buffers
    // (simulating app restart / reconnecting client -> remote peer backfill!)
    hub_state.acp_manager.clear_session_logs(&created.id);
    assert!(hub_state.acp_manager.get_acp_logs(&created.id).is_empty());
    assert!(hub_state
        .acp_manager
        .get_console_entries(&created.id)
        .is_empty());

    let live_val = rpc_post(
        &http,
        &hub_url,
        &hub_token,
        &hub_dev_id,
        "get_session_live_state",
        json!({ "sessionId": created.id }),
    )
    .await;
    let acp_logs = live_val["acpLogs"].as_array().expect("acpLogs array");
    let console_entries = live_val["consoleEntries"]
        .as_array()
        .expect("consoleEntries array");
    assert!(
        !acp_logs.is_empty(),
        "Expected remote backfill of acpLogs via get_session_live_state"
    );
    assert!(
        !console_entries.is_empty(),
        "Expected remote backfill of consoleEntries via get_session_live_state"
    );
    assert!(acp_logs.iter().all(|e| e["sessionId"] == created.id));
    assert!(console_entries.iter().all(|e| e["sessionId"] == created.id));

    // Verify clear_session_logs RPC clears both Hub and Peer buffers
    let _ = rpc_post(
        &http,
        &hub_url,
        &hub_token,
        &hub_dev_id,
        "clear_session_logs",
        json!({ "sessionId": created.id, "scope": "all" }),
    )
    .await;
    assert!(hub_state.acp_manager.get_acp_logs(&created.id).is_empty());
    assert!(hub_state
        .acp_manager
        .get_console_entries(&created.id)
        .is_empty());

    let refreshed_sess = service::get_session(&hub_state.db, created.id.clone())
        .await
        .unwrap();
    let remote_sid = refreshed_sess.remote_session_id.unwrap();
    assert!(peer_state.acp_manager.get_acp_logs(&remote_sid).is_empty());
    assert!(peer_state
        .acp_manager
        .get_console_entries(&remote_sid)
        .is_empty());

    ws_task.abort();
}
