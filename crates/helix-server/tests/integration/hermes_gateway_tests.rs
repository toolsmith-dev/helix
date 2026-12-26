use std::sync::{Arc, Mutex};

use axum::extract::ws::{Message as WsMessage, WebSocket};
use axum::extract::{Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::acp::client::AcpClient;
use helix_core::acp::hermes_gateway::HermesGatewayConfig;
use helix_core::acp::protocol::SessionUpdate;

struct MockGatewayState {
    interrupted_sessions: Mutex<Vec<String>>,
    current_model: Mutex<String>,
    resumed_sessions: Mutex<Vec<String>>,
    last_create_cwd: Mutex<Option<String>>,
}

impl Default for MockGatewayState {
    fn default() -> Self {
        Self {
            interrupted_sessions: Mutex::new(Vec::new()),
            current_model: Mutex::new("openai/DeepSeek-V4-Flash".to_string()),
            resumed_sessions: Mutex::new(Vec::new()),
            last_create_cwd: Mutex::new(None),
        }
    }
}

#[derive(Deserialize)]
struct LoginBody {
    provider: String,
    username: String,
    password: String,
}

#[derive(Deserialize)]
struct WsQuery {
    ticket: Option<String>,
}

async fn providers() -> Json<Value> {
    Json(json!({
        "providers": [
            { "name": "local-pw", "display_name": "Password", "supports_password": true }
        ]
    }))
}

async fn password_login(Json(body): Json<LoginBody>) -> impl IntoResponse {
    if body.provider == "local-pw" && body.username == "justin" && body.password == "secret" {
        (
            StatusCode::OK,
            [(
                axum::http::header::SET_COOKIE,
                "hermes_session_at=cookie-ok; Path=/; HttpOnly",
            )],
            Json(json!({ "ok": true, "next": "/" })),
        )
            .into_response()
    } else {
        (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Invalid credentials" }))).into_response()
    }
}

async fn ws_ticket(headers: HeaderMap) -> impl IntoResponse {
    let has_cookie = headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("hermes_session_at=cookie-ok"))
        .unwrap_or(false);
    if !has_cookie {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthenticated" }))).into_response();
    }
    (
        StatusCode::OK,
        Json(json!({ "ticket": "ticket-123", "ttl_seconds": 30 })),
    )
        .into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsQuery>,
    State(state): State<Arc<MockGatewayState>>,
) -> impl IntoResponse {
    if query.ticket.as_deref() != Some("ticket-123") {
        return (StatusCode::UNAUTHORIZED, "bad ticket").into_response();
    }
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: Arc<MockGatewayState>) {
    let (mut sender, mut receiver) = socket.split();
    let _ = sender
        .send(WsMessage::Text(
            json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": { "type": "gateway.ready", "session_id": "", "payload": {} }
            })
            .to_string()
            .into(),
        ))
        .await;

    while let Some(Ok(WsMessage::Text(text))) = receiver.next().await {
        let Ok(req) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "gateway.ping" => {
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "ok": true }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "profiles.list" => {
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "profiles": [
                                    {
                                        "name": "default",
                                        "display_name": "Default",
                                        "path": "/home/user/.hermes",
                                        "is_default": true
                                    },
                                    {
                                        "name": "proxmox-bot",
                                        "display_name": "Proxmox Bot",
                                        "path": "/home/user/.hermes/profiles/proxmox-bot",
                                        "is_default": false,
                                        "canonical_session": {
                                            "id": "bot-chat-stored-1",
                                            "resolved_id": "bot-chat-live-1"
                                        }
                                    }
                                ]
                            }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "session.resume" => {
                let sid = params
                    .get("session_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("bot-chat-live-1")
                    .to_string();
                state.resumed_sessions.lock().unwrap().push(sid.clone());
                let current_model = state.current_model.lock().unwrap().clone();
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "session_id": sid,
                                "info": { "model": current_model }
                            }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "session.create" => {
                *state.last_create_cwd.lock().unwrap() = params
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let prof = params
                    .get("profile")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default");
                let sid = if prof == "proxmox-bot" {
                    "hermes-proxmox-1"
                } else {
                    "hermes-sess-1"
                };
                let current_model = state.current_model.lock().unwrap().clone();
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "session_id": sid,
                                "info": { "model": current_model }
                            }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "model.options" => {
                let current_model = state.current_model.lock().unwrap().clone();
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "model": current_model,
                                "provider": "custom",
                                "providers": [
                                    {
                                        "slug": "custom",
                                        "name": "LiteLLM",
                                        "models": [
                                            "openai/DeepSeek-V4-Flash",
                                            "anthropic/claude-opus-4.6"
                                        ],
                                        "is_current": true,
                                        "authenticated": true
                                    }
                                ]
                            }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "config.set" => {
                let key = params.get("key").and_then(|v| v.as_str()).unwrap_or("");
                let value = params.get("value").and_then(|v| v.as_str()).unwrap_or("");
                if key == "model" && !value.is_empty() {
                    *state.current_model.lock().unwrap() = value.to_string();
                }
                let _ = sender
                    .send(WsMessage::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "key": key, "value": value }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            "prompt.submit" => {
                let sid = params
                    .get("session_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("hermes-sess-1");
                let prompt_text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let _ = sender
                    .send(WsMessage::Text(
                        json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
                            .to_string()
                            .into(),
                    ))
                    .await;

                let frames = vec![
                    json!({
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": {
                            "type": "thinking.delta",
                            "session_id": sid,
                            "payload": { "text": "Checking files..." }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": {
                            "type": "tool.start",
                            "session_id": sid,
                            "payload": {
                                "tool_id": "t1",
                                "name": "terminal",
                                "args": { "command": "git status --short" },
                                "preview": "Ran git status --short"
                            }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": {
                            "type": "tool.complete",
                            "session_id": sid,
                            "payload": {
                                "tool_id": "t1",
                                "name": "terminal",
                                "args": { "command": "git status --short" },
                                "result": { "exit_code": 0 },
                                "result_text": "M src/App.tsx"
                            }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": {
                            "type": "message.delta",
                            "session_id": sid,
                            "payload": { "text": format!("Echo: {}", prompt_text) }
                        }
                    }),
                    json!({
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": {
                            "type": "message.complete",
                            "session_id": sid,
                            "payload": {}
                        }
                    }),
                ];
                for frame in frames {
                    let _ = sender
                        .send(WsMessage::Text(frame.to_string().into()))
                        .await;
                }
            }
            "session.interrupt" => {
                if let Some(sid) = params.get("session_id").and_then(|v| v.as_str()) {
                    state
                        .interrupted_sessions
                        .lock()
                        .unwrap()
                        .push(sid.to_string());
                }
            }
            _ => {}
        }
    }
}

