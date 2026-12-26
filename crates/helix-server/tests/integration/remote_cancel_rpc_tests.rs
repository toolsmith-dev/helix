use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::{Request, State, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use futures::StreamExt;
use helix_core::db::init_memory_db;
use helix_core::models::{Session, REMOTE_SYNC_MODE_EXISTING_PATH};
use helix_core::service;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::{Notify, oneshot};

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

#[derive(Clone, Default)]
struct CancellableMockAgentState {
    observed_prompts: Arc<Mutex<Vec<String>>>,
    cancel_count: Arc<AtomicUsize>,
    slow_turn_started: Arc<Notify>,
}

async fn start_cancellable_mock_acp_agent(
    state: CancellableMockAgentState,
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
    State(state): State<CancellableMockAgentState>,
) -> Response {
    ws.on_upgrade(move |socket| handle_cancellable_mock_acp_ws(socket, state))
}

async fn handle_cancellable_mock_acp_ws(mut socket: WebSocket, state: CancellableMockAgentState) {
    let mut active_slow_prompt: Option<(Value, String)> = None;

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
                state
                    .observed_prompts
                    .lock()
                    .unwrap()
                    .push(prompt_text.clone());

                if prompt_text.contains("SLOW_TURN") {
                    let notif = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "working..." }
                            }
                        }
                    });
                    let _ = socket.send(AxumWsMessage::Text(notif.to_string().into())).await;
                    if let Some(req_id) = id {
                        active_slow_prompt = Some((req_id, sid));
                    }
                    state.slow_turn_started.notify_one();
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
                    let _ = socket.send(AxumWsMessage::Text(notif.to_string().into())).await;

                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "end_turn" }
                    });
                    let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
                }
            }
            "session/cancel" => {
                state.cancel_count.fetch_add(1, Ordering::SeqCst);
                if let Some((req_id, _sid)) = active_slow_prompt.take() {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "stopReason": "cancelled" }
                    });
                    let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
                }
                if let Some(req_id) = id {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {}
                    });
                    let _ = socket.send(AxumWsMessage::Text(resp.to_string().into())).await;
                }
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
            "deviceName": "Test Client"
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
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, command))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", device_id)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let val = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, val)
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
        "RPC '{}' failed with {}: {}",
        command,
        status,
        val
    );
    val
}

#[derive(Clone)]
struct FaultProxyState {
    upstream_url: String,
    fail_cancel_attempts: Arc<AtomicUsize>,
    cancel_calls_seen: Arc<AtomicUsize>,
    delay_get_session_notify: Option<Arc<Notify>>,
    get_session_entered: Option<Arc<Notify>>,
}

async fn start_fault_proxy(state: FaultProxyState) -> (String, oneshot::Sender<()>) {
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
    State(state): State<FaultProxyState>,
) -> Response {
    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/api/events");
    let upstream_ws_url = format!(
        "{}{}",
        state.upstream_url.replacen("http://", "ws://", 1),
        path_and_query
    );
    ws.on_upgrade(move |client_ws| async move {
        let Ok((upstream_ws, _)) = tokio_tungstenite::connect_async(&upstream_ws_url).await else {
            return;
        };
        let (mut client_tx, mut client_rx) = client_ws.split();
        let (mut up_tx, mut up_rx) = upstream_ws.split();

        let c2u = tokio::spawn(async move {
            while let Some(Ok(msg)) = client_rx.next().await {
                if let AxumWsMessage::Text(t) = msg {
                    if futures::SinkExt::send(
                        &mut up_tx,
                        tokio_tungstenite::tungstenite::Message::Text(t.to_string().into()),
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                }
            }
        });
        let u2c = tokio::spawn(async move {
            while let Some(Ok(msg)) = up_rx.next().await {
                if let tokio_tungstenite::tungstenite::Message::Text(t) = msg {
                    if futures::SinkExt::send(
                        &mut client_tx,
                        AxumWsMessage::Text(t.to_string().into()),
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                }
            }
        });
        let _ = tokio::join!(c2u, u2c);
    })
}

async fn proxy_http_handler(State(state): State<FaultProxyState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let headers = req.headers().clone();

    if path == "/api/rpc/cancel_prompt" {
        let call_num = state.cancel_calls_seen.fetch_add(1, Ordering::SeqCst) + 1;
        let fail_limit = state.fail_cancel_attempts.load(Ordering::SeqCst);
        if call_num <= fail_limit {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": format!("injected cancel failure #{}", call_num) })),
            )
                .into_response();
        }
    }

    if path == "/api/rpc/get_session" {
        if let Some(ref entered) = state.get_session_entered {
            entered.notify_one();
        }
        if let Some(ref gate) = state.delay_get_session_notify {
            gate.notified().await;
        }
    }

    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let url = format!("{}{}", state.upstream_url, path_and_query);
    let body_bytes = axum::body::to_bytes(req.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap_or_default();

    let client = reqwest::Client::new();
    let mut out_req = client.request(method, &url).body(body_bytes);
    for (name, value) in &headers {
        if name.as_str().eq_ignore_ascii_case("host")
            || name.as_str().eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        out_req = out_req.header(name, value);
    }

    match out_req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let resp_headers = resp.headers().clone();
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut builder = Response::builder().status(status);
            for (k, v) in &resp_headers {
                if k.as_str().eq_ignore_ascii_case("transfer-encoding")
                    || k.as_str().eq_ignore_ascii_case("content-length")
                {
                    continue;
                }
                builder = builder.header(k, v);
            }
            builder.body(Body::from(bytes)).unwrap()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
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
) -> (String, Session) {
    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Peer Cancel Box".to_string(),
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
            "name": "Cancel Test Proj",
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
            "title": "Remote Cancel Chat",
            "workerNodeId": node.id,
            "remoteWorkingDir": remote_dir,
            "remoteSyncMode": REMOTE_SYNC_MODE_EXISTING_PATH,
        }),
    )
    .await;
    let session: Session = serde_json::from_value(session_val).unwrap();
    (node.id, session)
}

