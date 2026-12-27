use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::ws::{Message as AxumWsMessage, WebSocket};
use axum::extract::WebSocketUpgrade;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::Router;
use futures::{SinkExt, StreamExt};
use helix_core::auth::{seed_preauthorized_device_with_scopes, SCOPE_WORKER_READ};
use helix_core::db::init_memory_db;
use helix_core::desktop::{
    validate_resolution, DesktopBackend, DesktopManager, DesktopSpaceInfo, ExecOutput,
    ScreenStatus, ScreenWsConnectionInfo,
};
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;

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

#[derive(Clone)]
struct MockDesktopBackend {
    novnc_port: u16,
    spaces: Arc<Mutex<HashMap<String, DesktopSpaceInfo>>>,
    next_display: Arc<Mutex<u32>>,
}

impl MockDesktopBackend {
    fn new(novnc_port: u16) -> Self {
        Self {
            novnc_port,
            spaces: Arc::new(Mutex::new(HashMap::new())),
            next_display: Arc::new(Mutex::new(11)),
        }
    }
}

#[async_trait]
impl DesktopBackend for MockDesktopBackend {
    fn is_available(&self) -> bool {
        true
    }

    fn unavailability_reason(&self) -> Option<String> {
        None
    }

    async fn create_space(
        &self,
        space_session_id: &str,
        resolution: Option<&str>,
    ) -> Result<DesktopSpaceInfo, String> {
        let validated_res = match resolution {
            Some(r) => Some(validate_resolution(r)?),
            None => Some("1440x900".to_string()),
        };
        let mut spaces = self.spaces.lock().unwrap();
        if let Some(existing) = spaces.get(space_session_id) {
            return Ok(existing.clone());
        }
        let mut num = self.next_display.lock().unwrap();
        let display_num = *num;
        *num += 1;
        let info = DesktopSpaceInfo {
            session_id: space_session_id.to_string(),
            display: format!(":{}", display_num),
            resolution: validated_res,
            backend: Some("xvnc".to_string()),
            vnc_port: Some(5900 + display_num as u16),
            novnc_port: Some(self.novnc_port),
            novnc_url: Some(format!("http://127.0.0.1:{}/vnc.html", self.novnc_port)),
            created_at: None,
            last_used_epoch: None,
        };
        spaces.insert(space_session_id.to_string(), info.clone());
        Ok(info)
    }

    async fn list_spaces(&self) -> Result<Vec<DesktopSpaceInfo>, String> {
        Ok(self.spaces.lock().unwrap().values().cloned().collect())
    }

    async fn destroy_space(&self, space_session_id: &str) -> Result<(), String> {
        self.spaces.lock().unwrap().remove(space_session_id);
        Ok(())
    }

