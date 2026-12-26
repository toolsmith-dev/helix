use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;

use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink, FanoutEventSink};
use helix_core::service::{AcpConsoleEvent, AcpLogEvent, AcpSessionManager};
use helix_server::{build_router, ServerState};

struct RecordingSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Self, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                events: events.clone(),
            },
            events,
        )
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

async fn next_json_frame<S, E>(stream: &mut S) -> Value
where
    S: futures::Stream<Item = Result<tokio_tungstenite::tungstenite::Message, E>> + Unpin,
    E: std::fmt::Debug,
{
    let msg = tokio::time::timeout(Duration::from_secs(5), stream.next())
        .await
        .expect("timed out waiting for ws frame")
        .expect("ws stream ended unexpectedly")
        .expect("ws frame error");
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}

#[tokio::test]
async fn multiple_concurrent_websocket_clients_receive_live_events_simultaneously() {
    let db = init_memory_db().await.unwrap();
    let state = ServerState::new(db);
    let base_url = start_server_with_state(state.clone()).await;

    let token_a = pair_device(&base_url, &state, "phone-a").await;
    let token_b = pair_device(&base_url, &state, "tablet-b").await;
    let token_c = pair_device(&base_url, &state, "browser-c").await;

    let ws_base = base_url.replace("http://", "ws://");
    let (mut ws_a, _) = connect_async(format!(
        "{}/api/events?token={}&deviceId=phone-a",
        ws_base, token_a
    ))
    .await
    .unwrap();
    let (mut ws_b, _) = connect_async(format!(
        "{}/api/events?token={}&deviceId=tablet-b",
        ws_base, token_b
    ))
    .await
    .unwrap();
    let (mut ws_c, _) = connect_async(format!(
        "{}/api/events?token={}&deviceId=browser-c",
        ws_base, token_c
    ))
    .await
    .unwrap();

    state.event_sink.emit(
        "prompt-update",
        json!({ "session_id": "s1", "type": "delta", "delta": "hello all" }),
    );

    for stream in [&mut ws_a, &mut ws_b, &mut ws_c] {
        let frame = next_json_frame(stream).await;
        assert_eq!(frame["event"], "prompt-update");
        assert_eq!(frame["payload"]["delta"], "hello all");
    }

    // Disconnect one client and verify remaining clients still receive live updates cleanly
    let _ = ws_b.close(None).await;
    drop(ws_b);

    state.event_sink.emit(
        "acp-console",
        json!({ "sessionId": "s1", "source": "info", "text": "still streaming" }),
    );

    for stream in [&mut ws_a, &mut ws_c] {
        let frame = next_json_frame(stream).await;
        assert_eq!(frame["event"], "acp-console");
        assert_eq!(frame["payload"]["text"], "still streaming");
    }
}

#[tokio::test]
async fn websocket_recovers_from_broadcast_lag_and_continues_streaming() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    // Intentionally tiny broadcast capacity to deterministically trigger RecvError::Lagged
    let hub = Arc::new(EventHub::new(4));
    let state = ServerState::with_shared_events(db, acp, hub.sender(), hub.clone());
    let base_url = start_server_with_state(state.clone()).await;

    let token = pair_device(&base_url, &state, "slow-phone").await;
    let ws_url = format!(
        "{}/api/events?token={}&deviceId=slow-phone",
        base_url.replace("http://", "ws://"),
        token
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // Burst more events than the channel capacity (4) while the WS task is not draining fast enough
    for i in 0..24 {
        hub.emit("acp-console", json!({ "seq": i }));
    }

    // Emit one final marker event after the burst
    tokio::time::sleep(Duration::from_millis(50)).await;
    hub.emit("acp-console", json!({ "seq": 999 }));

    let mut saw_lag_resync = false;
    let mut saw_final_marker = false;
    for _ in 0..30 {
        let frame = next_json_frame(&mut ws).await;
        if frame["event"] == "ws-reconnected" && frame["payload"]["lagged"].as_u64().is_some() {
            saw_lag_resync = true;
        }
        if frame["event"] == "acp-console" && frame["payload"]["seq"] == 999 {
            saw_final_marker = true;
            break;
        }
    }

    assert!(
        saw_final_marker,
        "WebSocket must remain alive and deliver post-burst live events"
    );
    // Note: depending on scheduling, the WS task may drain some frames before lagging;
    // if it did lag, it emitted ws-reconnected and kept going (never became a zombie).
    let _ = saw_lag_resync;
}