async fn start_mock_gateway() -> (String, Arc<MockGatewayState>) {
    let state = Arc::new(MockGatewayState::default());
    let router = Router::new()
        .route("/api/auth/providers", get(providers))
        .route("/auth/password-login", post(password_login))
        .route("/api/auth/ws-ticket", post(ws_ticket))
        .route("/api/ws", get(ws_handler))
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{}", addr), state)
}

#[tokio::test]
async fn hermes_gateway_authenticates_streams_and_cancels() {
    let (base_url, state) = start_mock_gateway().await;

    // 1. Bad password fails cleanly with descriptive error
    let bad_err = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: base_url.clone(),
        username: Some("justin".to_string()),
        password: Some("wrong".to_string()),
        token: None,
        profile: None,
        resume_bot_chat: false,
    })
    .await
    .err()
    .expect("expected 401 error");
    assert!(bad_err.to_string().contains("invalid username or password"));

    // 2. Valid login connects and translates ACP initialize, session/new, prompt, and cancel
    let client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: base_url.clone(),
        username: Some("justin".to_string()),
        password: Some("secret".to_string()),
        token: None,
        profile: None,
        resume_bot_chat: false,
    })
    .await
    .expect("connect hermes gateway");

    let init = client.initialize().await.expect("initialize");
    assert_eq!(
        init.agent_info.as_ref().map(|a| a.name.as_str()),
        Some("Hermes Gateway")
    );

    // Passing a Windows drive path as cwd is stripped for remote Linux gateways
    let sess = client
        .session_new("C:\\dev\\helix-acp".to_string())
        .await
        .expect("session_new");
    assert_eq!(sess.session_id, "hermes-sess-1");
    assert_eq!(*state.last_create_cwd.lock().unwrap(), None);

    let opts = sess.resolved_config_options();
    assert_eq!(opts.len(), 2);
    assert_eq!(opts[0].id, "model");
    assert_eq!(opts[0].current_value, "openai/DeepSeek-V4-Flash");
    assert_eq!(opts[0].options.len(), 2);
    assert_eq!(opts[1].id, "profile");
    assert_eq!(opts[1].current_value, "default");
    assert_eq!(opts[1].options.len(), 2);

    let updated_opts = client
        .set_config_option(
            sess.session_id.clone(),
            "model".to_string(),
            "anthropic/claude-opus-4.6".to_string(),
        )
        .await
        .expect("set_config_option");
    assert_eq!(updated_opts.len(), 2);
    assert_eq!(updated_opts[0].current_value, "anthropic/claude-opus-4.6");

    // Switching profile opens a session on proxmox-bot and routes prompts there
    let prof_opts = client
        .set_config_option(
            sess.session_id.clone(),
            "profile".to_string(),
            "proxmox-bot".to_string(),
        )
        .await
        .expect("switch profile");
    assert_eq!(prof_opts[1].current_value, "proxmox-bot");

    let updates = Arc::new(Mutex::new(Vec::new()));
    let updates_cb = updates.clone();
    let prompt_res = client
        .prompt_streaming_with_handlers(
            sess.session_id.clone(),
            "hello hermes".to_string(),
            move |u| {
                updates_cb.lock().unwrap().push(u);
            },
            None,
            None,
        )
        .await
        .expect("prompt");
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));

    let collected = updates.lock().unwrap().clone();
    assert!(collected.iter().any(|u| matches!(
        u,
        SessionUpdate::ThoughtDelta { delta } if delta == "Checking files..."
    )));
    assert!(collected.iter().any(|u| matches!(
        u,
        SessionUpdate::ToolCall { tool_call_id, title, status, command, .. }
            if tool_call_id == "t1"
                && title == "Ran git status --short"
                && status == "in_progress"
                && command.as_deref() == Some("git status --short")
    )));
    assert!(collected.iter().any(|u| matches!(
        u,
        SessionUpdate::ToolCall { tool_call_id, status, command, output, .. }
            if tool_call_id == "t1"
                && status == "completed"
                && command.as_deref() == Some("git status --short")
                && output.as_deref() == Some("M src/App.tsx")
    )));
    assert!(collected.iter().any(|u| matches!(
        u,
        SessionUpdate::TextDelta { delta } if delta == "Echo: hello hermes"
    )));

    client.cancel(sess.session_id.clone()).await.expect("cancel");
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        state.interrupted_sessions.lock().unwrap().as_slice(),
        &["hermes-proxmox-1".to_string()]
    );

    let _ = client.close().await;

    // 3. resume_bot_chat: true attaches to canonical_session.resolved_id via session.resume
    let resume_client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: base_url,
        username: Some("justin".to_string()),
        password: Some("secret".to_string()),
        token: None,
        profile: Some("proxmox-bot".to_string()),
        resume_bot_chat: true,
    })
    .await
    .expect("connect resume bot chat");
    resume_client.initialize().await.expect("init");
    let resumed_sess = resume_client
        .session_new("/workspace".to_string())
        .await
        .expect("resume session_new");
    assert_eq!(resumed_sess.session_id, "bot-chat-live-1");
    assert_eq!(
        state.resumed_sessions.lock().unwrap().as_slice(),
        &["bot-chat-live-1".to_string()]
    );
    let _ = resume_client.close().await;
}