#[tokio::test]
async fn remote_bound_followup_stop_cancels_active_turn_and_unblocks_queued_followup() {
    let remote_dir = TempDirGuard::new("helix-cancel-followup");
    let mock_state = CancellableMockAgentState::default();
    let (acp_ws_url, _mock_shutdown) = start_cancellable_mock_acp_agent(mock_state.clone()).await;

    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let (_node_id, session) = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &peer_url,
        &peer_token,
        &peer_dev,
        &remote_dir.path().to_string_lossy(),
    )
    .await;

    // Turn 1: fast prompt establishes live remote_session_id
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "init turn" }),
    )
    .await;
    let updated = service::get_session(&local_state.db, session.id.clone())
        .await
        .unwrap();
    let remote_sid = updated
        .remote_session_id
        .clone()
        .expect("remote_session_id should be persisted after Turn 1");

    // Turn 2: slow follow-up turn on live remote session
    let local_url_bg = local_url.clone();
    let local_token_bg = local_token.clone();
    let local_dev_bg = local_dev.clone();
    let sid_bg = session.id.clone();
    let slow_handle = tokio::spawn(async move {
        rpc_post_raw(
            &local_url_bg,
            &local_token_bg,
            &local_dev_bg,
            "send_prompt",
            json!({ "sessionId": sid_bg, "content": "SLOW_TURN please wait" }),
        )
        .await
    });

    // Wait until the remote ACP agent has started the slow turn
    tokio::time::timeout(Duration::from_secs(10), mock_state.slow_turn_started.notified())
        .await
        .expect("slow turn should start on mock ACP agent");

    // Simulate Stop (#36) / Send now (#34) cancellation
    let (cancel_status, cancel_body) = rpc_post_raw(
        &local_url,
        &local_token,
        &local_dev,
        "cancel_prompt",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(
        cancel_status.is_success(),
        "cancel_prompt should succeed, got {}: {}",
        cancel_status,
        cancel_body
    );

    let (slow_status, slow_body) = tokio::time::timeout(Duration::from_secs(10), slow_handle)
        .await
        .expect("slow remote turn should terminate promptly after cancel_prompt")
        .unwrap();
    assert!(
        slow_status.is_success(),
        "cancelled turn should exit cleanly, got {}: {}",
        slow_status,
        slow_body
    );
    assert!(
        mock_state.cancel_count.load(Ordering::SeqCst) >= 1,
        "mock ACP agent should have received session/cancel"
    );
    assert!(
        !local_state
            .acp_manager
            .active_turns
            .lock()
            .unwrap()
            .contains_key(&session.id),
        "active_turns should be cleared after cancel"
    );

    // Turn 3: queued "Send now" follow-up immediately runs on the same live remote session
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "QUEUED_SEND_NOW" }),
    )
    .await;

    let messages = service::list_messages_for_session(&local_state.db, session.id.clone())
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "assistant" && m.content.contains("MOCK_REPLY:QUEUED_SEND_NOW")),
        "queued follow-up should complete after cancelling previous turn; messages={:?}",
        messages
    );
    let after = service::get_session(&local_state.db, session.id)
        .await
        .unwrap();
    assert_eq!(after.remote_session_id.as_deref(), Some(remote_sid.as_str()));
}

