use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::{Request, State, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use helix_core::db::init_memory_db;
use helix_core::models::{Session, REMOTE_SYNC_MODE_EXISTING_PATH};
use helix_core::service;
use helix_core::worker::{send_remote_bound_prompt_with_timing, RemoteFollowupTiming};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::{broadcast, oneshot, Notify};

fn unique_id() -> String {
    static COUNTER: AtomicUsize = AtomicUsize::new(1);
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

fn fast_test_timing() -> RemoteFollowupTiming {
    RemoteFollowupTiming {
        dispatch_timeout: Duration::from_millis(400),
        dispatch_retry_delay: Duration::from_millis(40),
        status_poll_interval: Duration::from_millis(120),
        disconnected_poll_interval: Duration::from_millis(60),
        status_poll_http_timeout: Duration::from_millis(800),
        max_consecutive_poll_failures: 3,
        ws_reconnect_initial_delay: Duration::from_millis(60),
        ws_reconnect_max_delay: Duration::from_millis(150),
        ws_connect_timeout: Duration::from_millis(600),
        post_stop_grace: Duration::from_millis(150),
    }
}

#[derive(Clone, Default)]
struct ControllableMockAgent {
    observed_prompts: Arc<Mutex<Vec<String>>>,
    gated_started: Arc<Notify>,
    gated_release: Arc<Notify>,
    gated_second_chunk: Arc<Mutex<Option<String>>>,
}

async fn start_controllable_mock_acp_agent(
    state: ControllableMockAgent,
) -> (String, oneshot::Sender<()>) {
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
    (format!("ws://127.0.0.1:{}/acp", addr.port()), tx)
}

async fn mock_acp_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<ControllableMockAgent>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_acp_ws(socket, state))
}

async fn handle_mock_acp_ws(mut socket: WebSocket, state: ControllableMockAgent) {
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
                let acp_sid = format!("mock-acp-{}", unique_id());
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": acp_sid,
                        "configOptions": []
                    }
                });
                let _ = socket
                    .send(AxumWsMessage::Text(resp.to_string().into()))
                    .await;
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
                state
                    .observed_prompts
                    .lock()
                    .unwrap()
                    .push(prompt_text.clone());

                if prompt_text.contains("FAIL_TURN") {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": "Simulated remote ACP execution error"
                        }
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(resp.to_string().into()))
                        .await;
                } else if prompt_text.contains("GATED_TURN") {
                    let first_notif = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "PART1 " }
                            }
                        }
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(first_notif.to_string().into()))
                        .await;
                    state.gated_started.notify_waiters();
                    state.gated_release.notified().await;

                    let tail = state
                        .gated_second_chunk
                        .lock()
                        .unwrap()
                        .clone()
                        .unwrap_or_else(|| "PART2_COMPLETE".to_string());
                    let second_notif = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": tail }
                            }
                        }
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(second_notif.to_string().into()))
                        .await;

                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "end_turn" }
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(resp.to_string().into()))
                        .await;
                } else {
                    let reply = format!("MOCK_REPLY:{}", prompt_text.trim());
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
                    let _ = socket
                        .send(AxumWsMessage::Text(notif.to_string().into()))
                        .await;

                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "end_turn" }
                    });
                    let _ = socket
                        .send(AxumWsMessage::Text(resp.to_string().into()))
                        .await;
                }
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

async fn rpc_post_raw(
    base_url: &str,
    token: &str,
    device_id: &str,
    command: &str,
    body: Value,
) -> (StatusCode, Value) {
    let client = reqwest::Client::new();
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
    let json_val = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, json_val)
}

async fn rpc_post(
    base_url: &str,
    token: &str,
    device_id: &str,
    command: &str,
    body: Value,
) -> Value {
    let (status, val) = rpc_post_raw(base_url, token, device_id, command, body).await;
    assert!(
        status.is_success(),
        "RPC '{}' failed (HTTP {}): {}",
        command,
        status,
        val
    );
    val
}