#[derive(Deserialize)]
struct NativeAuthorizeQuery {
    provider: String,
    code_challenge: String,
    code_challenge_method: String,
    redirect_uri: String,
    state: String,
}

#[derive(Deserialize)]
struct NativeTokenBody {
    code: String,
    code_verifier: String,
}

#[tokio::test]
async fn hermes_gateway_supports_headless_native_pkce_login() {
    use sha2::{Digest, Sha256};

    let expected_challenge: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
    let challenge_auth = expected_challenge.clone();
    let challenge_token = expected_challenge.clone();

    let router = Router::new()
        .route("/api/auth/providers", get(providers))
        .route(
            "/auth/native/authorize",
            get(move |Query(q): Query<NativeAuthorizeQuery>| {
                let challenge_auth = challenge_auth.clone();
                async move {
                    assert_eq!(q.provider, "local-pw");
                    assert_eq!(q.code_challenge_method, "S256");
                    *challenge_auth.lock().unwrap() =
                        Some((q.code_challenge, format!("{}?code=auth-code-1&state={}", q.redirect_uri, q.state)));
                    (
                        StatusCode::FOUND,
                        [
                            (axum::http::header::LOCATION, "/login"),
                            (
                                axum::http::header::SET_COOKIE,
                                "hermes_pkce=broker-1; Path=/; HttpOnly",
                            ),
                        ],
                    )
                }
            }),
        )
        .route(
            "/auth/password-login",
            post({
                let challenge_login = expected_challenge.clone();
                move |headers: HeaderMap, Json(body): Json<LoginBody>| {
                    let challenge_login = challenge_login.clone();
                    async move {
                        let has_broker = headers
                            .get(axum::http::header::COOKIE)
                            .and_then(|v| v.to_str().ok())
                            .map(|s| s.contains("hermes_pkce=broker-1"))
                            .unwrap_or(false);
                        if !has_broker {
                            return (
                                StatusCode::FORBIDDEN,
                                Json(json!({ "detail": "browser login disabled in headless mode" })),
                            )
                                .into_response();
                        }
                        if body.username != "justim" || body.password != "secret" {
                            return (
                                StatusCode::UNAUTHORIZED,
                                Json(json!({ "detail": "Invalid credentials" })),
                            )
                                .into_response();
                        }
                        let next = challenge_login
                            .lock()
                            .unwrap()
                            .as_ref()
                            .map(|(_, u)| u.clone())
                            .unwrap_or_default();
                        (StatusCode::OK, Json(json!({ "ok": true, "next": next }))).into_response()
                    }
                }
            }),
        )
        .route(
            "/auth/native/token",
            post(move |Json(body): Json<NativeTokenBody>| {
                let challenge_token = challenge_token.clone();
                async move {
                    if body.code != "auth-code-1" {
                        return (StatusCode::BAD_REQUEST, Json(json!({ "detail": "bad code" })))
                            .into_response();
                    }
                    let expected = challenge_token
                        .lock()
                        .unwrap()
                        .as_ref()
                        .map(|(c, _)| c.clone())
                        .unwrap_or_default();
                    let digest = Sha256::digest(body.code_verifier.as_bytes());
                    let actual = {
                        const TABLE: &[u8; 64] =
                            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
                        let mut out = String::new();
                        for chunk in digest.chunks(3) {
                            let b0 = chunk[0] as u32;
                            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
                            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
                            let triple = (b0 << 16) | (b1 << 8) | b2;
                            out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
                            out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
                            if chunk.len() > 1 {
                                out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
                            }
                            if chunk.len() > 2 {
                                out.push(TABLE[(triple & 0x3f) as usize] as char);
                            }
                        }
                        out
                    };
                    if actual != expected {
                        return (StatusCode::BAD_REQUEST, Json(json!({ "detail": "pkce mismatch" })))
                            .into_response();
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "access_token": "bearer-xyz",
                            "token_type": "Bearer",
                        })),
                    )
                        .into_response()
                }
            }),
        )
        .route(
            "/api/auth/ws-ticket",
            post(|headers: HeaderMap| async move {
                let auth = headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth != "Bearer bearer-xyz" {
                    return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad bearer" })))
                        .into_response();
                }
                (
                    StatusCode::OK,
                    Json(json!({ "ticket": "ticket-native", "ttl_seconds": 30 })),
                )
                    .into_response()
            }),
        )
        .route(
            "/api/ws",
            get(|ws: WebSocketUpgrade, Query(q): Query<WsQuery>| async move {
                if q.ticket.as_deref() != Some("ticket-native") {
                    return (StatusCode::UNAUTHORIZED, "bad ticket").into_response();
                }
                ws.on_upgrade(|socket| handle_ws(socket, Arc::new(MockGatewayState::default())))
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let base_url = format!("http://{}", addr);

    let client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: base_url,
        username: Some("justim".to_string()),
        password: Some("secret".to_string()),
        token: None,
        profile: None,
        resume_bot_chat: false,
    })
    .await
    .expect("connect headless native PKCE gateway");

    let init = client.initialize().await.expect("initialize");
    assert_eq!(
        init.agent_info.as_ref().map(|a| a.name.as_str()),
        Some("Hermes Gateway")
    );
    let sess = client.session_new("/workspace".to_string()).await.expect("session_new");
    assert_eq!(sess.session_id, "hermes-sess-1");

    let opts = sess.resolved_config_options();
    assert_eq!(opts.len(), 2);
    assert_eq!(opts[0].id, "model");
    assert_eq!(opts[0].current_value, "openai/DeepSeek-V4-Flash");
    assert_eq!(opts[0].options.len(), 2);
    assert_eq!(opts[1].id, "profile");

    let updated_opts = client
        .set_config_option(
            sess.session_id.clone(),
            "model".to_string(),
            "anthropic/claude-opus-4.6".to_string(),
        )
        .await
        .expect("set_config_option");
    assert_eq!(updated_opts.len(), 2);
    assert_eq!(updated_opts[0].current_value, "anthropic/claude-opus-4.6");
    let _ = client.close().await;
}

