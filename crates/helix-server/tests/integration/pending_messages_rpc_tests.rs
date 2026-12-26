use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use futures::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Notify};
use tokio_tungstenite::connect_async;

use helix_core::db::init_memory_db;
use helix_core::pending_messages::PENDING_MESSAGES_UPDATED_EVENT;
use helix_core::service;
use helix_server::{build_router, ServerState};

fn unique_id() -> String {
    static COUNTER: AtomicUsize = AtomicUsize::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("pm-rpc-{}", n)
}

async fn start_server_with_state(state: Arc<ServerState>) -> String {
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    format!("http://{}", addr)
}

async fn pair_device(base_url: &str, state: &ServerState, device_id: &str) -> String {
    let client = reqwest::Client::new();
    let code = state.auth.generate_pairing_code().await.code;
    let resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": device_id,
            "deviceName": device_id,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    resp["token"].as_str().unwrap().to_string()
}

async fn rpc_call(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    device_id: &str,
    command: &str,
    body: Value,
) -> (StatusCode, Value) {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, command))
        .header("authorization", format!("Bearer {}", token))
        .header("x-helix-device-id", device_id)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let val: Value = resp.json().await.unwrap();
    (status, val)
}

async fn next_matching_ws_event<S, E>(
    stream: &mut S,
    expected_event: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value
where
    S: futures::Stream<Item = Result<tokio_tungstenite::tungstenite::Message, E>> + Unpin,
    E: std::fmt::Debug,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for ws event '{}'",
            expected_event
        );
        let msg = tokio::time::timeout(remaining, stream.next())
            .await
            .expect("timed out waiting for ws frame")
            .expect("ws stream ended unexpectedly")
            .expect("ws frame error");
        let Ok(text) = msg.to_text() else {
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if frame.get("event").and_then(|v| v.as_str()) == Some(expected_event) {
            let payload = frame.get("payload").cloned().unwrap_or(Value::Null);
            if predicate(&payload) {
                return payload;
            }
        }
    }
}

#[derive(Clone, Default)]
struct MockAcpState {
    observed_prompts: Arc<Mutex<Vec<String>>>,
    cancel_count: Arc<AtomicUsize>,
    slow_turn_started: Arc<Notify>,
}

async fn start_mock_acp_agent(state: MockAcpState) -> (String, oneshot::Sender<()>) {
    let app = Router::new()
        .route("/acp", get(mock_acp_ws_handler))
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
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
    State(state): State<MockAcpState>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_acp_ws(socket, state))
}