async fn setup_remote_bound_session(
    local_state: &Arc<ServerState>,
    local_url: &str,
    local_token: &str,
    local_dev: &str,
    peer_url: &str,
    peer_token: &str,
    peer_dev: &str,
    remote_dir: &str,
) -> Session {
    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Resilience Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.to_string(),
            auth_token: Some(peer_token.to_string()),
            device_id: Some(peer_dev.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project_val = rpc_post(
        local_url,
        local_token,
        local_dev,
        "create_project",
        json!({
            "name": "Resilience Proj",
            "description": "",
            "instructions": "",
            "workingDir": remote_dir,
        }),
    )
    .await;
    let project_id = project_val["id"].as_str().unwrap().to_string();

    let session_val = rpc_post(
        local_url,
        local_token,
        local_dev,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Resilience Chat",
            "workerNodeId": node.id,
            "remoteWorkingDir": remote_dir,
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
        }),
    )
    .await;
    serde_json::from_value(session_val).unwrap()
}

#[derive(Clone)]
struct WsDropProxyState {
    upstream_url: String,
    drop_after_first_delta: Arc<AtomicBool>,
    dropped_once: Arc<AtomicBool>,
    ws_dropped_notify: Arc<Notify>,
    send_ping_on_connect: bool,
    pong_received: Arc<AtomicBool>,
    dispatch_prompt_calls: Arc<AtomicUsize>,
    status_poll_calls: Arc<AtomicUsize>,
    legacy_send_prompt_calls: Arc<AtomicUsize>,
}

async fn start_ws_drop_proxy(state: WsDropProxyState) -> (String, oneshot::Sender<()>) {
    let app = Router::new()
        .route("/api/events", get(proxy_ws_handler))
        .fallback(any(proxy_http_handler))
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
    (format!("http://127.0.0.1:{}", addr.port()), tx)
}

async fn proxy_ws_handler(
    ws: WebSocketUpgrade,
    uri: axum::http::Uri,
    State(state): State<WsDropProxyState>,
) -> Response {
    let pq = uri
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/api/events".to_string());
    let upstream_ws = format!(
        "{}{}",
        state.upstream_url.replacen("http://", "ws://", 1),
        pq
    );
    ws.on_upgrade(move |client_ws| async move {
        let Ok((upstream_stream, _)) = tokio_tungstenite::connect_async(&upstream_ws).await else {
            return;
        };
        let (mut c_tx, mut c_rx) = client_ws.split();
        let (mut u_tx, mut u_rx) = upstream_stream.split();

        if state.send_ping_on_connect {
            let _ = c_tx.send(AxumWsMessage::Ping(b"keepalive".to_vec().into())).await;
        }

        let pong_flag = Arc::clone(&state.pong_received);
        let c_to_u = tokio::spawn(async move {
            while let Some(Ok(msg)) = c_rx.next().await {
                match msg {
                    AxumWsMessage::Text(t) => {
                        let _ = u_tx
                            .send(tokio_tungstenite::tungstenite::Message::Text(
                                t.to_string().into(),
                            ))
                            .await;
                    }
                    AxumWsMessage::Pong(_) => {
                        pong_flag.store(true, Ordering::SeqCst);
                    }
                    AxumWsMessage::Close(_) => break,
                    _ => {}
                }
            }
        });

        let u_to_c = tokio::spawn(async move {
            while let Some(Ok(msg)) = u_rx.next().await {
                match msg {
                    tokio_tungstenite::tungstenite::Message::Text(t) => {
                        let text = t.to_string();
                        let is_part1_delta = text.contains("\"PART1 \"");
                        if c_tx.send(AxumWsMessage::Text(text.into())).await.is_err() {
                            break;
                        }
                        if is_part1_delta
                            && state.drop_after_first_delta.load(Ordering::SeqCst)
                            && !state.dropped_once.swap(true, Ordering::SeqCst)
                        {
                            // Abruptly sever the WebSocket right after forwarding the first chunk.
                            state.ws_dropped_notify.notify_waiters();
                            break;
                        }
                    }
                    tokio_tungstenite::tungstenite::Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        tokio::select! {
            _ = c_to_u => {}
            _ = u_to_c => {}
        }
    })
}

async fn proxy_http_handler(State(state): State<WsDropProxyState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path == "/api/rpc/dispatch_prompt" {
        state.dispatch_prompt_calls.fetch_add(1, Ordering::SeqCst);
    } else if path == "/api/rpc/get_prompt_turn_status" {
        state.status_poll_calls.fetch_add(1, Ordering::SeqCst);
    } else if path == "/api/rpc/send_prompt" {
        state.legacy_send_prompt_calls.fetch_add(1, Ordering::SeqCst);
    }

    let pq = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or(path);
    let target_url = format!("{}{}", state.upstream_url, pq);
    let method = req.method().clone();
    let headers = req.headers().clone();
    let body_bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024)
        .await
        .unwrap_or_default();

    let client = reqwest::Client::new();
    let mut out_req = client.request(method, &target_url).body(body_bytes);
    for (k, v) in headers.iter() {
        if k.as_str().eq_ignore_ascii_case("host")
            || k.as_str().eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        out_req = out_req.header(k, v);
    }

    match out_req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let resp_headers = resp.headers().clone();
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut builder = Response::builder().status(status);
            for (k, v) in resp_headers.iter() {
                if k.as_str().eq_ignore_ascii_case("transfer-encoding") {
                    continue;
                }
                builder = builder.header(k, v);
            }
            builder.body(Body::from(bytes)).unwrap()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("proxy error: {}", e) })),
        )
            .into_response(),
    }
}