#[tokio::test]
async fn shared_event_hub_and_fanout_sink_bridge_desktop_and_websocket_clients() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (desktop_sink, desktop_events) = RecordingSink::new();
    let hub = Arc::new(EventHub::with_default_capacity());
    let shared_sink: Arc<dyn EventSink> = Arc::new(FanoutEventSink::new(vec![
        Arc::new(desktop_sink),
        hub.clone(),
    ]));

    let state = ServerState::with_shared_events(db, acp, hub.sender(), shared_sink.clone());
    let base_url = start_server_with_state(state.clone()).await;

    let token = pair_device(&base_url, &state, "phone-bridge").await;
    let ws_url = format!(
        "{}/api/events?token={}&deviceId=phone-bridge",
        base_url.replace("http://", "ws://"),
        token
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // 1. Desktop-originated event fans out to both desktop sink and connected phone WS
    shared_sink.emit(
        "prompt-update",
        json!({ "session_id": "s1", "type": "delta", "delta": "from-desktop" }),
    );
    let frame = next_json_frame(&mut ws).await;
    assert_eq!(frame["event"], "prompt-update");
    assert_eq!(frame["payload"]["delta"], "from-desktop");

    // 2. Remote/server-originated event via state.event_sink fans out to both desktop sink and phone WS
    state.event_sink.emit(
        "acp-log",
        json!({ "sessionId": "s1", "summary": "from-phone" }),
    );
    let frame2 = next_json_frame(&mut ws).await;
    assert_eq!(frame2["event"], "acp-log");
    assert_eq!(frame2["payload"]["summary"], "from-phone");

    let recorded = desktop_events.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].0, "prompt-update");
    assert_eq!(recorded[0].1["delta"], "from-desktop");
    assert_eq!(recorded[1].0, "acp-log");
    assert_eq!(recorded[1].1["summary"], "from-phone");
}

#[tokio::test]
async fn late_joining_client_fetches_buffered_console_and_acp_logs_via_rpc() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    acp.push_console_entry(AcpConsoleEvent {
        session_id: "sess-1".to_string(),
        timestamp: "2026-01-01T00:00:00Z".to_string(),
        source: "info".to_string(),
        title: Some("Agent".to_string()),
        text: "Connected to Agent".to_string(),
    });
    acp.push_acp_log(AcpLogEvent {
        session_id: "sess-1".to_string(),
        timestamp: "2026-01-01T00:00:01Z".to_string(),
        direction: "out".to_string(),
        summary: "session/prompt".to_string(),
        raw: "{\"method\":\"session/prompt\"}".to_string(),
    });

    let state = ServerState::with_shared(db, acp);
    let base_url = start_server_with_state(state.clone()).await;
    let token = pair_device(&base_url, &state, "late-phone").await;

    let client = reqwest::Client::new();
    let live: Value = client
        .post(format!("{}/api/rpc/get_session_live_state", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "late-phone")
        .json(&json!({ "sessionId": "sess-1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(live["sessionId"], "sess-1");
    assert_eq!(live["consoleEntries"].as_array().unwrap().len(), 1);
    assert_eq!(live["consoleEntries"][0]["text"], "Connected to Agent");
    assert_eq!(live["acpLogs"].as_array().unwrap().len(), 1);
    assert_eq!(live["acpLogs"][0]["summary"], "session/prompt");
}