#[tokio::test]
async fn hermes_gateway_answers_pings_and_auto_reconnects_after_drop() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let conn_count = Arc::new(AtomicUsize::new(0));
    let resumed_sessions = Arc::new(Mutex::new(Vec::<String>::new()));

    let conn_count_ws = conn_count.clone();
    let resumed_ws = resumed_sessions.clone();

    let router = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| {
            let conn_num = conn_count_ws.fetch_add(1, Ordering::SeqCst) + 1;
            let resumed_ws = resumed_ws.clone();
            async move {
                ws.on_upgrade(move |socket| async move {
                    let (mut sender, mut receiver) = socket.split();
                    if conn_num == 1 {
                        // Send a WS Ping + 50 background noise events for an unrelated session
                        let _ = sender.send(WsMessage::Ping(vec![1, 2, 3].into())).await;
                        for i in 0..50 {
                            let noise = json!({
                                "jsonrpc": "2.0",
                                "method": "event",
                                "params": {
                                    "type": "message.delta",
                                    "session_id": "other-session",
                                    "payload": { "text": format!("noise-{}", i) }
                                }
                            });
                            let _ = sender.send(WsMessage::Text(noise.to_string().into())).await;
                        }
                    }

                    while let Some(Ok(msg)) = receiver.next().await {
                        let WsMessage::Text(text) = msg else {
                            continue;
                        };
                        let Ok(req) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        let id = req.get("id").cloned().unwrap_or(Value::Null);
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let params = req.get("params").cloned().unwrap_or(Value::Null);

                        match method {
                            "profiles.list" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "profiles": [] }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "session.create" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "session_id": "sess-reconn-1" }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                                // Forcibly drop the first socket right after session.create
                                // (and model.options) or after a short moment: drop on model.options!
                            }
                            "model.options" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "model": "m1", "providers": [] }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                                if conn_num == 1 {
                                    // Drop connection #1 to simulate network/host abort
                                    let _ = sender.close().await;
                                    break;
                                }
                            }
                            "session.resume" => {
                                let sid = params
                                    .get("session_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                resumed_ws.lock().unwrap().push(sid.clone());
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "session_id": sid }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "prompt.submit" => {
                                let sid = params
                                    .get("session_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("sess-reconn-1");
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "method": "event",
                                            "params": {
                                                "type": "message.complete",
                                                "session_id": sid,
                                                "payload": { "text": "Recovered!" }
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            _ => {}
                        }
                    }
                })
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: format!("http://{}", addr),
        username: None,
        password: None,
        token: Some("tok".to_string()),
        profile: None,
        resume_bot_chat: false,
    })
    .await
    .expect("connect");

    client.initialize().await.expect("init");
    let sess = client.session_new("/workspace".to_string()).await.expect("session_new");
    assert_eq!(sess.session_id, "sess-reconn-1");

    // Wait briefly for connection #1 to close on the server side
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;

    // Next prompt should transparently reconnect, resume sess-reconn-1, and succeed
    let updates = Arc::new(Mutex::new(Vec::new()));
    let updates_cb = updates.clone();
    let res = client
        .prompt_streaming_with_handlers(
            sess.session_id.clone(),
            "hello after drop".to_string(),
            move |u| updates_cb.lock().unwrap().push(u),
            None,
            None,
        )
        .await
        .expect("prompt after reconnect");
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(conn_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        resumed_sessions.lock().unwrap().as_slice(),
        &["sess-reconn-1".to_string()]
    );
    assert!(updates.lock().unwrap().iter().any(|u| matches!(
        u,
        SessionUpdate::TextDelta { delta } if delta == "Recovered!"
    )));

    let _ = client.close().await;
}

#[tokio::test]
async fn hermes_gateway_uploads_images_and_audio_before_prompt_submit() {
    let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_ws = calls.clone();

    let router = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| {
            let calls_ws = calls_ws.clone();
            async move {
                ws.on_upgrade(move |socket| async move {
                    let (mut sender, mut receiver) = socket.split();
                    while let Some(Ok(WsMessage::Text(text))) = receiver.next().await {
                        let Ok(req) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        let id = req.get("id").cloned().unwrap_or(Value::Null);
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let params = req.get("params").cloned().unwrap_or(Value::Null);
                        calls_ws
                            .lock()
                            .unwrap()
                            .push((method.to_string(), params.clone()));

                        match method {
                            "profiles.list" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "profiles": [] } })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                            }
                            "session.create" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "session_id": "sess-media-1" }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "model.options" | "config.get" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                            }
                            "image.attach_bytes" | "media.attach_bytes" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "attached": true,
                                                "path": "cache/images/upload-1.png",
                                                "mime": "image/png"
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "prompt.submit" => {
                                let sid = params
                                    .get("session_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("sess-media-1");
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "method": "event",
                                            "params": {
                                                "type": "message.complete",
                                                "session_id": sid,
                                                "payload": { "text": "I can see the screenshot!" }
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            _ => {}
                        }
                    }
                })
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: format!("http://{}", addr),
        username: None,
        password: None,
        token: Some("tok".to_string()),
        profile: None,
        resume_bot_chat: false,
    })
    .await
    .expect("connect");

    let init = client.initialize().await.expect("init");
    assert!(
        init.supports_image_prompts(),
        "Hermes Gateway should advertise image prompt support"
    );
    assert!(
        init.supports_audio_prompts(),
        "Hermes Gateway should advertise audio prompt support"
    );

    let sess = client
        .session_new("/workspace".to_string())
        .await
        .expect("session_new");

    let updates = Arc::new(Mutex::new(Vec::new()));
    let updates_cb = updates.clone();
    let blocks = vec![
        helix_core::acp::protocol::PromptContentBlock::text("Check this UI screenshot"),
        helix_core::acp::protocol::PromptContentBlock::image("iVBORw0KGgo=", "image/png"),
        helix_core::acp::protocol::PromptContentBlock::audio("UklGRg==", "audio/wav"),
    ];
    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            sess.session_id.clone(),
            blocks,
            move |env| updates_cb.lock().unwrap().push(env.update),
            None,
            None,
        )
        .await
        .expect("prompt with image and audio");
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let recorded = calls.lock().unwrap().clone();
    let img_idx = recorded
        .iter()
        .position(|(m, _)| m == "image.attach_bytes")
        .expect("expected image.attach_bytes call");
    let media_idx = recorded
        .iter()
        .position(|(m, _)| m == "media.attach_bytes")
        .expect("expected media.attach_bytes call");
    let submit_idx = recorded
        .iter()
        .position(|(m, _)| m == "prompt.submit")
        .expect("expected prompt.submit call");

    assert!(img_idx < submit_idx, "image.attach_bytes must run before prompt.submit");
    assert!(media_idx < submit_idx, "media.attach_bytes must run before prompt.submit");

    let img_params = &recorded[img_idx].1;
    assert_eq!(img_params["session_id"], "sess-media-1");
    assert_eq!(img_params["content_base64"], "iVBORw0KGgo=");
    assert_eq!(img_params["ext"], "png");

    let media_params = &recorded[media_idx].1;
    assert_eq!(media_params["session_id"], "sess-media-1");
    assert_eq!(media_params["content_base64"], "UklGRg==");
    assert_eq!(media_params["ext"], "wav");

    assert!(updates.lock().unwrap().iter().any(|u| matches!(
        u,
        SessionUpdate::TextDelta { delta } if delta == "I can see the screenshot!"
    )));

    let _ = client.close().await;
}