#[tokio::test]
async fn dispatch_prompt_is_non_blocking_idempotent_and_reports_turn_status() {
    let dir = TempDirGuard::new("helix-dispatch-lifecycle");
    let mock_agent = ControllableMockAgent::default();
    let (acp_ws_url, _mock_shutdown) = start_controllable_mock_acp_agent(mock_agent.clone()).await;
    let (peer_url, peer_token, peer_dev, peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;

    let project_val = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "create_project",
        json!({
            "name": "Direct Peer Proj",
            "description": "",
            "instructions": "",
            "workingDir": dir.path().to_string_lossy(),
        }),
    )
    .await;
    let project_id = project_val["id"].as_str().unwrap().to_string();
    let sess_val = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Direct Peer Session",
        }),
    )
    .await;
    let session_id = sess_val["id"].as_str().unwrap().to_string();

    // Missing session fails synchronously on dispatch_prompt.
    let (missing_status, missing_body) = rpc_post_raw(
        &peer_url,
        &peer_token,
        &peer_dev,
        "dispatch_prompt",
        json!({
            "sessionId": "nonexistent-session",
            "content": "hello",
            "turnId": "turn-invalid-session",
        }),
    )
    .await;
    assert_eq!(missing_status, StatusCode::BAD_REQUEST, "body={}", missing_body);

    let mut events_rx = peer_state.events_tx.subscribe();

    // Dispatch a gated turn and assert the HTTP RPC returns immediately while the turn is still running.
    let turn_id = format!("turn-idemp-{}", unique_id());
    let started_at = Instant::now();
    let accepted = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "dispatch_prompt",
        json!({
            "sessionId": session_id,
            "content": "GATED_TURN direct check",
            "turnId": turn_id,
        }),
    )
    .await;
    assert!(
        started_at.elapsed() < Duration::from_secs(2),
        "dispatch_prompt must return immediately without blocking on the ACP turn"
    );
    assert_eq!(accepted["accepted"], json!(true));
    assert_eq!(accepted["turnId"], json!(turn_id));

    tokio::time::timeout(Duration::from_secs(5), mock_agent.gated_started.notified())
        .await
        .expect("mock ACP agent should start the gated turn");

    // Re-submitting the same turnId is idempotent and must not trigger a second ACP prompt.
    let dup = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "dispatch_prompt",
        json!({
            "sessionId": session_id,
            "content": "GATED_TURN direct check",
            "turnId": turn_id,
        }),
    )
    .await;
    assert_eq!(dup["accepted"], json!(true));
    assert_eq!(dup["alreadyStarted"], json!(true));
    assert_eq!(mock_agent.observed_prompts.lock().unwrap().len(), 1);

    // Re-submitting the same turnId for a different session must fail cleanly.
    let other_sess_val = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Other Peer Session",
        }),
    )
    .await;
    let other_session_id = other_sess_val["id"].as_str().unwrap().to_string();
    let (mismatch_status, mismatch_body) = rpc_post_raw(
        &peer_url,
        &peer_token,
        &peer_dev,
        "dispatch_prompt",
        json!({
            "sessionId": other_session_id,
            "content": "wrong session",
            "turnId": turn_id,
        }),
    )
    .await;
    assert_eq!(mismatch_status, StatusCode::BAD_REQUEST, "body={}", mismatch_body);
    assert!(
        mismatch_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("different session"),
        "expected mismatched session error, got {}",
        mismatch_body
    );

    // Status while active reports running.
    let running_status = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "get_prompt_turn_status",
        json!({ "turnId": turn_id, "sessionId": session_id }),
    )
    .await;
    assert_eq!(running_status["status"], json!("running"));
    assert_eq!(running_status["isSessionRunning"], json!(true));

    // Release the mock ACP agent and verify completion event + final status.
    mock_agent.gated_release.notify_waiters();

    let finished_event = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let raw = events_rx.recv().await.unwrap();
            let env: Value = serde_json::from_str(&raw).unwrap();
            if env["event"] == "peer-prompt-finished" && env["payload"]["turnId"] == turn_id {
                return env;
            }
        }
    })
    .await
    .expect("should emit peer-prompt-finished event");
    assert_eq!(finished_event["payload"]["status"], json!("completed"));
    assert!(finished_event["payload"]["error"].is_null());

    let done_status = rpc_post(
        &peer_url,
        &peer_token,
        &peer_dev,
        "get_prompt_turn_status",
        json!({ "turnId": turn_id, "sessionId": session_id }),
    )
    .await;
    assert_eq!(done_status["status"], json!("completed"));
    assert_eq!(done_status["assistantText"], json!("PART1 PART2_COMPLETE"));
    assert_eq!(done_status["isSessionRunning"], json!(false));
}