async fn handle_mock_acp_ws(mut socket: WebSocket, state: MockAcpState) {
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
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn pending_messages_rpc_crud_and_websocket_event_forwarding() {
    let mock_state = MockAcpState::default();
    let (ws_acp_url, _agent_shutdown) = start_mock_acp_agent(mock_state.clone()).await;

    let db = init_memory_db().await.unwrap();
    let conn = service::create_agent_connection(
        &db,
        "Mock WS ACP CRUD".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_acp_url }).to_string(),
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(
        &db,
        None,
        "Pending RPC CRUD Session".to_string(),
        Some(conn.id.clone()),
    )
    .await
    .unwrap();

    let state = ServerState::new(db);
    let base_url = start_server_with_state(state.clone()).await;

    let device_id = "pm-client-1";
    let token = pair_device(&base_url, &state, device_id).await;
    let client = reqwest::Client::new();

    let ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        base_url.replace("http://", "ws://"),
        token,
        device_id
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    let session_id = session.id.as_str();

    // 1. Initial state is empty
    let (status, initial) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "get_pending_messages",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["items"].as_array().unwrap().len(), 0);
    assert_eq!(initial["paused"], false);
    assert!(initial["priorityId"].is_null());

    // Start a slow turn so the session is busy and enqueued items stay queued
    let slow_client = client.clone();
    let slow_base = base_url.clone();
    let slow_token = token.clone();
    let slow_sid = session.id.clone();
    let slow_handle = tokio::spawn(async move {
        rpc_call(
            &slow_client,
            &slow_base,
            &slow_token,
            device_id,
            "send_prompt",
            json!({
                "sessionId": slow_sid,
                "content": "SLOW_TURN_CRUD"
            }),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), mock_state.slow_turn_started.notified())
        .await
        .expect("timed out waiting for slow turn to start");

    // 2. Enqueue a pending message
    let (status, enqueued) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "enqueue_pending_message",
        json!({
            "sessionId": session_id,
            "input": {
                "text": "Follow-up task",
                "persistedUserContent": "Follow-up task",
                "promptText": "Follow-up task with context",
                "quotedSnippets": ["let x = 1;"]
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let items = enqueued["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    let msg_id = items[0]["id"].as_str().unwrap().to_string();
    assert_eq!(items[0]["text"], "Follow-up task");
    assert_eq!(items[0]["quotedSnippets"][0], "let x = 1;");

    let ws_enqueue_payload =
        next_matching_ws_event(&mut ws, PENDING_MESSAGES_UPDATED_EVENT, |p| {
            p["sessionId"] == session_id
                && p["items"].as_array().map(|a| a.len()) == Some(1)
        })
        .await;
    assert_eq!(ws_enqueue_payload["items"][0]["id"], msg_id);
    assert_eq!(ws_enqueue_payload["dispatched"], false);

    // 3. Pause the non-empty queue and verify WS event
    let (status, paused_state) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "set_pending_queue_paused",
        json!({ "sessionId": session_id, "paused": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused_state["paused"], true);

    let ws_pause_payload = next_matching_ws_event(&mut ws, PENDING_MESSAGES_UPDATED_EVENT, |p| {
        p["sessionId"] == session_id && p["paused"] == true
    })
    .await;
    assert_eq!(ws_pause_payload["dispatched"], false);

    // 4. get_pending_messages reflects the queued & paused item
    let (status, fetched) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "get_pending_messages",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["items"].as_array().unwrap().len(), 1);
    assert_eq!(fetched["items"][0]["id"], msg_id);
    assert_eq!(fetched["paused"], true);

    // 5. remove_pending_message removes it and broadcasts WS update
    let (status, after_remove) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "remove_pending_message",
        json!({ "sessionId": session_id, "messageId": msg_id }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_remove["items"].as_array().unwrap().len(), 0);
    assert_eq!(after_remove["paused"], false);

    let ws_remove_payload = next_matching_ws_event(&mut ws, PENDING_MESSAGES_UPDATED_EVENT, |p| {
        p["sessionId"] == session_id && p["items"].as_array().map(|a| a.len()) == Some(0)
    })
    .await;
    assert_eq!(ws_remove_payload["dispatched"], false);

    // 6. Missing input returns 400
    let (status, err_body) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "enqueue_pending_message",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(err_body["error"]
        .as_str()
        .unwrap_or("")
        .contains("Missing 'input'"));

    // Clean up active slow turn
    let (cancel_status, _) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "cancel_prompt",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(cancel_status, StatusCode::OK);
    let _ = tokio::time::timeout(Duration::from_secs(5), slow_handle)
        .await
        .expect("slow turn did not finish");
}

#[tokio::test]
async fn pending_messages_rpc_send_now_and_auto_drain_broadcast_ws_events() {
    let mock_state = MockAcpState::default();
    let (ws_acp_url, _agent_shutdown) = start_mock_acp_agent(mock_state.clone()).await;

    let db = init_memory_db().await.unwrap();
    let conn = service::create_agent_connection(
        &db,
        "Mock WS ACP".to_string(),
        "websocket".to_string(),
        json!({ "url": ws_acp_url }).to_string(),
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(
        &db,
        None,
        "Pending RPC Drain Session".to_string(),
        Some(conn.id.clone()),
    )
    .await
    .unwrap();

    let state = ServerState::new(db.clone());
    let base_url = start_server_with_state(state.clone()).await;

    let device_id = "pm-client-drain";
    let token = pair_device(&base_url, &state, device_id).await;
    let client = reqwest::Client::new();

    let ws_url = format!(
        "{}/api/events?token={}&deviceId={}",
        base_url.replace("http://", "ws://"),
        token,
        device_id
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // Start a slow turn over HTTP RPC
    let slow_client = client.clone();
    let slow_base = base_url.clone();
    let slow_token = token.clone();
    let slow_sid = session.id.clone();
    let slow_handle = tokio::spawn(async move {
        rpc_call(
            &slow_client,
            &slow_base,
            &slow_token,
            device_id,
            "send_prompt",
            json!({
                "sessionId": slow_sid,
                "content": "SLOW_TURN_1"
            }),
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(5), mock_state.slow_turn_started.notified())
        .await
        .expect("timed out waiting for slow turn to start");

    // Enqueue two messages while slow turn is active
    let (status, q1) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "enqueue_pending_message",
        json!({
            "sessionId": session.id,
            "input": { "text": "QUEUED_FIRST" }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(q1["items"].as_array().unwrap().len(), 1);

    let (status, q2) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "enqueue_pending_message",
        json!({
            "sessionId": session.id,
            "input": { "text": "QUEUED_SECOND" }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let q2_items = q2["items"].as_array().unwrap();
    assert_eq!(q2_items.len(), 2);
    let second_id = q2_items[1]["id"].as_str().unwrap().to_string();

    // Trigger send_pending_message_now on QUEUED_SECOND (cancels SLOW_TURN_1 and prioritizes QUEUED_SECOND)
    let (status, _) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "send_pending_message_now",
        json!({
            "sessionId": session.id,
            "messageId": second_id
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Wait for slow turn RPC to finish
    let (slow_status, _) = tokio::time::timeout(Duration::from_secs(5), slow_handle)
        .await
        .expect("slow turn did not finish")
        .unwrap();
    assert_eq!(slow_status, StatusCode::OK);

    // WebSocket client must receive a dispatched=true event for the prioritized message
    let dispatched_second =
        next_matching_ws_event(&mut ws, PENDING_MESSAGES_UPDATED_EVENT, |p| {
            p["sessionId"] == session.id
                && p["dispatched"] == true
                && p["dispatchedMessageId"] == second_id
        })
        .await;
    assert_eq!(dispatched_second["dispatched"], true);

    // Wait for the remaining queued item (QUEUED_FIRST) to also be dispatched
    let dispatched_first =
        next_matching_ws_event(&mut ws, PENDING_MESSAGES_UPDATED_EVENT, |p| {
            p["sessionId"] == session.id
                && p["dispatched"] == true
                && p["dispatchedMessageId"] != second_id
        })
        .await;
    assert_eq!(dispatched_first["items"].as_array().unwrap().len(), 0);

    // Wait briefly for the final auto-drained turn to complete and verify observed prompt order
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let prompts = mock_state.observed_prompts.lock().unwrap().clone();
        if prompts.len() >= 3 {
            assert!(prompts[0].contains("SLOW_TURN_1"));
            assert!(prompts[1].contains("QUEUED_SECOND"));
            assert!(prompts[2].contains("QUEUED_FIRST"));
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected 3 prompts, saw: {:?}",
            prompts
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert_eq!(mock_state.cancel_count.load(Ordering::SeqCst), 1);

    // Final queue state is empty
    let (status, final_state) = rpc_call(
        &client,
        &base_url,
        &token,
        device_id,
        "get_pending_messages",
        json!({ "sessionId": session.id }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(final_state["items"].as_array().unwrap().len(), 0);
    assert_eq!(final_state["paused"], false);
    assert!(final_state["priorityId"].is_null());
}