#[tokio::test]
async fn hermes_gateway_forwards_profile_and_aborts_on_attach_error_or_disconnect() {
    // 1. Profile forwarding in image.attach_bytes and media.attach_bytes
    let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_ws = calls.clone();
    let fail_method: Arc<Mutex<Option<&'static str>>> = Arc::new(Mutex::new(None));
    let fail_method_ws = fail_method.clone();
    let disconnect_on_attach = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let disconnect_ws = disconnect_on_attach.clone();

    let router = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| {
            let calls_ws = calls_ws.clone();
            let fail_method_ws = fail_method_ws.clone();
            let disconnect_ws = disconnect_ws.clone();
            async move {
                ws.on_upgrade(move |socket| async move {
                    let (mut sender, mut receiver) = socket.split();
                    while let Some(Ok(WsMessage::Text(text))) = receiver.next().await {
                        let Ok(req) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        let id = req.get("id").cloned().unwrap_or(Value::Null);
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let params = req.get("params").cloned().unwrap_or(Value::Null);
                        calls_ws
                            .lock()
                            .unwrap()
                            .push((method.to_string(), params.clone()));

                        match method {
                            "profiles.list" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "profiles": [
                                                    { "name": "proxmox-bot", "display_name": "Proxmox Bot", "is_default": false }
                                                ]
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "session.create" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "session_id": "sess-prof-1" }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            "model.options" | "config.get" => {
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                            }
                            "image.attach_bytes" | "media.attach_bytes" => {
                                if disconnect_ws.load(std::sync::atomic::Ordering::SeqCst) {
                                    // Drop connection mid-attach without replying.
                                    let _ = sender.send(WsMessage::Close(None)).await;
                                    break;
                                }
                                if fail_method_ws.lock().unwrap().as_deref() == Some(method) {
                                    let _ = sender
                                        .send(WsMessage::Text(
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": {
                                                    "code": -32000,
                                                    "message": format!("{} failed: quota exceeded", method)
                                                }
                                            })
                                            .to_string()
                                            .into(),
                                        ))
                                        .await;
                                } else {
                                    let _ = sender
                                        .send(WsMessage::Text(
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": { "attached": true, "path": "cache/ok.bin" }
                                            })
                                            .to_string()
                                            .into(),
                                        ))
                                        .await;
                                }
                            }
                            "prompt.submit" => {
                                let sid = params
                                    .get("session_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("sess-prof-1");
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                                let _ = sender
                                    .send(WsMessage::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "method": "event",
                                            "params": {
                                                "type": "message.complete",
                                                "session_id": sid,
                                                "payload": { "text": "ok" }
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                            }
                            _ => {}
                        }
                    }
                })
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let client = AcpClient::hermes_gateway(HermesGatewayConfig {
        url: format!("http://{}", addr),
        username: None,
        password: None,
        token: Some("tok".to_string()),
        profile: Some("proxmox-bot".to_string()),
        resume_bot_chat: false,
    })
    .await
    .expect("connect");

    client.initialize().await.expect("init");
    let sess = client.session_new("/workspace".to_string()).await.expect("session_new");

    // 1. Happy path verifies profile forwarding on both attach calls
    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            sess.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("With profile"),
                helix_core::acp::protocol::PromptContentBlock::image("iVBORw0KGgo=", "image/png"),
                helix_core::acp::protocol::PromptContentBlock::audio("UklGRg==", "audio/wav"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect("prompt with profile");
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    {
        let recorded = calls.lock().unwrap();
        let img_params = &recorded
            .iter()
            .find(|(m, _)| m == "image.attach_bytes")
            .expect("image.attach_bytes")
            .1;
        assert_eq!(img_params["profile"], "proxmox-bot");
        let media_params = &recorded
            .iter()
            .find(|(m, _)| m == "media.attach_bytes")
            .expect("media.attach_bytes")
            .1;
        assert_eq!(media_params["profile"], "proxmox-bot");
    }

    // 2. JSON-RPC error on image.attach_bytes aborts before prompt.submit
    calls.lock().unwrap().clear();
    *fail_method.lock().unwrap() = Some("image.attach_bytes");
    let err = client
        .prompt_blocks_streaming_with_envelope_handlers(
            sess.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("Should abort"),
                helix_core::acp::protocol::PromptContentBlock::image("iVBORw0KGgo=", "image/png"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect_err("image.attach_bytes error must abort prompt");
    assert!(
        err.to_string().contains("image.attach_bytes failed: quota exceeded"),
        "unexpected error: {}",
        err
    );
    assert!(
        !calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"),
        "prompt.submit must not be called when image.attach_bytes fails"
    );

    // 3. JSON-RPC error on media.attach_bytes aborts before prompt.submit
    calls.lock().unwrap().clear();
    *fail_method.lock().unwrap() = Some("media.attach_bytes");
    let err = client
        .prompt_blocks_streaming_with_envelope_handlers(
            sess.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("Should abort audio"),
                helix_core::acp::protocol::PromptContentBlock::audio("UklGRg==", "audio/wav"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect_err("media.attach_bytes error must abort prompt");
    assert!(
        err.to_string().contains("media.attach_bytes failed: quota exceeded"),
        "unexpected error: {}",
        err
    );
    assert!(
        !calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"),
        "prompt.submit must not be called when media.attach_bytes fails"
    );

    // 4. WS disconnect mid-attach aborts with error and never calls prompt.submit
    calls.lock().unwrap().clear();
    *fail_method.lock().unwrap() = None;
    disconnect_on_attach.store(true, std::sync::atomic::Ordering::SeqCst);
    let err = client
        .prompt_blocks_streaming_with_envelope_handlers(
            sess.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("Disconnect mid-attach"),
                helix_core::acp::protocol::PromptContentBlock::image("iVBORw0KGgo=", "image/png"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect_err("WS disconnect mid-attach must fail");
    assert!(
        !err.to_string().is_empty(),
        "expected non-empty transport error on WS disconnect"
    );
    assert!(
        !calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"),
        "prompt.submit must not be called when WS disconnects mid-attach"
    );

    let _ = client.close().await;
}

#[tokio::test]
async fn hermes_remote_fs_local_first_fallback_and_session_switching() {
    #[derive(Deserialize)]
    struct FsQuery {
        path: String,
        profile: Option<String>,
        session_id: Option<String>,
    }

    let remote_hits: Arc<Mutex<Vec<(String, String, Option<String>, Option<String>)>>> =
        Arc::new(Mutex::new(Vec::new()));

    let hits_text = remote_hits.clone();
    let hits_img = remote_hits.clone();
    let hits_dl = remote_hits.clone();

    let app = Router::new()
        .route(
            "/api/fs/read-text",
            get(move |headers: HeaderMap, Query(q): Query<FsQuery>| {
                let hits = hits_text.clone();
                async move {
                    let auth = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer secret-hermes-tok" {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    hits.lock().unwrap().push((
                        "read-text".to_string(),
                        q.path.clone(),
                        q.profile.clone(),
                        q.session_id.clone(),
                    ));
                    if q.path == "src/app/s/schedule/new/service-combobox.tsx" {
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "path": "/home/justim/app/src/app/s/schedule/new/service-combobox.tsx",
                                "text": "export function ServiceCombobox() { return null; }\n",
                                "byteSize": 49,
                                "language": "tsx",
                                "binary": false,
                                "truncated": false
                            })),
                        )
                            .into_response();
                    }
                    (StatusCode::NOT_FOUND, Json(json!({ "detail": "Not found" }))).into_response()
                }
            }),
        )
        .route(
            "/api/fs/read-data-url",
            get(move |headers: HeaderMap, Query(q): Query<FsQuery>| {
                let hits = hits_img.clone();
                async move {
                    let auth = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer secret-hermes-tok" {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    hits.lock().unwrap().push((
                        "read-data-url".to_string(),
                        q.path.clone(),
                        q.profile.clone(),
                        q.session_id.clone(),
                    ));
                    if q.path == "/tmp/booking-form-closed.png" {
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "dataUrl": "data:image/png;base64,iVBORw0KGgo=",
                                "path": "/tmp/booking-form-closed.png"
                            })),
                        )
                            .into_response();
                    }
                    (StatusCode::NOT_FOUND, Json(json!({ "detail": "Not found" }))).into_response()
                }
            }),
        )
        .route(
            "/api/fs/download",
            get(move |headers: HeaderMap, Query(q): Query<FsQuery>| {
                let hits = hits_dl.clone();
                async move {
                    let auth = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer secret-hermes-tok" {
                        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
                    }
                    hits.lock().unwrap().push((
                        "download".to_string(),
                        q.path.clone(),
                        q.profile.clone(),
                        q.session_id.clone(),
                    ));
                    if q.path == "/tmp/booking-form-closed.png" {
                        return (
                            StatusCode::OK,
                            [
                                (axum::http::header::CONTENT_TYPE, "image/png"),
                                (
                                    axum::http::header::CONTENT_DISPOSITION,
                                    "attachment; filename=\"booking-form-closed.png\"",
                                ),
                            ],
                            vec![137u8, 80, 78, 71, 13, 10, 26, 10],
                        )
                            .into_response();
                    }
                    (StatusCode::NOT_FOUND, "not found").into_response()
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let tmp_root = std::env::temp_dir().join(format!(
        "helix-hermes-fs-test-{}-{}",
        std::process::id(),
        nanos
    ));
    let workspace_dir = tmp_root.join("workspace");
    let downloads_dir = tmp_root.join("downloads");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    std::fs::write(workspace_dir.join("local-only.txt"), "hello from local disk").unwrap();

    let db = helix_core::db::init_memory_db().await.unwrap();
    let secret_store = helix_core::secrets::SecretStore::ephemeral();
    secret_store
        .create_secret(&db, "HermesTestToken", "secret-hermes-tok", "")
        .await
        .unwrap();

    let hermes_conn = helix_core::service::create_agent_connection(
        &db,
        "Hermes Remote".to_string(),
        "hermes-gateway".to_string(),
        json!({
            "url": format!("http://{}", addr),
            "token": "{{secret:HermesTestToken}}",
            "profile": "dev"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let local_conn = helix_core::service::create_agent_connection(
        &db,
        "Local Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .unwrap();

    let project = helix_core::service::create_project(
        &db,
        "Test Project".to_string(),
        String::new(),
        String::new(),
        workspace_dir.to_string_lossy().to_string(),
        Some(hermes_conn.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();

    let session = helix_core::service::create_session(
        &db,
        Some(project.id.clone()),
        "Hermes Session".to_string(),
        Some(hermes_conn.id.clone()),
    )
    .await
    .unwrap();

    sqlx::query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("hermes-sid-99")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // 1. Local-first: file exists locally -> reads local disk without hitting remote Hermes.
    let local_file = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "local-only.txt".to_string(),
    )
    .await
    .expect("local file should be read first");
    assert_eq!(local_file.content, "hello from local disk");
    assert!(
        remote_hits.lock().unwrap().is_empty(),
        "local file read must not call remote Hermes API"
    );

    // 2. Remote text file fallback via `/api/fs/read-text` with session_id + profile.
    let remote_code = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "src/app/s/schedule/new/service-combobox.tsx".to_string(),
    )
    .await
    .expect("remote text file should fall back to Hermes API");
    assert!(remote_code.content.contains("ServiceCombobox"));
    assert_eq!(remote_code.language, "tsx");
    assert!(!remote_code.is_binary);
    {
        let hits = remote_hits.lock().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, "read-text");
        assert_eq!(hits[0].2.as_deref(), Some("dev"));
        assert_eq!(hits[0].3.as_deref(), Some("hermes-sid-99"));
    }

    // 3. Remote image fallback via `/api/fs/read-data-url`.
    let remote_img = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/tmp/booking-form-closed.png".to_string(),
    )
    .await
    .expect("remote image should fall back to Hermes API");
    assert_eq!(
        remote_img.image_data_url.as_deref(),
        Some("data:image/png;base64,iVBORw0KGgo=")
    );
    assert!(remote_img.is_binary);

    // 4. Remote download (base64 + save-to-dir).
    let dl = helix_core::service::read_session_workspace_file_for_download_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/tmp/booking-form-closed.png".to_string(),
    )
    .await
    .expect("remote download should succeed");
    assert_eq!(dl.name, "booking-form-closed.png");
    assert_eq!(dl.mime_type, "image/png");
    assert_eq!(dl.size_bytes, 8);

    let saved = helix_core::service::save_session_workspace_file_to_dir_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/tmp/booking-form-closed.png".to_string(),
        &downloads_dir,
    )
    .await
    .expect("remote save-to-dir should succeed");
    assert_eq!(saved.file_name, "booking-form-closed.png");
    assert_eq!(saved.size_bytes, 8);
    assert!(std::path::Path::new(&saved.saved_path).exists());

    // 5. Session switched from Hermes to a local agent:
    //    local file still reads locally, and missing local file still falls back to Hermes!
    sqlx::query("UPDATE sessions SET agent_connection_id = ? WHERE id = ?")
        .bind(&local_conn.id)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let switched_img = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/tmp/booking-form-closed.png".to_string(),
    )
    .await
    .expect("session switched to local agent should still fall back to Hermes for remote files");
    assert_eq!(
        switched_img.image_data_url.as_deref(),
        Some("data:image/png;base64,iVBORw0KGgo=")
    );

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn hermes_remote_file_retries_without_session_id_on_session_not_found() {
    use axum::extract::Query;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::{Json, Router};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    let hits: Arc<Mutex<Vec<(String, Option<String>)>>> = Arc::new(Mutex::new(Vec::new()));
    let hits_text = hits.clone();
    let hits_img = hits.clone();
    let hits_dl = hits.clone();

    let app = Router::new()
        .route(
            "/api/fs/read-text",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let hits = hits_text.clone();
                async move {
                    let sid = q.get("session_id").cloned();
                    hits.lock().unwrap().push(("read-text".to_string(), sid.clone()));
                    if sid.is_some() {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({ "detail": "Session not found" })),
                        )
                            .into_response();
                    }
                    let path = q.get("path").cloned().unwrap_or_default();
                    Json(serde_json::json!({
                        "binary": false,
                        "byteSize": 18,
                        "language": "text",
                        "path": path,
                        "text": "sk-litellm-secret\n",
                        "truncated": false
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/api/fs/read-data-url",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let hits = hits_img.clone();
                async move {
                    let sid = q.get("session_id").cloned();
                    hits.lock()
                        .unwrap()
                        .push(("read-data-url".to_string(), sid.clone()));
                    if sid.is_some() {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({ "detail": "Session not found" })),
                        )
                            .into_response();
                    }
                    let path = q.get("path").cloned().unwrap_or_default();
                    Json(serde_json::json!({
                        "path": path,
                        "byteSize": 8,
                        "dataUrl": "data:image/png;base64,iVBORw0KGgo="
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/api/fs/download",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let hits = hits_dl.clone();
                async move {
                    let sid = q.get("session_id").cloned();
                    hits.lock()
                        .unwrap()
                        .push(("download".to_string(), sid.clone()));
                    if sid.is_some() {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({ "detail": "Session not found" })),
                        )
                            .into_response();
                    }
                    let mut headers = HeaderMap::new();
                    headers.insert(
                        axum::http::header::CONTENT_TYPE,
                        axum::http::HeaderValue::from_static("text/plain"),
                    );
                    headers.insert(
                        axum::http::header::CONTENT_DISPOSITION,
                        axum::http::HeaderValue::from_static(
                            "attachment; filename=\"hindsight_litellm_key.txt\"",
                        ),
                    );
                    (headers, b"sk-litellm-secret\n".to_vec()).into_response()
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let tmp_root = std::env::temp_dir().join(format!(
        "helix-hermes-retry-test-{}-{}",
        std::process::id(),
        nanos
    ));
    let workspace_dir = tmp_root.join("workspace");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    let db = helix_core::db::init_memory_db().await.unwrap();
    let secret_store = helix_core::secrets::SecretStore::ephemeral();

    let hermes_conn = helix_core::service::create_agent_connection(
        &db,
        "Hermes Remote".to_string(),
        "hermes-gateway".to_string(),
        serde_json::json!({
            "url": format!("http://{}", addr),
            "token": "test-bearer-token"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let project = helix_core::service::create_project(
        &db,
        "Test Project".to_string(),
        String::new(),
        String::new(),
        workspace_dir.to_string_lossy().to_string(),
        Some(hermes_conn.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();

    let session = helix_core::service::create_session(
        &db,
        Some(project.id.clone()),
        "Hermes Session".to_string(),
        Some(hermes_conn.id.clone()),
    )
    .await
    .unwrap();

    sqlx::query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("ephemeral-missing-sid")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let txt = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/home/justim/.hermes/cache/scratch/hindsight_litellm_key.txt".to_string(),
    )
    .await
    .expect("read-text should succeed after retrying without session_id");
    assert_eq!(txt.content, "sk-litellm-secret\n");

    let img = helix_core::service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/home/justim/screenshot.png".to_string(),
    )
    .await
    .expect("read-data-url should succeed after retrying without session_id");
    assert_eq!(
        img.image_data_url.as_deref(),
        Some("data:image/png;base64,iVBORw0KGgo=")
    );

    let dl = helix_core::service::read_session_workspace_file_for_download_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "/home/justim/.hermes/cache/scratch/hindsight_litellm_key.txt".to_string(),
    )
    .await
    .expect("download should succeed after retrying without session_id");
    assert_eq!(dl.name, "hindsight_litellm_key.txt");

    {
        let recorded = hits.lock().unwrap();
        assert_eq!(
            recorded.as_slice(),
            &[
                ("read-text".to_string(), Some("ephemeral-missing-sid".to_string())),
                ("read-text".to_string(), None),
                ("read-data-url".to_string(), Some("ephemeral-missing-sid".to_string())),
                ("read-data-url".to_string(), None),
                ("download".to_string(), Some("ephemeral-missing-sid".to_string())),
                ("download".to_string(), None),
            ]
        );
    }

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn hermes_remote_directory_browsing_lists_default_cwd_and_subdirectories() {
    use axum::extract::Query;
    use axum::routing::get;
    use axum::{Json, Router};
    use std::collections::HashMap;

    let app = Router::new()
        .route(
            "/api/fs/default-cwd",
            get(|| async {
                Json(serde_json::json!({
                    "cwd": "/home/justim",
                    "branch": null
                }))
            }),
        )
        .route(
            "/api/fs/list",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                let path = q.get("path").cloned().unwrap_or_default();
                match path.as_str() {
                    "/home/justim" => Json(serde_json::json!({
                        "entries": [
                            { "name": "notes.md", "path": "/home/justim/notes.md", "isDirectory": false },
                            { "name": ".hermes", "path": "/home/justim/.hermes", "isDirectory": true }
                        ]
                    })),
                    "/home/justim/.hermes/cache/scratch" => Json(serde_json::json!({
                        "entries": [
                            {
                                "name": "hindsight_litellm_key.txt",
                                "path": "/home/justim/.hermes/cache/scratch/hindsight_litellm_key.txt",
                                "isDirectory": false
                            }
                        ]
                    })),
                    _ => Json(serde_json::json!({
                        "entries": [],
                        "error": "not-found"
                    })),
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let db = helix_core::db::init_memory_db().await.unwrap();
    let secret_store = helix_core::secrets::SecretStore::ephemeral();

    let hermes_conn = helix_core::service::create_agent_connection(
        &db,
        "Hermes Remote".to_string(),
        "hermes-gateway".to_string(),
        serde_json::json!({
            "url": format!("http://{}", addr),
            "token": "test-bearer-token"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    // Project has a local Windows path, so default remote cwd must come from `/api/fs/default-cwd`.
    let project = helix_core::service::create_project(
        &db,
        "Local Windows Project".to_string(),
        String::new(),
        String::new(),
        r"C:\dev\helix-acp".to_string(),
        Some(hermes_conn.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();

    let session = helix_core::service::create_session(
        &db,
        Some(project.id.clone()),
        "Hermes Session".to_string(),
        Some(hermes_conn.id.clone()),
    )
    .await
    .unwrap();

    let root_listing = helix_core::service::list_session_remote_directory_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        None,
    )
    .await
    .expect("default remote directory listing should succeed");
    assert_eq!(root_listing.path, "/home/justim");
    assert_eq!(root_listing.parent_path.as_deref(), Some("/home"));
    assert_eq!(root_listing.default_path, "/home/justim");
    assert_eq!(root_listing.entries.len(), 2);
    // Directories sorted before files
    assert_eq!(root_listing.entries[0].name, ".hermes");
    assert!(root_listing.entries[0].is_directory);
    assert_eq!(root_listing.entries[1].name, "notes.md");
    assert!(!root_listing.entries[1].is_directory);

    let scratch_listing = helix_core::service::list_session_remote_directory_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        Some("/home/justim/.hermes/cache/scratch".to_string()),
    )
    .await
    .expect("subdirectory listing should succeed");
    assert_eq!(scratch_listing.path, "/home/justim/.hermes/cache/scratch");
    assert_eq!(
        scratch_listing.parent_path.as_deref(),
        Some("/home/justim/.hermes/cache")
    );
    assert_eq!(scratch_listing.entries.len(), 1);
    assert_eq!(scratch_listing.entries[0].name, "hindsight_litellm_key.txt");
}