#[tokio::test]
async fn remote_followup_long_running_turn_exceeding_dispatch_timeout_and_ws_ping_pong() {
    let dir = TempDirGuard::new("helix-long-followup");
    let mock_agent = ControllableMockAgent::default();
    let (acp_ws_url, _mock_shutdown) = start_controllable_mock_acp_agent(mock_agent.clone()).await;
    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;

    let proxy_state = WsDropProxyState {
        upstream_url: peer_url.clone(),
        drop_after_first_delta: Arc::new(AtomicBool::new(false)),
        dropped_once: Arc::new(AtomicBool::new(false)),
        ws_dropped_notify: Arc::new(Notify::new()),
        send_ping_on_connect: true,
        pong_received: Arc::new(AtomicBool::new(false)),
        dispatch_prompt_calls: Arc::new(AtomicUsize::new(0)),
        status_poll_calls: Arc::new(AtomicUsize::new(0)),
        legacy_send_prompt_calls: Arc::new(AtomicUsize::new(0)),
    };
    let (proxy_url, _proxy_shutdown) = start_ws_drop_proxy(proxy_state.clone()).await;

    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;
    let session = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &proxy_url,
        &peer_token,
        &peer_dev,
        &dir.path().to_string_lossy(),
    )
    .await;

    // Turn 1 establishes remote_session_id.
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "bootstrap turn" }),
    )
    .await;
    let live_session = service::get_session(&local_state.db, session.id.clone())
        .await
        .unwrap();
    assert!(live_session.remote_session_id.is_some());

    // Turn 2 runs for ~900ms while dispatch_timeout is only 400ms (simulating a multi-minute turn
    // exceeding the old 180s HTTP request timeout).
    let timing = fast_test_timing();
    let db_bg = local_state.db.clone();
    let acp_bg = local_state.acp_manager.clone();
    let sink_bg = Some(local_state.event_sink.clone());
    let turn_handle = tokio::spawn(async move {
        send_remote_bound_prompt_with_timing(
            sink_bg,
            &db_bg,
            &acp_bg,
            live_session,
            "GATED_TURN long running work".to_string(),
            None,
            timing,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(5), mock_agent.gated_started.notified())
        .await
        .expect("gated follow-up turn should start");

    // Hold the turn open well past dispatch_timeout (400ms) and across multiple status polls (120ms).
    tokio::time::sleep(Duration::from_millis(850)).await;
    mock_agent.gated_release.notify_waiters();

    let cancelled = tokio::time::timeout(Duration::from_secs(5), turn_handle)
        .await
        .expect("long-running follow-up should complete cleanly")
        .unwrap()
        .expect("long-running follow-up must not fail with RPC timeout");
    assert!(!cancelled);

    assert_eq!(proxy_state.dispatch_prompt_calls.load(Ordering::SeqCst), 1);
    assert_eq!(proxy_state.legacy_send_prompt_calls.load(Ordering::SeqCst), 0);
    assert!(
        proxy_state.status_poll_calls.load(Ordering::SeqCst) >= 2,
        "expected periodic get_prompt_turn_status heartbeats during long turn"
    );
    assert!(
        proxy_state.pong_received.load(Ordering::SeqCst),
        "expected coordinator to reply to server WebSocket Ping with Pong"
    );

    let messages = service::list_messages_for_session(&local_state.db, session.id)
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "assistant" && m.content == "PART1 PART2_COMPLETE"),
        "expected full reply persisted; messages={:?}",
        messages
    );
}