#[tokio::test]
async fn remote_bound_repeated_stop_retries_and_propagates_cancel_rpc_error() {
    let remote_dir = TempDirGuard::new("helix-cancel-retry");
    let mock_state = CancellableMockAgentState::default();
    let (acp_ws_url, _mock_shutdown) = start_cancellable_mock_acp_agent(mock_state.clone()).await;

    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;

    // Proxy fails the first 2 cancel_prompt calls (Stop click #1 + its 1 automatic retry),
    // then allows Stop click #2 through to the real peer.
    let cancel_calls_seen = Arc::new(AtomicUsize::new(0));
    let (proxy_url, _proxy_shutdown) = start_fault_proxy(FaultProxyState {
        upstream_url: peer_url.clone(),
        fail_cancel_attempts: Arc::new(AtomicUsize::new(2)),
        cancel_calls_seen: Arc::clone(&cancel_calls_seen),
        delay_get_session_notify: None,
        get_session_entered: None,
    })
    .await;

    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let (_node_id, session) = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &proxy_url,
        &peer_token,
        &peer_dev,
        &remote_dir.path().to_string_lossy(),
    )
    .await;

    // Turn 1: establish live remote_session_id
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "bootstrap" }),
    )
    .await;

    // Turn 2: slow follow-up turn
    let local_url_bg = local_url.clone();
    let local_token_bg = local_token.clone();
    let local_dev_bg = local_dev.clone();
    let sid_bg = session.id.clone();
    let slow_handle = tokio::spawn(async move {
        rpc_post_raw(
            &local_url_bg,
            &local_token_bg,
            &local_dev_bg,
            "send_prompt",
            json!({ "sessionId": sid_bg, "content": "SLOW_TURN retry test" }),
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(10), mock_state.slow_turn_started.notified())
        .await
        .expect("slow turn should start");

    // Stop click #1: fails after retry and MUST surface an error (not silent Ok(()))
    let (err_status, err_body) = rpc_post_raw(
        &local_url,
        &local_token,
        &local_dev,
        "cancel_prompt",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(
        !err_status.is_success(),
        "first Stop click must return error when peer cancel fails, got {}: {}",
        err_status,
        err_body
    );
    assert!(
        err_body.to_string().contains("injected cancel failure"),
        "expected injected error detail, got: {}",
        err_body
    );
    assert_eq!(
        cancel_calls_seen.load(Ordering::SeqCst),
        2,
        "expected initial attempt + 1 automatic retry"
    );

    // Stop click #2: must re-send remote cancel (NOT ignored by one-shot watch guard) and succeed!
    let (ok_status, ok_body) = rpc_post_raw(
        &local_url,
        &local_token,
        &local_dev,
        "cancel_prompt",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(
        ok_status.is_success(),
        "second Stop click should succeed, got {}: {}",
        ok_status,
        ok_body
    );
    assert_eq!(cancel_calls_seen.load(Ordering::SeqCst), 3);

    let (slow_status, slow_body) = tokio::time::timeout(Duration::from_secs(10), slow_handle)
        .await
        .expect("slow turn should terminate after second Stop click")
        .unwrap();
    assert!(
        slow_status.is_success(),
        "cancelled turn should exit cleanly, got {}: {}",
        slow_status,
        slow_body
    );
}

#[tokio::test]
async fn remote_bound_pre_loop_cancel_aborts_turn_before_peer_dispatch() {
    let remote_dir = TempDirGuard::new("helix-cancel-preloop");
    let mock_state = CancellableMockAgentState::default();
    let (acp_ws_url, _mock_shutdown) = start_cancellable_mock_acp_agent(mock_state.clone()).await;

    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;

    let get_session_entered = Arc::new(Notify::new());
    let delay_get_session_notify = Arc::new(Notify::new());
    let (proxy_url, _proxy_shutdown) = start_fault_proxy(FaultProxyState {
        upstream_url: peer_url.clone(),
        fail_cancel_attempts: Arc::new(AtomicUsize::new(0)),
        cancel_calls_seen: Arc::new(AtomicUsize::new(0)),
        delay_get_session_notify: Some(Arc::clone(&delay_get_session_notify)),
        get_session_entered: Some(Arc::clone(&get_session_entered)),
    })
    .await;

    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let (_node_id, session) = setup_remote_bound_session(
        &local_state,
        &local_url,
        &local_token,
        &local_dev,
        &proxy_url,
        &peer_token,
        &peer_dev,
        &remote_dir.path().to_string_lossy(),
    )
    .await;

    // Turn 1: initial dispatch (does not call get_session) establishes remote_session_id
    rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "send_prompt",
        json!({ "sessionId": session.id, "content": "first turn" }),
    )
    .await;
    let prompt_count_after_turn1 = mock_state.observed_prompts.lock().unwrap().len();

    // Turn 2: blocks inside pre-loop `get_session` check
    let local_url_bg = local_url.clone();
    let local_token_bg = local_token.clone();
    let local_dev_bg = local_dev.clone();
    let sid_bg = session.id.clone();
    let turn2_handle = tokio::spawn(async move {
        rpc_post_raw(
            &local_url_bg,
            &local_token_bg,
            &local_dev_bg,
            "send_prompt",
            json!({ "sessionId": sid_bg, "content": "PRELOOP_CANCELLED_PROMPT" }),
        )
        .await
    });

    // Wait until Turn 2 is paused inside pre-loop setup (before select! loop)
    tokio::time::timeout(Duration::from_secs(10), get_session_entered.notified())
        .await
        .expect("Turn 2 should reach pre-loop get_session check");

    // Cancel BEFORE Turn 2 enters the select! loop
    let (cancel_status, cancel_body) = rpc_post_raw(
        &local_url,
        &local_token,
        &local_dev,
        "cancel_prompt",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert!(
        cancel_status.is_success(),
        "pre-loop cancel_prompt should succeed, got {}: {}",
        cancel_status,
        cancel_body
    );

    // Turn 2 must abort immediately WITHOUT waiting for get_session to unblock!
    let (turn2_status, turn2_body) = tokio::time::timeout(Duration::from_secs(5), turn2_handle)
        .await
        .expect("pre-loop cancelled turn should terminate immediately")
        .unwrap();
    assert!(
        turn2_status.is_success(),
        "pre-loop cancelled turn should exit cleanly, got {}: {}",
        turn2_status,
        turn2_body
    );

    // Release proxy barrier for clean shutdown
    delay_get_session_notify.notify_waiters();

    // Confirm Turn 2 was never dispatched to the remote ACP agent
    assert_eq!(
        mock_state.observed_prompts.lock().unwrap().len(),
        prompt_count_after_turn1,
        "pre-loop cancelled prompt must not be dispatched to peer ACP agent"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delegated_remote_task_cancel_prompt_cancels_active_worker_turn() {
    let remote_dir = TempDirGuard::new("helix-cancel-delegate");
    let mock_state = CancellableMockAgentState::default();
    let (acp_ws_url, _mock_shutdown) = start_cancellable_mock_acp_agent(mock_state.clone()).await;

    let (peer_url, peer_token, peer_dev, _peer_state, _peer_shutdown) =
        start_test_helix_server(Some(acp_ws_url)).await;
    let (local_url, local_token, local_dev, local_state, _local_shutdown) =
        start_test_helix_server(None).await;

    let node = create_worker_node(
        &local_state.db,
        &local_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Delegate Cancel Box".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.clone()),
            device_id: Some(peer_dev.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project_val = rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "create_project",
        json!({
            "name": "Delegate Cancel Proj",
            "description": "",
            "instructions": "",
            "workingDir": remote_dir.path().to_string_lossy(),
        }),
    )
    .await;
    let project_id = project_val["id"].as_str().unwrap().to_string();

    let parent_val = rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Parent Chat",
        }),
    )
    .await;
    let parent_sid = parent_val["id"].as_str().unwrap().to_string();

    let delegated = rpc_post(
        &local_url,
        &local_token,
        &local_dev,
        "delegate_remote_task",
        json!({
            "input": {
                "parentSessionId": parent_sid,
                "targetNodeId": node.id,
                "prompt": "SLOW_TURN delegated task",
                "useWorktree": false,
                "detach": true,
            }
        }),
    )
    .await;
    let child_sid = delegated["sessionId"].as_str().unwrap().to_string();

    tokio::time::timeout(Duration::from_secs(10), mock_state.slow_turn_started.notified())
        .await
        .expect("delegated slow turn should start on mock ACP agent");

    // Cancel the delegated child session via standard `cancel_prompt` RPC
    let (cancel_status, cancel_body) = rpc_post_raw(
        &local_url,
        &local_token,
        &local_dev,
        "cancel_prompt",
        json!({ "sessionId": child_sid }),
    )
    .await;
    assert!(
        cancel_status.is_success(),
        "cancel_prompt on delegated child session should succeed, got {}: {}",
        cancel_status,
        cancel_body
    );

    // Wait for delegated active turn to clear cleanly
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let still_active = local_state
            .acp_manager
            .active_turns
            .lock()
            .unwrap()
            .contains_key(&child_sid);
        if !still_active {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "delegated child session active turn did not clear after cancel_prompt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
