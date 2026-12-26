use std::time::{Duration, Instant};

use futures::StreamExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;

use helix_core::db::init_memory_db;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, std::sync::Arc<ServerState>) {
    let db = init_memory_db().await.expect("init memory db");
    let state = ServerState::new(db);
    let router = build_router(state.clone(), None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{}", addr), state)
}

#[tokio::test]
async fn pty_rpc_lifecycle_streams_over_websocket_and_cleans_up() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    // Pair device
    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "pty-client-1",
            "deviceName": "Web PWA"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // Connect WebSocket for live PTY events
    let ws_url = format!(
        "{}/api/events?token={}&deviceId=pty-client-1",
        base_url.replacen("http://", "ws://", 1),
        token
    );
    let (mut ws_stream, _) = connect_async(&ws_url).await.expect("connect ws");

    #[cfg(windows)]
    let shell_id = "cmd";
    #[cfg(not(windows))]
    let shell_id = "sh";

    // 1. Create PTY via RPC
    let created: Value = client
        .post(format!("{}/api/rpc/pty_create", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({
            "sessionId": "rpc-sess-1",
            "shell": shell_id,
            "cols": 90,
            "rows": 30
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let pty_id = created["id"].as_str().expect("pty id").to_string();
    assert_eq!(created["sessionId"], "rpc-sess-1");
    assert_eq!(created["cols"], 90);
    assert_eq!(created["rows"], 30);
    assert_eq!(created["running"], true);

    // 2. List PTYs scoped by sessionId
    let listed: Value = client
        .post(format!("{}/api/rpc/pty_list", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({ "sessionId": "rpc-sess-1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["id"], pty_id);

    // 3. Resize PTY
    let resize_resp = client
        .post(format!("{}/api/rpc/pty_resize", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({
            "ptyId": pty_id,
            "cols": 110,
            "rows": 36
        }))
        .send()
        .await
        .unwrap();
    assert!(resize_resp.status().is_success());

    // 4. Write input via RPC and observe streamed output over WebSocket
    let marker = "HELIX_RPC_PTY_OUTPUT_OK";
    #[cfg(windows)]
    let input = format!("echo {}\r\n", marker);
    #[cfg(not(windows))]
    let input = format!("echo {}\n", marker);

    let write_resp = client
        .post(format!("{}/api/rpc/pty_write", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({
            "ptyId": pty_id,
            "data": input
        }))
        .send()
        .await
        .unwrap();
    assert!(write_resp.status().is_success());

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut accumulated = String::new();
    let mut saw_ws_marker = false;
    while Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), ws_stream.next()).await {
            Ok(Some(Ok(msg))) => {
                if let Ok(txt) = msg.into_text() {
                    if let Ok(env) = serde_json::from_str::<Value>(&txt) {
                        if env["event"] == "pty-output"
                            && env["payload"]["ptyId"].as_str() == Some(pty_id.as_str())
                        {
                            if let Some(chunk) = env["payload"]["data"].as_str() {
                                accumulated.push_str(chunk);
                                if accumulated.contains(marker) {
                                    saw_ws_marker = true;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    assert!(
        saw_ws_marker,
        "Expected WS pty-output containing '{}', got: {:?}",
        marker, accumulated
    );

    // 5. Fetch scrollback for reconnect replay
    let sb: Value = client
        .post(format!("{}/api/rpc/pty_get_scrollback", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({ "ptyId": pty_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(sb["data"].as_str().unwrap_or("").contains(marker));
    assert!(sb["seq"].as_u64().unwrap_or(0) > 0);

    // 6. Close PTY and verify removal
    let close_resp = client
        .post(format!("{}/api/rpc/pty_close", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({ "ptyId": pty_id }))
        .send()
        .await
        .unwrap();
    assert!(close_resp.status().is_success());

    let listed_after: Value = client
        .post(format!("{}/api/rpc/pty_list", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pty-client-1")
        .json(&json!({ "sessionId": "rpc-sess-1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed_after.as_array().unwrap().len(), 0);
}