#[tokio::test]
async fn remote_followup_survives_mid_turn_ws_drop_and_recovers_full_assistant_text() {
    let dir = TempDirGuard::new("helix-ws-drop-recovery");
    let mock_agent = ControllableMockAgent::default();
    *mock_agent.gated_second_chunk.lock().unwrap() = Some("RECOVERED_AFTER_WS_DROP".to_string());
    let (acp_ws_url, _mock_shutdown) = start_controllable_mock_acp_agent(mock_agent.clone()).await;
    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;

    let proxy_state = WsDropProxyState {
        upstream_url: peer_url.clone(),
        drop_after_first_delta: Arc::new(AtomicBool::new(true)),
        dropped_once: Arc::new(AtomicBool::new(false)),
        ws_dropped_notify: Arc::new(Notify::new()),
        send_ping_on_connect: false,
        pong_received: Arc::new(AtomicBool::new(false)),
        dispatch_prompt_calls: Arc::new(AtomicUsize::new(0)),
        status_poll_calls: Arc::new(AtomicUsize::new(0)),
        legacy_send_prompt_calls: Arc::new(AtomicUsize::new(0)),
    };
    let (proxy_url, _proxy_shutdown) = start_ws_drop_proxy(proxy_state.clone()).await;

    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;
    let session = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &proxy_url,
        &peer_token,
        &peer_dev,
        &dir.path().to_string_lossy(),
    )
    .await;

    // Turn 1 establishes remote_session_id.
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "init ws drop test" }),
    )
    .await;
    let live_session = service::get_session(&local_state.db, session.id.clone())
        .await
        .unwrap();

    let timing = fast_test_timing();
    let db_bg = local_state.db.clone();
    let acp_bg = local_state.acp_manager.clone();
    let sink_bg = Some(local_state.event_sink.clone());
    let turn_handle = tokio::spawn(async move {
        send_remote_bound_prompt_with_timing(
            sink_bg,
            &db_bg,
            &acp_bg,
            live_session,
            "GATED_TURN drop ws mid-flight".to_string(),
            None,
            timing,
        )
        .await
    });

    // Wait until proxy has forcefully severed the WebSocket right after forwarding "PART1 ".
    tokio::time::timeout(
        Duration::from_secs(5),
        proxy_state.ws_dropped_notify.notified(),
    )
    .await
    .expect("proxy should drop WS after first delta");

    // Complete the turn on the peer immediately while WS is disconnected!
    mock_agent.gated_release.notify_waiters();

    let cancelled = tokio::time::timeout(Duration::from_secs(5), turn_handle)
        .await
        .expect("follow-up should recover cleanly after WS drop")
        .unwrap()
        .expect("follow-up must not fail when WS drops mid-turn");
    assert!(!cancelled);

    let messages = service::list_messages_for_session(&local_state.db, session.id)
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "assistant" && m.content == "PART1 RECOVERED_AFTER_WS_DROP"),
        "expected full backfilled assistant text after WS drop; messages={:?}",
        messages
    );
}

