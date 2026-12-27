use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures::StreamExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_core::voice::{
    LiveTranscriptConfig, TimedWord, WordDecoderFn, VOICE_SAMPLE_RATE_HZ,
};
use helix_server::{build_router, ServerState};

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
    cmd: &str,
    args: Value,
) -> (reqwest::StatusCode, Value) {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "mobile-pwa")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn synth_speech_pcm16_b64(duration_ms: usize) -> String {
    let n = (VOICE_SAMPLE_RATE_HZ as usize * duration_ms) / 1000;
    let mut bytes = Vec::with_capacity(n * 2);
    for i in 0..n {
        let t = i as f32 / VOICE_SAMPLE_RATE_HZ as f32;
        let s = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.25;
        let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    base64_encode(&bytes)
}

#[tokio::test]
async fn voice_streaming_rpc_endpoints_and_ws_partial_events() {
    let db = init_memory_db().await.unwrap();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let data_dir = std::env::temp_dir().join(format!(
        "helix-server-voice-stream-test-{}-{}",
        std::process::id(),
        nanos
    ));
    std::fs::create_dir_all(&data_dir).unwrap();

    let acp_manager = Arc::new(AcpSessionManager::with_secret_store_and_data_dir(
        Arc::new(helix_core::secrets::SecretStore::default()),
        data_dir.clone(),
    ));
    let state = ServerState::with_shared(db, acp_manager.clone());
    let base_url = start_server_with_state(state.clone()).await;
    let token = pair_device(&base_url, &state, "mobile-pwa").await;
    let client = reqwest::Client::new();

    // 1. voice_prewarm is wired and safely returns uninstalled status without downloading.
    let (status, prewarm_body) =
        rpc_call(&client, &base_url, &token, "voice_prewarm", json!({})).await;
    assert_eq!(status, reqwest::StatusCode::OK, "body: {prewarm_body}");
    assert_eq!(prewarm_body["installed"], false);
    assert_eq!(prewarm_body["downloading"], false);

    // 2. voice_stream_start is wired and reports missing model (never "Unknown command").
    let (status, start_err_body) = rpc_call(
        &client,
        &base_url,
        &token,
        "voice_stream_start",
        json!({
            "sessionId": "sess-mobile-1",
            "sampleRate": 16000,
        }),
    )
    .await;
    assert!(!status.is_success(), "expected error status, got {status}: {start_err_body}");
    let err_msg = start_err_body["error"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("not downloaded"),
        "expected model-not-downloaded error, got: {err_msg}"
    );

    // 3. Connect a WebSocket client and verify voice_stream_chunk + voice_stream_finish
    //    over RPC broadcast `voice-transcript-partial` events to subscribed clients.
    let ws_base = base_url.replace("http://", "ws://");
    let (mut ws, _) = connect_async(format!(
        "{}/api/events?token={}&deviceId=mobile-pwa",
        ws_base, token
    ))
    .await
    .unwrap();

    let decoder: WordDecoderFn = Arc::new(|samples: Vec<f32>| {
        let dur = samples.len() as f32 / VOICE_SAMPLE_RATE_HZ as f32;
        if dur >= 0.4 {
            Ok(vec![
                TimedWord {
                    text: "hello".to_string(),
                    start_secs: 0.05,
                    end_secs: 0.25,
                },
                TimedWord {
                    text: "mobile".to_string(),
                    start_secs: 0.30,
                    end_secs: 0.50,
                },
            ])
        } else {
            Ok(vec![TimedWord {
                text: "hello".to_string(),
                start_secs: 0.05,
                end_secs: 0.25,
            }])
        }
    });

    let mut cfg = LiveTranscriptConfig::default();
    cfg.min_decode_interval_ms = 50;
    let started = acp_manager
        .voice_manager
        .start_stream_with_decoder(
            "sess-mobile-1".to_string(),
            cfg,
            decoder.clone(),
            state.event_sink.clone(),
        )
        .await
        .unwrap();

    // Push audio chunk via helix-server RPC (`voice_stream_chunk`).
    let chunk_b64 = synth_speech_pcm16_b64(500);
    let (status, chunk_body) = rpc_call(
        &client,
        &base_url,
        &token,
        "voice_stream_chunk",
        json!({
            "streamId": started.stream_id,
            "audioBase64": chunk_b64,
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "body: {chunk_body}");

    // Finish stream via helix-server RPC (`voice_stream_finish`).
    let (status, finish_body) = rpc_call(
        &client,
        &base_url,
        &token,
        "voice_stream_finish",
        json!({
            "streamId": started.stream_id,
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "body: {finish_body}");
    assert_eq!(finish_body["text"], "hello mobile");

    // Verify WebSocket received at least one `voice-transcript-partial` frame.
    let mut saw_partial = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(400), ws.next()).await {
            Ok(Some(Ok(msg))) => {
                if let Ok(text) = msg.to_text() {
                    if let Ok(frame) = serde_json::from_str::<Value>(text) {
                        if frame["event"] == "voice-transcript-partial" {
                            assert_eq!(frame["payload"]["sessionId"], "sess-mobile-1");
                            assert_eq!(frame["payload"]["streamId"], started.stream_id);
                            assert!(frame["payload"]["revision"].as_u64().unwrap_or(0) >= 1);
                            saw_partial = true;
                            break;
                        }
                    }
                }
            }
            _ => break,
        }
    }
    assert!(
        saw_partial,
        "expected WebSocket client to receive voice-transcript-partial event"
    );

    // 4. Verify `voice_stream_cancel` RPC works cleanly and is idempotent.
    let started2 = acp_manager
        .voice_manager
        .start_stream_with_decoder(
            "sess-mobile-2".to_string(),
            cfg,
            decoder,
            state.event_sink.clone(),
        )
        .await
        .unwrap();
    let (status, cancel_body) = rpc_call(
        &client,
        &base_url,
        &token,
        "voice_stream_cancel",
        json!({
            "streamId": started2.stream_id,
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "body: {cancel_body}");
    assert_eq!(acp_manager.voice_manager.active_stream_count().await, 0);

    // 5. Existing batch `voice_transcribe` remains intact.
    let (status, batch_body) = rpc_call(
        &client,
        &base_url,
        &token,
        "voice_transcribe",
        json!({
            "audioBase64": chunk_b64,
            "sampleRate": 16000,
        }),
    )
    .await;
    assert!(!status.is_success(), "expected error status, got {status}: {batch_body}");
    assert!(
        batch_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("not downloaded"),
        "expected batch voice_transcribe to remain wired"
    );

    let _ = std::fs::remove_dir_all(&data_dir);
}