    async fn exec_in_space(
        &self,
        _space_session_id: &str,
        _command: &str,
        _args: &[String],
    ) -> Result<ExecOutput, String> {
        Ok(ExecOutput {
            status_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    }

    async fn gc_spaces(&self, _idle_minutes: u64) -> Result<String, String> {
        Ok(String::new())
    }
}

/// Starts a mock loopback websockify/RFB server at `ws://127.0.0.1:<port>/websockify`.
/// Sends an RFB 3.8 server greeting as a binary frame and echoes client binary frames back.
async fn start_mock_rfb_websockify() -> (u16, Arc<Mutex<Vec<Option<String>>>>, oneshot::Sender<()>)
{
    let seen_protocols: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = seen_protocols.clone();

    let app = Router::new().route(
        "/websockify",
        get(move |ws: WebSocketUpgrade, headers: HeaderMap| {
            let seen = seen_clone.clone();
            async move {
                let proto = headers
                    .get("sec-websocket-protocol")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                seen.lock().unwrap().push(proto);
                ws.protocols(["binary"]).on_upgrade(handle_mock_rfb_ws)
            }
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });
    (port, seen_protocols, tx)
}

async fn handle_mock_rfb_ws(mut socket: WebSocket) {
    // RFB 3.8 Server ProtocolVersion handshake frame
    if socket
        .send(AxumWsMessage::Binary(b"RFB 003.008\n".to_vec().into()))
        .await
        .is_err()
    {
        return;
    }

    while let Some(Ok(msg)) = socket.recv().await {
        match msg {
            AxumWsMessage::Binary(data) => {
                if socket.send(AxumWsMessage::Binary(data)).await.is_err() {
                    break;
                }
            }
            AxumWsMessage::Text(text) => {
                if socket.send(AxumWsMessage::Text(text)).await.is_err() {
                    break;
                }
            }
            AxumWsMessage::Close(_) => break,
            _ => {}
        }
    }
}

async fn start_server_with_desktop(
    desktop_manager: Option<Arc<DesktopManager>>,
) -> (
    String,
    String,
    String,
    Arc<ServerState>,
    oneshot::Sender<()>,
) {
    let db = init_memory_db().await.unwrap();
    let acp = match desktop_manager {
        Some(dm) => Arc::new(AcpSessionManager::default().with_desktop_manager(dm)),
        None => Arc::new(AcpSessionManager::default()),
    };
    let state = ServerState::with_shared(db, acp);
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
    let device_id = format!("screen-dev-{}", unique_id());
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": pairing.code,
            "deviceId": device_id,
            "deviceName": "Screen Test Device"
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

async fn mint_ws_ticket(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    device_id: &str,
) -> String {
    let resp = client
        .post(format!("{}/api/auth/ws-ticket", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", device_id)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let json_val: Value = resp.json().await.unwrap();
    json_val["ticket"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn screen_endpoints_enforce_auth_and_scopes() {
    let (rfb_port, _seen, rfb_shutdown) = start_mock_rfb_websockify().await;
    let backend = Arc::new(MockDesktopBackend::new(rfb_port));
    let dm = Arc::new(DesktopManager::new(
        backend,
        PathBuf::from(std::env::temp_dir()).join(format!("helix-screen-test-{}", unique_id())),
    ));
    let (base_url, _token, _device_id, state, shutdown) = start_server_with_desktop(Some(dm)).await;
    let client = reqwest::Client::new();
    let sid = "sess-auth-check";

    // Unauthenticated HTTP requests must fail with 401
    let r_get = client
        .get(format!("{}/api/sessions/{}/screen", base_url, sid))
        .send()
        .await
        .unwrap();
    assert_eq!(r_get.status(), reqwest::StatusCode::UNAUTHORIZED);

    let r_start = client
        .post(format!("{}/api/sessions/{}/screen/start", base_url, sid))
        .send()
        .await
        .unwrap();
    assert_eq!(r_start.status(), reqwest::StatusCode::UNAUTHORIZED);

    let r_del = client
        .delete(format!("{}/api/sessions/{}/screen", base_url, sid))
        .send()
        .await
        .unwrap();
    assert_eq!(r_del.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Unauthenticated WS upgrade must fail with 401
    let ws_url = format!(
        "{}/api/sessions/{}/screen/ws",
        base_url.replacen("http://", "ws://", 1),
        sid
    );
    let ws_err = tokio_tungstenite::connect_async(&ws_url).await.unwrap_err();
    match ws_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), axum::http::StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected HTTP 401 error on unauthenticated WS, got {:?}", other),
    }

    // Read-only device (`worker:read`) can GET status, but gets 403 on start/stop
    let ro_dev = format!("ro-dev-{}", unique_id());
    let ro_tok = format!("ro-tok-{}", unique_id());
    seed_preauthorized_device_with_scopes(
        &state.db,
        &ro_dev,
        "Read-Only Monitor",
        &ro_tok,
        SCOPE_WORKER_READ,
    )
    .await
    .unwrap();

    let ro_get = client
        .get(format!("{}/api/sessions/{}/screen", base_url, sid))
        .header("Authorization", format!("Bearer {}", ro_tok))
        .header("X-Helix-Device-Id", &ro_dev)
        .send()
        .await
        .unwrap();
    assert_eq!(ro_get.status(), reqwest::StatusCode::OK);

    let ro_start = client
        .post(format!("{}/api/sessions/{}/screen/start", base_url, sid))
        .header("Authorization", format!("Bearer {}", ro_tok))
        .header("X-Helix-Device-Id", &ro_dev)
        .send()
        .await
        .unwrap();
    assert_eq!(ro_start.status(), reqwest::StatusCode::FORBIDDEN);

    let ro_del = client
        .delete(format!("{}/api/sessions/{}/screen", base_url, sid))
        .header("Authorization", format!("Bearer {}", ro_tok))
        .header("X-Helix-Device-Id", &ro_dev)
        .send()
        .await
        .unwrap();
    assert_eq!(ro_del.status(), reqwest::StatusCode::FORBIDDEN);

    let _ = shutdown.send(());
    let _ = rfb_shutdown.send(());
}

#[tokio::test]
async fn screen_lifecycle_and_local_ws_rfb_proxy() {
    let (rfb_port, seen_protocols, rfb_shutdown) = start_mock_rfb_websockify().await;
    let backend = Arc::new(MockDesktopBackend::new(rfb_port));
    let dm = Arc::new(DesktopManager::new(
        backend,
        PathBuf::from(std::env::temp_dir()).join(format!("helix-screen-test-{}", unique_id())),
    ));
    let (base_url, token, device_id, _state, shutdown) = start_server_with_desktop(Some(dm)).await;
    let client = reqwest::Client::new();
    let sid = "sess-local-rfb";

    // Initial status: available=true, active=false
    let status: ScreenStatus = client
        .get(format!("{}/api/sessions/{}/screen", base_url, sid))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", &device_id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(status.available);
    assert!(!status.active);
    assert_eq!(status.remote, Some(false));

    // WS connect before starting returns 404 Not Found
    let pre_ticket = mint_ws_ticket(&client, &base_url, &token, &device_id).await;
    let pre_ws_url = format!(
        "{}/api/sessions/{}/screen/ws?ticket={}",
        base_url.replacen("http://", "ws://", 1),
        sid,
        pre_ticket
    );
    match tokio_tungstenite::connect_async(&pre_ws_url).await.unwrap_err() {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), axum::http::StatusCode::NOT_FOUND);
        }
        other => panic!("expected HTTP 404 before screen start, got {:?}", other),
    }

    // Invalid resolution returns 400 Bad Request
    let bad_res = client
        .post(format!("{}/api/sessions/{}/screen/start", base_url, sid))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", &device_id)
        .json(&json!({ "resolution": "invalid-res" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_res.status(), reqwest::StatusCode::BAD_REQUEST);

    // Start screen with custom resolution
    let started: ScreenStatus = client
        .post(format!("{}/api/sessions/{}/screen/start", base_url, sid))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", &device_id)
        .json(&json!({ "resolution": "1600x900" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(started.available);
    assert!(started.active);
    assert_eq!(started.display.as_deref(), Some(":11"));
    assert_eq!(started.resolution.as_deref(), Some("1600x900"));
    assert_eq!(
        started.ws_path.as_deref(),
        Some("/api/sessions/sess-local-rfb/screen/ws")
    );

    // Verify /api/rpc/screen_get_ws_url returns loopback websockify URL
    let rpc_ws: ScreenWsConnectionInfo = client
        .post(format!("{}/api/rpc/screen_get_ws_url", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", &device_id)
        .json(&json!({ "sessionId": sid }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        rpc_ws.ws_url,
        format!("ws://127.0.0.1:{}/websockify", rfb_port)
    );
    assert_eq!(rpc_ws.protocols, Some(vec!["binary".to_string()]));

    // Connect through authenticated /screen/ws proxy with one-time ticket
    let ticket = mint_ws_ticket(&client, &base_url, &token, &device_id).await;
    let ws_url = format!(
        "{}/api/sessions/{}/screen/ws?ticket={}",
        base_url.replacen("http://", "ws://", 1),
        sid,
        ticket
    );
    let mut req = ws_url.as_str().into_client_request().unwrap();
    req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        axum::http::HeaderValue::from_static("binary"),
    );

    let (mut ws_stream, ws_resp) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .expect("WS connect timed out")
    .expect("WS connect failed");
    assert_eq!(
        ws_resp
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok()),
        Some("binary")
    );

    // Receive RFB 3.8 greeting binary frame relayed from upstream mock websockify
    let greeting = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .expect("timed out waiting for RFB greeting")
        .expect("stream ended")
        .expect("ws frame error");
    assert_eq!(
        greeting,
        TungsteniteMessage::Binary(b"RFB 003.008\n".to_vec().into())
    );

    // Send a binary RFB PointerEvent frame and verify it is proxied & echoed verbatim
    let pointer_event = vec![5u8, 1, 0, 120, 0, 240];
    ws_stream
        .send(TungsteniteMessage::Binary(pointer_event.clone().into()))
        .await
        .unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .expect("timed out waiting for echoed RFB frame")
        .expect("stream ended")
        .expect("ws frame error");
    assert_eq!(echoed, TungsteniteMessage::Binary(pointer_event.into()));

    let _ = ws_stream.close(None).await;

    // Verify upstream websockify received the binary subprotocol header
    assert!(seen_protocols
        .lock()
        .unwrap()
        .iter()
        .any(|p| p.as_deref() == Some("binary")));

    // Reusing the same one-time WS ticket must be rejected with 401
    match tokio_tungstenite::connect_async(&ws_url).await.unwrap_err() {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), axum::http::StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected 401 on reused WS ticket, got {:?}", other),
    }

    // Stop screen via DELETE
    let stopped: ScreenStatus = client
        .delete(format!("{}/api/sessions/{}/screen", base_url, sid))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", &device_id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(stopped.available);
    assert!(!stopped.active);

    let _ = shutdown.send(());
    let _ = rfb_shutdown.send(());
}

#[tokio::test]
async fn screen_http_rpc_and_ws_proxy_forward_to_remote_worker() {
    // 1. Start mock local websockify on the remote Linux worker
    let (rfb_port, _seen_protocols, rfb_shutdown) = start_mock_rfb_websockify().await;
    let worker_backend = Arc::new(MockDesktopBackend::new(rfb_port));
    let worker_dm = Arc::new(DesktopManager::new(
        worker_backend,
        PathBuf::from(std::env::temp_dir()).join(format!("helix-worker-screen-{}", unique_id())),
    ));
    let (worker_url, worker_token, worker_device_id, _worker_state, worker_shutdown) =
        start_server_with_desktop(Some(worker_dm)).await;

    // 2. Start Coordinator (local host has no helix-space configured)
    let (coord_url, coord_token, coord_device_id, coord_state, coord_shutdown) =
        start_server_with_desktop(None).await;

    // 3. Register the remote Linux worker node on Coordinator
    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: worker_url.clone(),
            auth_token: Some(worker_token.clone()),
            device_id: Some(worker_device_id.clone()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // 4. Create a session on Coordinator bound to the remote Linux worker
    let local_session = service::create_session(
        &coord_state.db,
        None,
        "Remote Desktop Session".to_string(),
        None,
    )
    .await
    .unwrap();
    let remote_session_id = "remote-sess-42";
    sqlx::query(
        "UPDATE sessions SET worker_node_id = ?, remote_session_id = ? WHERE id = ?",
    )
    .bind(&node.id)
    .bind(remote_session_id)
    .bind(&local_session.id)
    .execute(&coord_state.db)
    .await
    .unwrap();

    let client = reqwest::Client::new();

    // 5. GET /api/sessions/{local}/screen forwards to Worker and decorates remote metadata
    let status: ScreenStatus = client
        .get(format!(
            "{}/api/sessions/{}/screen",
            coord_url, local_session.id
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", &coord_device_id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(status.available);
    assert!(!status.active);
    assert_eq!(status.remote, Some(true));
    assert_eq!(status.worker_name.as_deref(), Some("Linux Worker"));
    assert_eq!(
        status.ws_path.as_deref(),
        Some(format!("/api/sessions/{}/screen/ws", local_session.id).as_str())
    );

    // 6. POST /api/sessions/{local}/screen/start forwards to Worker
    let started: ScreenStatus = client
        .post(format!(
            "{}/api/sessions/{}/screen/start",
            coord_url, local_session.id
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", &coord_device_id)
        .json(&json!({ "resolution": "1920x1080" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(started.available);
    assert!(started.active);
    assert_eq!(started.display.as_deref(), Some(":11"));
    assert_eq!(started.resolution.as_deref(), Some("1920x1080"));
    assert_eq!(started.remote, Some(true));
    assert_eq!(started.worker_name.as_deref(), Some("Linux Worker"));

    // 7. Verify Tauri-equivalent service::screen_get_ws_url resolves a ticketed URL to Worker
    let ws_info = service::screen_get_ws_url(
        &coord_state.db,
        &coord_state.acp_manager,
        &local_session.id,
    )
    .await
    .unwrap();
    assert!(
        ws_info.ws_url.starts_with(&format!(
            "{}/api/sessions/{}/screen/ws?ticket=",
            worker_url.replacen("http://", "ws://", 1),
            remote_session_id
        )),
        "unexpected remote ws_url: {}",
        ws_info.ws_url
    );
    assert_eq!(ws_info.status.remote, Some(true));

    // 8. End-to-end 2-hop WS RFB proxy: Client -> Coordinator /screen/ws -> Worker /screen/ws -> Mock websockify
    let coord_ticket = mint_ws_ticket(&client, &coord_url, &coord_token, &coord_device_id).await;
    let coord_ws_url = format!(
        "{}/api/sessions/{}/screen/ws?ticket={}",
        coord_url.replacen("http://", "ws://", 1),
        local_session.id,
        coord_ticket
    );
    let mut req = coord_ws_url.as_str().into_client_request().unwrap();
    req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        axum::http::HeaderValue::from_static("binary"),
    );

    let (mut ws_stream, _resp) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .expect("2-hop WS connect timed out")
    .expect("2-hop WS connect failed");

    let greeting = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .expect("timed out waiting for 2-hop RFB greeting")
        .expect("stream ended")
        .expect("ws frame error");
    assert_eq!(
        greeting,
        TungsteniteMessage::Binary(b"RFB 003.008\n".to_vec().into())
    );

    let key_event = vec![4u8, 1, 0, 0, 0, 0, 0xFF, 0x0D];
    ws_stream
        .send(TungsteniteMessage::Binary(key_event.clone().into()))
        .await
        .unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .expect("timed out waiting for 2-hop echoed RFB frame")
        .expect("stream ended")
        .expect("ws frame error");
    assert_eq!(echoed, TungsteniteMessage::Binary(key_event.into()));
    let _ = ws_stream.close(None).await;

    // 9. DELETE /api/sessions/{local}/screen forwards to Worker and stops the display
    let stopped: ScreenStatus = client
        .delete(format!(
            "{}/api/sessions/{}/screen",
            coord_url, local_session.id
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", &coord_device_id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(stopped.available);
    assert!(!stopped.active);
    assert_eq!(stopped.remote, Some(true));

    // Confirm Worker itself now reports active=false for remote_session_id
    let worker_status: ScreenStatus = client
        .get(format!(
            "{}/api/sessions/{}/screen",
            worker_url, remote_session_id
        ))
        .header("Authorization", format!("Bearer {}", worker_token))
        .header("X-Helix-Device-Id", &worker_device_id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!worker_status.active);

    let _ = coord_shutdown.send(());
    let _ = worker_shutdown.send(());
    let _ = rfb_shutdown.send(());
}