#[tokio::test]
async fn remote_followup_reports_clean_error_when_peer_crashes_or_restarts_mid_turn() {
    // Subcase A: Peer genuinely disconnects/crashes mid-turn.
    {
        let dir = TempDirGuard::new("helix-peer-crash");
        let mock_agent = ControllableMockAgent::default();
        let (acp_ws_url, _mock_shutdown) =
            start_controllable_mock_acp_agent(mock_agent.clone()).await;
        let (peer_url, peer_token, peer_dev, _peer_state, peer_shutdown) =
            start_test_helix_server(Some(acp_ws_url)).await;
        let (local_url, local_token, local_dev, local_state, _local_shutdown) =
            start_test_helix_server(None).await;
        let session = setup_remote_bound_session(
            &local_state,
            &local_url,
            &local_token,
            &local_dev,
            &peer_url,
            &peer_token,
            &peer_dev,
            &dir.path().to_string_lossy(),
        )
        .await;

        rpc_post(
            &local_url,
            &local_token,
            &local_dev,
            "send_prompt",
            json!({ "sessionId": session.id, "content": "init crash test" }),
        )
        .await;
        let live_session = service::get_session(&local_state.db, session.id.clone())
            .await
            .unwrap();

        let timing = fast_test_timing();
        let db_bg = local_state.db.clone();
        let acp_bg = local_state.acp_manager.clone();
        let sink_bg = Some(local_state.event_sink.clone());
        let turn_handle = tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                sink_bg,
                &db_bg,
                &acp_bg,
                live_session,
                "GATED_TURN peer will crash".to_string(),
                None,
                timing,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), mock_agent.gated_started.notified())
            .await
            .expect("gated turn should start");

        // Kill the peer server while the turn is active.
        let _ = peer_shutdown.send(());

        let err = tokio::time::timeout(Duration::from_secs(5), turn_handle)
            .await
            .expect("coordinator should detect dead peer promptly")
            .unwrap()
            .expect_err("dead peer must return a clear error");
        assert!(
            err.contains("Lost connection to worker"),
            "unexpected error message for crashed peer: {}",
            err
        );
    }

    // Subcase B: Peer restarts mid-turn (responds to status poll with status="unknown", isSessionRunning=false).
    {
        let dir = TempDirGuard::new("helix-peer-restart");
        let mock_agent = ControllableMockAgent::default();
        let (acp_ws_url, _mock_shutdown) =
            start_controllable_mock_acp_agent(mock_agent.clone()).await;
        let (peer_url, peer_token, peer_dev, peer_state, _peer_shutdown) =
            start_test_helix_server(Some(acp_ws_url)).await;
        let (local_url, local_token, local_dev, local_state, _local_shutdown) =
            start_test_helix_server(None).await;
        let session = setup_remote_bound_session(
            &local_state,
            &local_url,
            &local_token,
            &local_dev,
            &peer_url,
            &peer_token,
            &peer_dev,
            &dir.path().to_string_lossy(),
        )
        .await;

        rpc_post(
            &local_url,
            &local_token,
            &local_dev,
            "send_prompt",
            json!({ "sessionId": session.id, "content": "init restart test" }),
        )
        .await;
        let live_session = service::get_session(&local_state.db, session.id.clone())
            .await
            .unwrap();

        let timing = fast_test_timing();
        let db_bg = local_state.db.clone();
        let acp_bg = local_state.acp_manager.clone();
        let sink_bg = Some(local_state.event_sink.clone());
        let turn_handle = tokio::spawn(async move {
            send_remote_bound_prompt_with_timing(
                sink_bg,
                &db_bg,
                &acp_bg,
                live_session,
                "GATED_TURN peer will restart".to_string(),
                None,
                timing,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), mock_agent.gated_started.notified())
            .await
            .expect("gated turn should start");

        // Simulate a peer restart clearing in-memory active_turns and prompt_turns.
        peer_state.prompt_turns.lock().await.clear();
        peer_state.acp_manager.active_turns.lock().unwrap().clear();

        let err = tokio::time::timeout(Duration::from_secs(5), turn_handle)
            .await
            .expect("coordinator should detect restarted peer promptly")
            .unwrap()
            .expect_err("restarted peer must report lost turn error");
        assert!(
            err.contains("lost active prompt turn"),
            "unexpected error message for restarted peer: {}",
            err
        );

        // Release mock agent so background tasks clean up.
        mock_agent.gated_release.notify_waiters();
    }
}

#[tokio::test]
async fn remote_followup_propagates_remote_acp_failure_cleanly() {
    let dir = TempDirGuard::new("helix-peer-acp-err");
    let mock_agent = ControllableMockAgent::default();
    let (acp_ws_url, _mock_shutdown) = start_controllable_mock_acp_agent(mock_agent.clone()).await;
    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;
    let session = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &peer_url,
        &peer_token,
        &peer_dev,
        &dir.path().to_string_lossy(),
    )
    .await;

    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "init err test" }),
    )
    .await;
    let live_session = service::get_session(&local_state.db, session.id.clone())
        .await
        .unwrap();

    let err = send_remote_bound_prompt_with_timing(
        Some(local_state.event_sink.clone()),
        &local_state.db,
        &local_state.acp_manager,
        live_session,
        "FAIL_TURN boom".to_string(),
        None,
        fast_test_timing(),
    )
    .await
    .expect_err("remote ACP failure should propagate as Err");
    assert!(
        err.contains("Simulated remote ACP execution error"),
        "expected ACP error detail, got: {}",
        err
    );
}

#[derive(Clone)]
struct LegacyPeerMockState {
    events_tx: broadcast::Sender<String>,
    is_running: Arc<AtomicBool>,
    drop_http_mid_turn: Arc<AtomicBool>,
    dispatch_prompt_attempts: Arc<AtomicUsize>,
    legacy_send_prompt_attempts: Arc<AtomicUsize>,
}

async fn start_legacy_peer_mock(state: LegacyPeerMockState) -> (String, oneshot::Sender<()>) {
    let app = Router::new()
        .route("/api/health", get(|| async { Json(json!({ "status": "ok" })) }))
        .route(
            "/api/auth/ws-ticket",
            post(|| async { Json(json!({ "ticket": "legacy-ticket" })) }),
        )
        .route("/api/events", get(legacy_ws_handler))
        .route("/api/rpc/{command}", post(legacy_rpc_handler))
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
    (format!("http://127.0.0.1:{}", addr.port()), tx)
}

async fn legacy_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<LegacyPeerMockState>,
) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        let mut rx = state.events_tx.subscribe();
        while let Ok(msg) = rx.recv().await {
            if socket.send(AxumWsMessage::Text(msg.into())).await.is_err() {
                break;
            }
        }
    })
}

async fn legacy_rpc_handler(
    State(state): State<LegacyPeerMockState>,
    axum::extract::Path(command): axum::extract::Path<String>,
    Json(body): Json<Value>,
) -> Response {
    match command.as_str() {
        "get_session" => Json(json!({ "id": "legacy-remote-sid", "title": "Legacy" })).into_response(),
        "dispatch_prompt" => {
            state
                .dispatch_prompt_attempts
                .fetch_add(1, Ordering::SeqCst);
            // Older helix-server returns 400 Bad Request with "Unknown RPC command: dispatch_prompt".
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Unknown RPC command: dispatch_prompt" })),
            )
                .into_response()
        }
        "get_session_live_state" => Json(json!({
            "sessionId": "legacy-remote-sid",
            "isRunning": state.is_running.load(Ordering::SeqCst),
        }))
        .into_response(),
        "send_prompt" => {
            state
                .legacy_send_prompt_attempts
                .fetch_add(1, Ordering::SeqCst);
            let sid = body["sessionId"]
                .as_str()
                .unwrap_or("legacy-remote-sid")
                .to_string();
            let drop_http = state.drop_http_mid_turn.load(Ordering::SeqCst);
            state.is_running.store(true, Ordering::SeqCst);

            let tx = state.events_tx.clone();
            let running_flag = Arc::clone(&state.is_running);

            if drop_http {
                // Simulate a middlebox/proxy severing the idle HTTP POST response mid-turn
                // while the older peer continues streaming and finishes cleanly over WS!
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    let _ = tx.send(
                        json!({
                            "event": "prompt-update",
                            "payload": {
                                "session_id": sid,
                                "type": "delta",
                                "delta": "LEGACY_SURVIVED_HTTP_DROP",
                            }
                        })
                        .to_string(),
                    );
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    running_flag.store(false, Ordering::SeqCst);
                    let _ = tx.send(
                        json!({
                            "event": "prompt-update",
                            "payload": {
                                "session_id": sid,
                                "type": "stop",
                            }
                        })
                        .to_string(),
                    );
                });
                // Return a streaming body that terminates with an IO error after headers? Even simpler:
                // wait briefly then return a truncated body or malformed connection — or drop the response
                // stream via Body::from_stream that yields Err so reqwest hits a transport error!
                let err_stream = futures::stream::once(async {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    Err::<axum::body::Bytes, std::io::Error>(std::io::Error::new(
                        std::io::ErrorKind::ConnectionReset,
                        "simulated middlebox reset",
                    ))
                });
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "application/json")
                    .header("content-length", "128")
                    .body(Body::from_stream(err_stream))
                    .unwrap()
            } else {
                // Hold the legacy HTTP request open longer than `dispatch_timeout` (400ms) to prove
                // legacy send_prompt fallback has no short total request timeout!
                tokio::time::sleep(Duration::from_millis(650)).await;
                let _ = tx.send(
                    json!({
                        "event": "prompt-update",
                        "payload": {
                            "session_id": sid,
                            "type": "delta",
                            "delta": "LEGACY_SLOW_OK",
                        }
                    })
                    .to_string(),
                );
                running_flag.store(false, Ordering::SeqCst);
                let _ = tx.send(
                    json!({
                        "event": "prompt-update",
                        "payload": {
                            "session_id": sid,
                            "type": "stop",
                        }
                    })
                    .to_string(),
                );
                Json(Value::Null).into_response()
            }
        }
        other => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("Unknown RPC command: {}", other) })),
        )
            .into_response(),
    }
}

#[tokio::test]
async fn remote_followup_falls_back_to_legacy_send_prompt_and_survives_mid_turn_http_drop() {
    let dir = TempDirGuard::new("helix-legacy-fallback");
    let (events_tx, _) = broadcast::channel(64);
    let legacy_state = LegacyPeerMockState {
        events_tx,
        is_running: Arc::new(AtomicBool::new(false)),
        drop_http_mid_turn: Arc::new(AtomicBool::new(false)),
        dispatch_prompt_attempts: Arc::new(AtomicUsize::new(0)),
        legacy_send_prompt_attempts: Arc::new(AtomicUsize::new(0)),
    };
    let (legacy_url, _legacy_shutdown) = start_legacy_peer_mock(legacy_state.clone()).await;

    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;
    let session = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &legacy_url,
        "legacy-token",
        "legacy-dev",
        &dir.path().to_string_lossy(),
    )
    .await;

    // Bind an existing remote_session_id so send_followup_to_live_remote_session runs directly.
    sqlx::query("UPDATE sessions SET remote_session_id = ? WHERE id = ?")
        .bind("legacy-remote-sid")
        .bind(&session.id)
        .execute(&local_state.db)
        .await
        .unwrap();
    let live_session = service::get_session(&local_state.db, session.id.clone())
        .await
        .unwrap();

    // Case 1: Legacy peer rejects dispatch_prompt (400 Unknown RPC command) -> coordinator falls back
    // to send_prompt without a short timeout and completes a slow turn (> dispatch_timeout).
    let cancelled = send_remote_bound_prompt_with_timing(
        Some(local_state.event_sink.clone()),
        &local_state.db,
        &local_state.acp_manager,
        live_session.clone(),
        "slow legacy turn".to_string(),
        None,
        fast_test_timing(),
    )
    .await
    .expect("legacy fallback slow turn should succeed");
    assert!(!cancelled);
    assert_eq!(legacy_state.dispatch_prompt_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(legacy_state.legacy_send_prompt_attempts.load(Ordering::SeqCst), 1);

    let msgs1 = service::list_messages_for_session(&local_state.db, session.id.clone())
        .await
        .unwrap();
    assert!(
        msgs1
            .iter()
            .any(|m| m.role == "assistant" && m.content == "LEGACY_SLOW_OK"),
        "expected LEGACY_SLOW_OK in {:?}",
        msgs1
    );

    // Case 2: Legacy peer's HTTP connection drops mid-turn while remote turn is still running ->
    // coordinator checks get_session_live_state, continues streaming on WS, and completes cleanly!
    legacy_state.drop_http_mid_turn.store(true, Ordering::SeqCst);
    let cancelled2 = send_remote_bound_prompt_with_timing(
        Some(local_state.event_sink.clone()),
        &local_state.db,
        &local_state.acp_manager,
        live_session,
        "legacy turn with dropped http".to_string(),
        None,
        fast_test_timing(),
    )
    .await
    .expect("legacy turn should survive mid-turn HTTP reset while peer session is still running");
    assert!(!cancelled2);

    let msgs2 = service::list_messages_for_session(&local_state.db, session.id)
        .await
        .unwrap();
    assert!(
        msgs2
            .iter()
            .any(|m| m.role == "assistant" && m.content == "LEGACY_SURVIVED_HTTP_DROP"),
        "expected LEGACY_SURVIVED_HTTP_DROP in {:?}",
        msgs2
    );
}
