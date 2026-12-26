use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::stream::SplitSink;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use uuid::Uuid;

use crate::acp::transports::{
    Result, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesGatewayConfig {
    pub url: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub resume_bot_chat: bool,
}

type WsSink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, WsMessage>;

struct LiveConnection {
    sink: Arc<Mutex<WsSink>>,
    frames_tx: broadcast::Sender<Option<Value>>,
    closed: Arc<AtomicBool>,
    reader_task: JoinHandle<()>,
    heartbeat_task: JoinHandle<()>,
}

impl LiveConnection {
    async fn open(config: &HermesGatewayConfig) -> Result<Self> {
        let base_url = normalize_base_url(&config.url)?;
        let auth_param = resolve_ws_auth_param(&base_url, config).await?;
        let ws_base = to_ws_base(&base_url);

        let mut ws_url = reqwest::Url::parse(&format!("{}/api/ws", ws_base))
            .map_err(|e| TransportError::Agent(format!("Invalid WebSocket URL: {}", e)))?;
        if let Some((k, v)) = auth_param {
            ws_url.query_pairs_mut().append_pair(&k, &v);
        }

        let (ws_stream, _) = connect_async(ws_url.as_str()).await?;
        let (sink, mut stream) = ws_stream.split();
        let sink = Arc::new(Mutex::new(sink));
        let (frames_tx, _) = broadcast::channel::<Option<Value>>(256);
        let closed = Arc::new(AtomicBool::new(false));

        let reader_sink = sink.clone();
        let reader_tx = frames_tx.clone();
        let reader_closed = closed.clone();
        let reader_task = tokio::spawn(async move {
            while let Some(item) = stream.next().await {
                match item {
                    Ok(WsMessage::Ping(data)) => {
                        let mut guard = reader_sink.lock().await;
                        if guard.send(WsMessage::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Ok(WsMessage::Text(text)) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&text) {
                            let _ = reader_tx.send(Some(val));
                        }
                    }
                    Ok(WsMessage::Close(_)) | Err(_) => break,
                    Ok(WsMessage::Pong(_)) | Ok(WsMessage::Binary(_)) | Ok(WsMessage::Frame(_)) => {}
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
            // Notify all active receivers that the WebSocket connection has closed.
            let _ = reader_tx.send(None);
        });

        let hb_sink = sink.clone();
        let hb_closed = closed.clone();
        let heartbeat_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(15));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip immediate first tick.
            interval.tick().await;
            let mut seq: u64 = 1;
            loop {
                interval.tick().await;
                if hb_closed.load(Ordering::SeqCst) {
                    break;
                }
                let ping_msg = json!({
                    "jsonrpc": "2.0",
                    "id": format!("hx-ping-{}", seq),
                    "method": "gateway.ping",
                    "params": {},
                })
                .to_string();
                seq += 1;
                let mut guard = hb_sink.lock().await;
                if guard.send(WsMessage::Text(ping_msg.into())).await.is_err() {
                    hb_closed.store(true, Ordering::SeqCst);
                    break;
                }
            }
        });

        Ok(Self {
            sink,
            frames_tx,
            closed,
            reader_task,
            heartbeat_task,
        })
    }

    async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.heartbeat_task.abort();
        self.reader_task.abort();
        let mut guard = self.sink.lock().await;
        let _ = guard.close().await;
    }
}

impl Drop for LiveConnection {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        self.heartbeat_task.abort();
        self.reader_task.abort();
    }
}

pub struct HermesGatewayTransport {
    config: HermesGatewayConfig,
    conn: Mutex<LiveConnection>,
    next_gw_id: AtomicU64,
    active_profile: Mutex<Option<String>>,
    session_map: Mutex<HashMap<String, String>>,
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn normalize_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(TransportError::Agent(
            "Hermes Gateway URL is required".to_string(),
        ));
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(TransportError::Agent(
            "Hermes Gateway URL must start with http:// or https://".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

fn to_ws_base(http_base: &str) -> String {
    if let Some(rest) = http_base.strip_prefix("https://") {
        format!("wss://{}", rest)
    } else if let Some(rest) = http_base.strip_prefix("http://") {
        format!("ws://{}", rest)
    } else {
        http_base.to_string()
    }
}

fn base64url_no_pad(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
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
}

fn extract_injected_session_token(html: &str) -> Option<String> {
    let marker = "__HERMES_SESSION_TOKEN__";
    let idx = html.find(marker)?;
    let rest = &html[idx + marker.len()..];
    let eq_idx = rest.find('=')?;
    let after_eq = rest[eq_idx + 1..].trim_start();
    let quote = after_eq.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let inner = &after_eq[1..];
    let end_idx = inner.find(quote)?;
    let tok = inner[..end_idx].trim();
    if tok.is_empty() {
        None
    } else {
        Some(tok.to_string())
    }
}

async fn resolve_ws_auth_param(
    base_url: &str,
    config: &HermesGatewayConfig,
) -> Result<Option<(String, String)>> {
    if let Some(tok) = config
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(Some(("token".to_string(), tok.to_string())));
    }

    let client = reqwest::Client::builder()
        .cookie_store(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()?;

    let username = config.username.as_deref().map(str::trim).unwrap_or("");
    let password = config.password.as_deref().unwrap_or("");

    if !username.is_empty() && !password.is_empty() {
        let mut provider_name = "password".to_string();
        if let Ok(resp) = client
            .get(format!("{}/api/auth/providers", base_url))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<Value>().await {
                    if let Some(list) = body.get("providers").and_then(|v| v.as_array()) {
                        if let Some(found) = list.iter().find(|p| {
                            p.get("supports_password")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false)
                        }) {
                            if let Some(name) = found.get("name").and_then(|v| v.as_str()) {
                                provider_name = name.to_string();
                            }
                        }
                    }
                }
            }
        }

        // Start RFC 8252 native-app PKCE flow so headless `hermes serve` sets the broker
        // PKCE cookie and returns a one-time loopback authorization code on password-login.
        let code_verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let code_challenge = base64url_no_pad(&Sha256::digest(code_verifier.as_bytes()));
        let pkce_state = Uuid::new_v4().simple().to_string();
        let redirect_uri = "http://127.0.0.1:49152/callback";
        let _ = client
            .get(format!("{}/auth/native/authorize", base_url))
            .query(&[
                ("provider", provider_name.as_str()),
                ("code_challenge", code_challenge.as_str()),
                ("code_challenge_method", "S256"),
                ("redirect_uri", redirect_uri),
                ("state", pkce_state.as_str()),
            ])
            .send()
            .await;

        let login_resp = client
            .post(format!("{}/auth/password-login", base_url))
            .json(&json!({
                "provider": provider_name,
                "username": username,
                "password": password,
                "next": "",
            }))
            .send()
            .await?;

        if login_resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(TransportError::Agent(
                "Hermes Gateway login failed: invalid username or password".to_string(),
            ));
        }
        if !login_resp.status().is_success() {
            let status = login_resp.status();
            let text = login_resp.text().await.unwrap_or_default();
            return Err(TransportError::Agent(format!(
                "Hermes Gateway login failed ({}): {}",
                status, text
            )));
        }

        let login_json: Value = login_resp.json().await.unwrap_or(Value::Null);
        let native_code = login_json
            .get("next")
            .and_then(|v| v.as_str())
            .and_then(|next_url| reqwest::Url::parse(next_url).ok())
            .and_then(|parsed| {
                parsed
                    .query_pairs()
                    .find(|(k, _)| k == "code")
                    .map(|(_, v)| v.into_owned())
            })
            .filter(|c| !c.is_empty());

        let ticket_resp = if let Some(code) = native_code {
            let token_resp = client
                .post(format!("{}/auth/native/token", base_url))
                .json(&json!({
                    "code": code,
                    "code_verifier": code_verifier,
                }))
                .send()
                .await?;
            if !token_resp.status().is_success() {
                let status = token_resp.status();
                let text = token_resp.text().await.unwrap_or_default();
                return Err(TransportError::Agent(format!(
                    "Hermes Gateway native token exchange failed ({}): {}",
                    status, text
                )));
            }
            let token_json: Value = token_resp.json().await?;
            let access_token = token_json
                .get("access_token")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    TransportError::Agent(
                        "Hermes Gateway native token response missing access_token".to_string(),
                    )
                })?;
            client
                .post(format!("{}/api/auth/ws-ticket", base_url))
                .bearer_auth(access_token)
                .send()
                .await?
        } else {
            client
                .post(format!("{}/api/auth/ws-ticket", base_url))
                .send()
                .await?
        };

        if !ticket_resp.status().is_success() {
            let status = ticket_resp.status();
            let text = ticket_resp.text().await.unwrap_or_default();
            return Err(TransportError::Agent(format!(
                "Hermes Gateway ws-ticket failed ({}): {}",
                status, text
            )));
        }
        let ticket_json: Value = ticket_resp.json().await?;
        let ticket = ticket_json
            .get("ticket")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                TransportError::Agent("Hermes Gateway ws-ticket response missing ticket".to_string())
            })?;
        return Ok(Some(("ticket".to_string(), ticket.to_string())));
    }

    // No explicit credentials: try ws-ticket first, then injected HTML token.
    if let Ok(ticket_resp) = client
        .post(format!("{}/api/auth/ws-ticket", base_url))
        .send()
        .await
    {
        if ticket_resp.status().is_success() {
            if let Ok(ticket_json) = ticket_resp.json::<Value>().await {
                if let Some(ticket) = ticket_json
                    .get("ticket")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    return Ok(Some(("ticket".to_string(), ticket.to_string())));
                }
            }
        }
    }

    if let Ok(html_resp) = client.get(format!("{}/", base_url)).send().await {
        if html_resp.status().is_success() {
            if let Ok(html) = html_resp.text().await {
                if let Some(tok) = extract_injected_session_token(&html) {
                    return Ok(Some(("token".to_string(), tok)));
                }
            }
        }
    }

    Ok(None)
}

async fn recv_frame(rx: &mut broadcast::Receiver<Option<Value>>) -> Option<Value> {
    loop {
        match rx.recv().await {
            Ok(Some(val)) => return Some(val),
            Ok(None) | Err(broadcast::error::RecvError::Closed) => return None,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
        }
    }
}

impl HermesGatewayTransport {
    pub async fn connect(config: HermesGatewayConfig) -> Result<Self> {
        let live = LiveConnection::open(&config).await?;
        let initial_profile = config
            .profile
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        Ok(Self {
            config,
            conn: Mutex::new(live),
            next_gw_id: AtomicU64::new(1),
            active_profile: Mutex::new(initial_profile),
            session_map: Mutex::new(HashMap::new()),
        })
    }

    fn next_id(&self) -> String {
        format!("hx-{}", self.next_gw_id.fetch_add(1, Ordering::SeqCst))
    }

    async fn resolve_hermes_sid(&self, acp_sid: &str) -> String {
        self.session_map
            .lock()
            .await
            .get(acp_sid)
            .cloned()
            .unwrap_or_else(|| acp_sid.to_string())
    }

    async fn ensure_connected(
        &self,
        acp_sid: Option<&str>,
    ) -> Result<(Arc<Mutex<WsSink>>, broadcast::Receiver<Option<Value>>)> {
        let mut conn_guard = self.conn.lock().await;
        if !conn_guard.closed.load(Ordering::SeqCst) {
            let rx = conn_guard.frames_tx.subscribe();
            return Ok((conn_guard.sink.clone(), rx));
        }

        // Reconnect seamlessly and best-effort resume the active Hermes session.
        conn_guard.shutdown().await;
        let fresh = LiveConnection::open(&self.config).await?;
        let sink = fresh.sink.clone();
        let mut rx = fresh.frames_tx.subscribe();
        *conn_guard = fresh;
        drop(conn_guard);

        if let Some(sid) = acp_sid.filter(|s| !s.is_empty()) {
            let hermes_sid = self.resolve_hermes_sid(sid).await;
            let active_prof = self.active_profile.lock().await.clone();
            let gw_id = self.next_id();
            let mut resume_params = json!({
                "session_id": hermes_sid,
                "omit_messages": true,
            });
            if let Some(prof) = active_prof {
                resume_params["profile"] = json!(prof);
            }
            let gw_req = json!({
                "jsonrpc": "2.0",
                "id": gw_id,
                "method": "session.resume",
                "params": resume_params,
            });
            let _ = self.send_on_sink(&sink, &gw_req, None).await;
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(frame) = recv_frame(&mut rx).await {
                    if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                        break;
                    }
                }
            })
            .await;
        }

        Ok((sink, rx))
    }

    async fn send_on_sink(
        &self,
        sink: &Arc<Mutex<WsSink>>,
        value: &Value,
        on_traffic: Option<&TrafficLogger>,
    ) -> Result<()> {
        let raw = value.to_string();
        if let Some(logger) = on_traffic {
            logger("outgoing", &raw);
        }
        let mut guard = sink.lock().await;
        guard.send(WsMessage::Text(raw.into())).await?;
        Ok(())
    }

    async fn fetch_profiles(&self, on_traffic: Option<&TrafficLogger>) -> Vec<Value> {
        let Ok((sink, mut rx)) = self.ensure_connected(None).await else {
            return Vec::new();
        };
        let gw_id = self.next_id();
        let req = json!({
            "jsonrpc": "2.0",
            "id": gw_id,
            "method": "profiles.list",
            "params": { "include_sessions": true }
        });
        if self.send_on_sink(&sink, &req, on_traffic).await.is_err() {
            return Vec::new();
        }
        let resp = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = recv_frame(&mut rx).await {
                if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                    if let Some(logger) = on_traffic {
                        logger("incoming", &frame.to_string());
                    }
                    return Some(frame);
                }
            }
            None
        })
        .await
        .ok()
        .flatten();

        resp.and_then(|f| {
            if f.get("error").is_some() {
                return None;
            }
            f.get("result")
                .and_then(|r| r.get("profiles"))
                .and_then(|v| v.as_array())
                .cloned()
        })
        .unwrap_or_default()
    }

    async fn open_hermes_session(
        &self,
        cwd: Option<&str>,
        profile: Option<&str>,
        profiles: &[Value],
        on_traffic: Option<&TrafficLogger>,
    ) -> Result<(String, Option<String>)> {
        let (sink, mut rx) = self.ensure_connected(None).await?;

        if self.config.resume_bot_chat {
            let target_row = profiles
                .iter()
                .find(|p| match profile {
                    Some(name) => p.get("name").and_then(|v| v.as_str()) == Some(name),
                    None => p.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false),
                })
                .or_else(|| profiles.first());

            let canonical_id = target_row
                .and_then(|p| p.get("canonical_session"))
                .and_then(|cs| {
                    cs.get("resolved_id")
                        .or_else(|| cs.get("id"))
                        .and_then(|v| v.as_str())
                })
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if let Some(cid) = canonical_id {
                let gw_id = self.next_id();
                let mut resume_params = json!({
                    "session_id": cid,
                    "omit_messages": true,
                });
                if let Some(prof) = profile {
                    resume_params["profile"] = json!(prof);
                }
                let gw_req = json!({
                    "jsonrpc": "2.0",
                    "id": gw_id,
                    "method": "session.resume",
                    "params": resume_params,
                });
                if self.send_on_sink(&sink, &gw_req, on_traffic).await.is_ok() {
                    while let Some(frame) = recv_frame(&mut rx).await {
                        if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                            if let Some(logger) = on_traffic {
                                logger("incoming", &frame.to_string());
                            }
                            if frame.get("error").is_none() {
                                let result = frame.get("result").cloned().unwrap_or(Value::Null);
                                if let Some(sid) = result
                                    .get("session_id")
                                    .or_else(|| result.get("sessionId"))
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                                {
                                    let model = result
                                        .get("info")
                                        .and_then(|i| i.get("model"))
                                        .and_then(|v| v.as_str())
                                        .map(String::from);
                                    return Ok((sid.to_string(), model));
                                }
                            }
                            break;
                        }
                    }
                }
            }
        }

        let gw_id = self.next_id();
        let mut create_params = serde_json::Map::new();
        if let Some(dir) = cwd
            .map(str::trim)
            .filter(|s| !s.is_empty() && !is_windows_drive_path(s))
        {
            create_params.insert("cwd".to_string(), json!(dir));
        }
        if let Some(prof) = profile {
            create_params.insert("profile".to_string(), json!(prof));
        }
        let gw_req = json!({
            "jsonrpc": "2.0",
            "id": gw_id,
            "method": "session.create",
            "params": Value::Object(create_params),
        });
        self.send_on_sink(&sink, &gw_req, on_traffic).await?;

        while let Some(frame) = recv_frame(&mut rx).await {
            if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                if let Some(logger) = on_traffic {
                    logger("incoming", &frame.to_string());
                }
                if let Some(err) = frame.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("session.create failed");
                    return Err(TransportError::Agent(msg.to_string()));
                }
                let result = frame.get("result").cloned().unwrap_or(Value::Null);
                let sid = result
                    .get("session_id")
                    .or_else(|| result.get("sessionId"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| {
                        TransportError::Agent(
                            "Hermes Gateway session.create missing session_id".to_string(),
                        )
                    })?
                    .to_string();
                let model = result
                    .get("info")
                    .and_then(|i| i.get("model"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                return Ok((sid, model));
            }
        }
        Err(TransportError::NoResponseDetails(
            "Hermes Gateway connection closed before session attach response".to_string(),
        ))
    }

    async fn fetch_config_options(
        &self,
        session_id: &str,
        active_profile: Option<&str>,
        profiles: &[Value],
        fallback_model: Option<&str>,
        on_traffic: Option<&TrafficLogger>,
    ) -> Vec<Value> {
        let Ok((sink, mut rx)) = self.ensure_connected(None).await else {
            return Vec::new();
        };
        let gw_id = self.next_id();
        let mut req_params = serde_json::Map::new();
        req_params.insert("session_id".to_string(), json!(session_id));
        if let Some(prof) = active_profile {
            req_params.insert("profile".to_string(), json!(prof));
        }
        let req = json!({
            "jsonrpc": "2.0",
            "id": gw_id,
            "method": "model.options",
            "params": Value::Object(req_params),
        });
        if self.send_on_sink(&sink, &req, on_traffic).await.is_err() {
            return Vec::new();
        }

        let resp = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = recv_frame(&mut rx).await {
                if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                    if let Some(logger) = on_traffic {
                        logger("incoming", &frame.to_string());
                    }
                    return Some(frame);
                }
            }
            None
        })
        .await
        .ok()
        .flatten();

        let Some(frame) = resp else {
            return Vec::new();
        };
        if frame.get("error").is_some() {
            return Vec::new();
        }
        let Some(result) = frame.get("result") else {
            return Vec::new();
        };

        let current_model = result
            .get("model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                fallback_model
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            });

        let current_provider = result
            .get("provider")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Current");

        let mut seen = HashSet::new();
        let mut choices: Vec<Value> = Vec::new();

        if let Some(providers) = result.get("providers").and_then(|v| v.as_array()) {
            for prov in providers {
                let prov_name = prov
                    .get("name")
                    .or_else(|| prov.get("slug"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Provider");
                if let Some(models) = prov.get("models").and_then(|v| v.as_array()) {
                    for m in models {
                        let model_id = m
                            .as_str()
                            .or_else(|| m.get("id").and_then(|v| v.as_str()))
                            .or_else(|| m.get("name").and_then(|v| v.as_str()))
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        if let Some(id) = model_id {
                            if seen.insert(id.to_string()) {
                                choices.push(json!({
                                    "value": id,
                                    "name": id,
                                    "group": prov_name,
                                }));
                            }
                        }
                    }
                }
            }
        }

        if let Some(ref cur) = current_model {
            if seen.insert(cur.clone()) {
                choices.insert(
                    0,
                    json!({
                        "value": cur,
                        "name": cur,
                        "group": current_provider,
                    }),
                );
            }
        }

        let mut config_options: Vec<Value> = Vec::new();
        if !choices.is_empty() {
            let current_val = current_model
                .or_else(|| {
                    choices
                        .first()
                        .and_then(|c| c.get("value").and_then(|v| v.as_str()))
                        .map(String::from)
                })
                .unwrap_or_default();

            config_options.push(json!({
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": current_val,
                "options": choices,
            }));
        }

        if !profiles.is_empty() {
            let mut profile_choices = Vec::new();
            let mut default_name: Option<String> = None;
            for p in profiles {
                let Some(name) = p
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                if p.get("is_default")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    && default_name.is_none()
                {
                    default_name = Some(name.to_string());
                }
                let display = p
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(name);
                profile_choices.push(json!({
                    "value": name,
                    "name": display,
                }));
            }
            if !profile_choices.is_empty() {
                let cur_prof = active_profile
                    .map(String::from)
                    .or(default_name)
                    .or_else(|| {
                        profile_choices
                            .first()
                            .and_then(|c| c.get("value").and_then(|v| v.as_str()))
                            .map(String::from)
                    })
                    .unwrap_or_default();
                config_options.push(json!({
                    "id": "profile",
                    "name": "Profile",
                    "category": "mode",
                    "type": "select",
                    "currentValue": cur_prof,
                    "options": profile_choices,
                }));
            }
        }

        config_options
    }
}

fn acp_result(id: &Value, result: Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
    .to_string()
}

fn acp_error(id: &Value, code: i32, message: impl Into<String>) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        },
    })
    .to_string()
}

fn acp_session_update(session_id: &str, update: Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": session_id,
            "update": update,
        },
    })
    .to_string()
}

struct PromptMediaBlock {
    kind: String,
    data_base64: String,
    mime_type: String,
}

fn extract_prompt_text(params: &Value) -> String {
    let Some(blocks) = params.get("prompt").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for block in blocks {
        if block.get("type").and_then(|v| v.as_str()) == Some("text") {
            if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                parts.push(text.to_string());
            }
        }
    }
    parts.join("\n")
}

fn extract_prompt_media_blocks(params: &Value) -> Vec<PromptMediaBlock> {
    let Some(blocks) = params.get("prompt").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for block in blocks {
        let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if kind != "image" && kind != "audio" {
            continue;
        }
        let data = block
            .get("data")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if data.is_empty() {
            continue;
        }
        let mime_type = block
            .get("mimeType")
            .or_else(|| block.get("mime_type"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if kind == "image" {
                "image/png"
            } else {
                "audio/mpeg"
            })
            .to_string();
        out.push(PromptMediaBlock {
            kind: kind.to_string(),
            data_base64: data.to_string(),
            mime_type,
        });
    }
    out
}

fn mime_to_extension(mime_type: &str, default_ext: &str) -> String {
    let normalized = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match normalized.as_str() {
        "image/png" => "png".to_string(),
        "image/jpeg" | "image/jpg" => "jpg".to_string(),
        "image/gif" => "gif".to_string(),
        "image/webp" => "webp".to_string(),
        "image/bmp" => "bmp".to_string(),
        "image/svg+xml" => "svg".to_string(),
        "audio/mpeg" | "audio/mp3" => "mp3".to_string(),
        "audio/wav" | "audio/x-wav" => "wav".to_string(),
        "audio/ogg" => "ogg".to_string(),
        "audio/webm" => "webm".to_string(),
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a".to_string(),
        "audio/flac" => "flac".to_string(),
        other => {
            if let Some((_, sub)) = other.split_once('/') {
                let cleaned: String = sub
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric())
                    .collect();
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
            default_ext.to_string()
        }
    }
}

fn extract_hermes_tool_id(payload: &Value) -> String {
    payload
        .get("tool_id")
        .or_else(|| payload.get("id"))
        .or_else(|| payload.get("tool_call_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}

fn extract_hermes_tool_raw_input(payload: &Value) -> Option<Value> {
    if let Some(args) = payload.get("args") {
        if let Some(obj) = args.as_object() {
            if !obj.is_empty() {
                return Some(args.clone());
            }
        } else if let Some(s) = args.as_str() {
            if !s.trim().is_empty() {
                return Some(args.clone());
            }
        }
    }
    if let Some(cmd) = payload.get("command").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        return Some(json!({ "command": cmd.trim() }));
    }
    if let Some(args_text) = payload.get("args_text").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        return Some(Value::String(args_text.trim().to_string()));
    }
    None
}

fn extract_hermes_tool_command_preview(raw_input: Option<&Value>) -> Option<String> {
    let input = raw_input?;
    if let Some(s) = input.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    for key in ["command", "cmd", "script", "path"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_hermes_tool_title(name: &str, payload: &Value, cmd_preview: Option<&str>) -> String {
    if let Some(preview) = payload
        .get("preview")
        .or_else(|| payload.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return preview.to_string();
    }
    if name == "terminal" {
        if let Some(cmd) = cmd_preview {
            let single_line = cmd.lines().next().unwrap_or(cmd).trim();
            let truncated = if single_line.chars().count() > 72 {
                format!("{}…", single_line.chars().take(71).collect::<String>())
            } else {
                single_line.to_string()
            };
            return format!("Ran {}", truncated);
        }
    }
    name.to_string()
}

fn extract_hermes_tool_output(payload: &Value) -> (Option<Value>, bool) {
    let exit_code = payload
        .get("result")
        .and_then(|r| r.get("exit_code"))
        .or_else(|| payload.get("exit_code"))
        .and_then(|v| v.as_i64());
    let is_failed = exit_code.is_some_and(|code| code != 0);

    if let Some(rt) = payload
        .get("result_text")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return (Some(Value::String(rt.to_string())), is_failed);
    }

    if let Some(res) = payload.get("result").filter(|v| !v.is_null()) {
        if res.is_string() || res.is_object() {
            return (Some(res.clone()), is_failed);
        }
    }

    for key in ["output", "summary", "inline_diff"] {
        if let Some(s) = payload
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return (Some(Value::String(s.to_string())), is_failed);
        }
    }

    (None, is_failed)
}

#[async_trait]
impl Transport for HermesGatewayTransport {
    async fn send(&self, message: String) -> Result<()> {
        let Ok(val) = serde_json::from_str::<Value>(&message) else {
            return Ok(());
        };
        if val.get("method").and_then(|v| v.as_str()) == Some("session/cancel") {
            let acp_sid = val
                .get("params")
                .and_then(|p| p.get("sessionId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !acp_sid.is_empty() {
                let (sink, _) = self.ensure_connected(Some(acp_sid)).await?;
                let hermes_sid = self.resolve_hermes_sid(acp_sid).await;
                let active_prof = self.active_profile.lock().await.clone();
                let mut interrupt_params = json!({ "session_id": hermes_sid });
                if let Some(prof) = active_prof {
                    interrupt_params["profile"] = json!(prof);
                }
                let gw_req = json!({
                    "jsonrpc": "2.0",
                    "id": self.next_id(),
                    "method": "session.interrupt",
                    "params": interrupt_params,
                });
                self.send_on_sink(&sink, &gw_req, None).await?;
            }
        }
        Ok(())
    }

    async fn recv(&self) -> Result<Option<String>> {
        let Ok((_, mut rx)) = self.ensure_connected(None).await else {
            return Ok(None);
        };
        Ok(recv_frame(&mut rx).await.map(|v| v.to_string()))
    }

    async fn request_response(&self, request: String) -> Result<String> {
        self.request_response_with_handlers(request, Box::new(|_| {}), None, None)
            .await
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String> {
        let req: Value = serde_json::from_str(&request)?;
        let acp_id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => Ok(acp_result(
                &acp_id,
                json!({
                    "protocolVersion": 1,
                    "agentInfo": {
                        "name": "Hermes Gateway",
                        "version": "1.0"
                    },
                    "agentCapabilities": {
                        "promptCapabilities": { "image": true, "audio": true }
                    }
                }),
            )),
            "session/set_config_option" => {
                let acp_sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let config_id = params
                    .get("configId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let value = params
                    .get("value")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                let profiles = self.fetch_profiles(on_traffic.as_ref()).await;

                if config_id == "profile" {
                    let next_prof = if value.trim().is_empty() {
                        None
                    } else {
                        Some(value.trim().to_string())
                    };
                    *self.active_profile.lock().await = next_prof.clone();
                    match self
                        .open_hermes_session(
                            None,
                            next_prof.as_deref(),
                            &profiles,
                            on_traffic.as_ref(),
                        )
                        .await
                    {
                        Ok((new_hermes_sid, fallback_model)) => {
                            self.session_map
                                .lock()
                                .await
                                .insert(acp_sid.clone(), new_hermes_sid.clone());
                            let opts = self
                                .fetch_config_options(
                                    &new_hermes_sid,
                                    next_prof.as_deref(),
                                    &profiles,
                                    fallback_model.as_deref(),
                                    on_traffic.as_ref(),
                                )
                                .await;
                            return Ok(acp_result(&acp_id, json!({ "configOptions": opts })));
                        }
                        Err(e) => return Ok(acp_error(&acp_id, -32000, e.to_string())),
                    }
                }

                let (sink, mut rx) = self.ensure_connected(Some(&acp_sid)).await?;
                let hermes_sid = self.resolve_hermes_sid(&acp_sid).await;
                let active_prof = self.active_profile.lock().await.clone();

                if config_id == "model" || config_id == "reasoning" {
                    let gw_id = self.next_id();
                    let mut set_params = json!({
                        "key": config_id,
                        "value": value,
                        "session_id": hermes_sid,
                    });
                    if let Some(ref prof) = active_prof {
                        set_params["profile"] = json!(prof);
                    }
                    let gw_req = json!({
                        "jsonrpc": "2.0",
                        "id": gw_id,
                        "method": "config.set",
                        "params": set_params,
                    });
                    self.send_on_sink(&sink, &gw_req, on_traffic.as_ref()).await?;
                    while let Some(frame) = recv_frame(&mut rx).await {
                        if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                            if let Some(logger) = on_traffic.as_ref() {
                                logger("incoming", &frame.to_string());
                            }
                            if let Some(err) = frame.get("error") {
                                let msg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("config.set failed");
                                return Ok(acp_error(&acp_id, -32000, msg));
                            }
                            break;
                        }
                    }
                }

                let opts = self
                    .fetch_config_options(
                        &hermes_sid,
                        active_prof.as_deref(),
                        &profiles,
                        Some(&value),
                        on_traffic.as_ref(),
                    )
                    .await;
                Ok(acp_result(&acp_id, json!({ "configOptions": opts })))
            }
            "session/new" => {
                let cwd = params.get("cwd").and_then(|v| v.as_str());
                let profiles = self.fetch_profiles(on_traffic.as_ref()).await;
                let mut active_prof = self.active_profile.lock().await.clone();
                if active_prof.is_none() {
                    active_prof = profiles
                        .iter()
                        .find(|p| p.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false))
                        .and_then(|p| p.get("name").and_then(|v| v.as_str()))
                        .map(String::from);
                    if active_prof.is_some() {
                        *self.active_profile.lock().await = active_prof.clone();
                    }
                }

                match self
                    .open_hermes_session(
                        cwd,
                        active_prof.as_deref(),
                        &profiles,
                        on_traffic.as_ref(),
                    )
                    .await
                {
                    Ok((sid, fallback_model)) => {
                        self.session_map
                            .lock()
                            .await
                            .insert(sid.clone(), sid.clone());
                        let config_options = self
                            .fetch_config_options(
                                &sid,
                                active_prof.as_deref(),
                                &profiles,
                                fallback_model.as_deref(),
                                on_traffic.as_ref(),
                            )
                            .await;
                        Ok(acp_result(
                            &acp_id,
                            json!({
                                "sessionId": sid,
                                "configOptions": config_options,
                            }),
                        ))
                    }
                    Err(TransportError::Agent(msg)) => Ok(acp_error(&acp_id, -32000, msg)),
                    Err(e) => Err(e),
                }
            }
            "session/prompt" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let (sink, mut rx) = self.ensure_connected(Some(&sid)).await?;
                let hermes_sid = self.resolve_hermes_sid(&sid).await;
                let active_prof = self.active_profile.lock().await.clone();
                let text = extract_prompt_text(&params);
                let media_blocks = extract_prompt_media_blocks(&params);

                // Stage each image/audio block on the remote Hermes Gateway before submitting the prompt.
                for (idx, media) in media_blocks.iter().enumerate() {
                    let (attach_method, default_ext) = if media.kind == "image" {
                        ("image.attach_bytes", "png")
                    } else {
                        ("media.attach_bytes", "mp3")
                    };
                    let ext = mime_to_extension(&media.mime_type, default_ext);
                    let attach_id = self.next_id();
                    let mut attach_params = json!({
                        "session_id": hermes_sid,
                        "content_base64": media.data_base64,
                        "ext": ext,
                        "filename": format!("upload-{}.{}", idx + 1, ext),
                    });
                    if let Some(ref prof) = active_prof {
                        attach_params["profile"] = json!(prof);
                    }
                    let attach_req = json!({
                        "jsonrpc": "2.0",
                        "id": attach_id,
                        "method": attach_method,
                        "params": attach_params,
                    });
                    self.send_on_sink(&sink, &attach_req, on_traffic.as_ref())
                        .await?;

                    let mut attach_ok = false;
                    while let Some(frame) = recv_frame(&mut rx).await {
                        if frame.get("id").and_then(|v| v.as_str()) == Some(attach_id.as_str()) {
                            if let Some(logger) = on_traffic.as_ref() {
                                logger("incoming", &frame.to_string());
                            }
                            if let Some(err) = frame.get("error") {
                                let msg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Failed to attach media on Hermes Gateway");
                                return Ok(acp_error(&acp_id, -32000, msg));
                            }
                            attach_ok = true;
                            break;
                        }
                    }
                    if !attach_ok {
                        return Err(TransportError::NoResponseDetails(
                            "Hermes Gateway connection closed while attaching session".to_string(),
                        ));
                    }
                }

                let gw_id = self.next_id();
                let mut submit_params = json!({
                    "session_id": hermes_sid,
                    "text": text,
                });
                if let Some(prof) = active_prof {
                    submit_params["profile"] = json!(prof);
                }
                let gw_req = json!({
                    "jsonrpc": "2.0",
                    "id": gw_id,
                    "method": "prompt.submit",
                    "params": submit_params,
                });
                self.send_on_sink(&sink, &gw_req, on_traffic.as_ref()).await?;

                let mut saw_delta = false;
                while let Some(frame) = recv_frame(&mut rx).await {
                    if frame.get("id").and_then(|v| v.as_str()) == Some(gw_id.as_str()) {
                        if let Some(logger) = on_traffic.as_ref() {
                            logger("incoming", &frame.to_string());
                        }
                        if let Some(err) = frame.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("prompt.submit failed");
                            return Ok(acp_error(&acp_id, -32000, msg));
                        }
                        continue;
                    }

                    if frame.get("method").and_then(|v| v.as_str()) != Some("event") {
                        continue;
                    }
                    let Some(ev_params) = frame.get("params") else {
                        continue;
                    };
                    let ev_sid = ev_params
                        .get("session_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !ev_sid.is_empty() && ev_sid != hermes_sid {
                        continue;
                    }
                    if let Some(logger) = on_traffic.as_ref() {
                        logger("incoming", &frame.to_string());
                    }

                    let ev_type = ev_params
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let payload = ev_params.get("payload").cloned().unwrap_or(Value::Null);

                    match ev_type {
                        "message.delta" => {
                            let chunk = payload
                                .get("text")
                                .or_else(|| payload.get("delta"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if !chunk.is_empty() {
                                saw_delta = true;
                                on_notification(acp_session_update(
                                    &sid,
                                    json!({
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": chunk }
                                    }),
                                ));
                            }
                        }
                        "thinking.delta" | "reasoning.delta" => {
                            let chunk = payload
                                .get("text")
                                .or_else(|| payload.get("delta"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if !chunk.is_empty() {
                                on_notification(acp_session_update(
                                    &sid,
                                    json!({
                                        "sessionUpdate": "agent_thought_chunk",
                                        "content": { "type": "text", "text": chunk }
                                    }),
                                ));
                            }
                        }
                        "tool.start" => {
                            let tool_id = extract_hermes_tool_id(&payload);
                            let name = payload
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool");
                            let raw_input = extract_hermes_tool_raw_input(&payload);
                            let cmd_preview = extract_hermes_tool_command_preview(raw_input.as_ref());
                            let title = extract_hermes_tool_title(name, &payload, cmd_preview.as_deref());
                            let kind = if name == "terminal" || cmd_preview.is_some() {
                                Some("execute")
                            } else {
                                None
                            };
                            let mut update = json!({
                                "sessionUpdate": "tool_call",
                                "toolCallId": tool_id,
                                "name": name,
                                "title": title,
                                "status": "in_progress"
                            });
                            if let Some(k) = kind {
                                update["kind"] = json!(k);
                            }
                            if let Some(inp) = raw_input {
                                update["rawInput"] = inp;
                            }
                            on_notification(acp_session_update(&sid, update));
                        }
                        "tool.complete" => {
                            let tool_id = extract_hermes_tool_id(&payload);
                            let name = payload
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool");
                            let raw_input = extract_hermes_tool_raw_input(&payload);
                            let cmd_preview = extract_hermes_tool_command_preview(raw_input.as_ref());
                            let title = extract_hermes_tool_title(name, &payload, cmd_preview.as_deref());
                            let kind = if name == "terminal" || cmd_preview.is_some() {
                                Some("execute")
                            } else {
                                None
                            };
                            let (raw_output, is_failed) = extract_hermes_tool_output(&payload);
                            let mut update = json!({
                                "sessionUpdate": "tool_call_update",
                                "toolCallId": tool_id,
                                "name": name,
                                "title": title,
                                "status": if is_failed { "failed" } else { "completed" },
                            });
                            if let Some(k) = kind {
                                update["kind"] = json!(k);
                            }
                            if let Some(inp) = raw_input {
                                update["rawInput"] = inp;
                            }
                            if let Some(out) = raw_output {
                                update["rawOutput"] = out;
                            }
                            on_notification(acp_session_update(&sid, update));
                        }
                        "message.complete" => {
                            if !saw_delta {
                                if let Some(full) = payload.get("text").and_then(|v| v.as_str()) {
                                    if !full.is_empty() {
                                        on_notification(acp_session_update(
                                            &sid,
                                            json!({
                                                "sessionUpdate": "agent_message_chunk",
                                                "content": { "type": "text", "text": full }
                                            }),
                                        ));
                                    }
                                }
                            }
                            return Ok(acp_result(
                                &acp_id,
                                json!({ "stopReason": "end_turn" }),
                            ));
                        }
                        "error" => {
                            let msg = payload
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Hermes Gateway turn error");
                            return Ok(acp_error(&acp_id, -32000, msg));
                        }
                        _ => {}
                    }
                }
                Err(TransportError::NoResponseDetails(
                    "Hermes Gateway connection closed before prompt turn completed".to_string(),
                ))
            }
            other => Ok(acp_error(
                &acp_id,
                -32601,
                format!("Unsupported ACP method for Hermes Gateway: {}", other),
            )),
        }
    }

    async fn close(&self) -> Result<()> {
        let guard = self.conn.lock().await;
        guard.shutdown().await;
        Ok(())
    }
}

#[derive(Clone)]
struct CachedHttpAuth {
    client: reqwest::Client,
    bearer_token: Option<String>,
    created_at: Instant,
}

static HERMES_HTTP_AUTH_CACHE: OnceLock<Mutex<HashMap<String, CachedHttpAuth>>> = OnceLock::new();

fn http_auth_cache_key(base_url: &str, config: &HermesGatewayConfig) -> String {
    let mut hasher = Sha256::new();
    hasher.update(base_url.as_bytes());
    hasher.update(b"\0");
    hasher.update(config.token.as_deref().unwrap_or("").trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(config.username.as_deref().unwrap_or("").trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(config.password.as_deref().unwrap_or("").as_bytes());
    base64url_no_pad(&hasher.finalize())
}

async fn authenticate_http_session(
    base_url: &str,
    config: &HermesGatewayConfig,
    timeout: Duration,
) -> std::result::Result<(reqwest::Client, Option<String>), String> {
    let client = reqwest::Client::builder()
        .cookie_store(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    if let Some(tok) = config
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok((client, Some(tok.to_string())));
    }

    let username = config.username.as_deref().map(str::trim).unwrap_or("");
    let password = config.password.as_deref().unwrap_or("");

    if !username.is_empty() && !password.is_empty() {
        let mut provider_name = "password".to_string();
        if let Ok(resp) = client
            .get(format!("{}/api/auth/providers", base_url))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<Value>().await {
                    if let Some(list) = body.get("providers").and_then(|v| v.as_array()) {
                        if let Some(found) = list.iter().find(|p| {
                            p.get("supports_password")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false)
                        }) {
                            if let Some(name) = found.get("name").and_then(|v| v.as_str()) {
                                provider_name = name.to_string();
                            }
                        }
                    }
                }
            }
        }

        let code_verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let code_challenge = base64url_no_pad(&Sha256::digest(code_verifier.as_bytes()));
        let pkce_state = Uuid::new_v4().simple().to_string();
        let redirect_uri = "http://127.0.0.1:49152/callback";
        let _ = client
            .get(format!("{}/auth/native/authorize", base_url))
            .query(&[
                ("provider", provider_name.as_str()),
                ("code_challenge", code_challenge.as_str()),
                ("code_challenge_method", "S256"),
                ("redirect_uri", redirect_uri),
                ("state", pkce_state.as_str()),
            ])
            .send()
            .await;

        let login_resp = client
            .post(format!("{}/auth/password-login", base_url))
            .json(&json!({
                "provider": provider_name,
                "username": username,
                "password": password,
                "next": "",
            }))
            .send()
            .await
            .map_err(|e| format!("Hermes Gateway login request failed: {}", e))?;

        if login_resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err("Hermes Gateway login failed: invalid username or password".to_string());
        }
        if !login_resp.status().is_success() {
            let status = login_resp.status();
            let text = login_resp.text().await.unwrap_or_default();
            return Err(format!("Hermes Gateway login failed ({}): {}", status, text));
        }

        let login_json: Value = login_resp.json().await.unwrap_or(Value::Null);
        let native_code = login_json
            .get("next")
            .and_then(|v| v.as_str())
            .and_then(|next_url| reqwest::Url::parse(next_url).ok())
            .and_then(|parsed| {
                parsed
                    .query_pairs()
                    .find(|(k, _)| k == "code")
                    .map(|(_, v)| v.into_owned())
            })
            .filter(|c| !c.is_empty());

        if let Some(code) = native_code {
            let token_resp = client
                .post(format!("{}/auth/native/token", base_url))
                .json(&json!({
                    "code": code,
                    "code_verifier": code_verifier,
                }))
                .send()
                .await
                .map_err(|e| format!("Hermes Gateway native token request failed: {}", e))?;
            if !token_resp.status().is_success() {
                let status = token_resp.status();
                let text = token_resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Hermes Gateway native token exchange failed ({}): {}",
                    status, text
                ));
            }
            let token_json: Value = token_resp
                .json()
                .await
                .map_err(|e| format!("Hermes Gateway native token parse failed: {}", e))?;
            let access_token = token_json
                .get("access_token")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "Hermes Gateway native token response missing access_token".to_string()
                })?;
            return Ok((client, Some(access_token.to_string())));
        }

        return Ok((client, None));
    }

    if let Ok(html_resp) = client.get(format!("{}/", base_url)).send().await {
        if html_resp.status().is_success() {
            if let Ok(html) = html_resp.text().await {
                if let Some(tok) = extract_injected_session_token(&html) {
                    return Ok((client, Some(tok)));
                }
            }
        }
    }

    Ok((client, None))
}

async fn get_cached_http_auth(
    base_url: &str,
    config: &HermesGatewayConfig,
    timeout: Duration,
    force_refresh: bool,
) -> std::result::Result<(reqwest::Client, Option<String>), String> {
    const AUTH_CACHE_TTL: Duration = Duration::from_secs(300);
    let cache = HERMES_HTTP_AUTH_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = http_auth_cache_key(base_url, config);

    if !force_refresh {
        let guard = cache.lock().await;
        if let Some(entry) = guard.get(&key) {
            if entry.created_at.elapsed() < AUTH_CACHE_TTL {
                return Ok((entry.client.clone(), entry.bearer_token.clone()));
            }
        }
    }

    let (client, bearer_token) = authenticate_http_session(base_url, config, timeout).await?;
    let mut guard = cache.lock().await;
    guard.insert(
        key,
        CachedHttpAuth {
            client: client.clone(),
            bearer_token: bearer_token.clone(),
            created_at: Instant::now(),
        },
    );
    Ok((client, bearer_token))
}

async fn send_authenticated_get(
    base_url: &str,
    config: &HermesGatewayConfig,
    endpoint: &str,
    query: &[(&str, &str)],
    timeout: Duration,
) -> std::result::Result<reqwest::Response, String> {
    let url = format!("{}{}", base_url, endpoint);
    for attempt in 0..2 {
        let (client, bearer) =
            get_cached_http_auth(base_url, config, timeout, attempt == 1).await?;
        let mut req = client.get(&url).query(query);
        if let Some(ref tok) = bearer {
            req = req.bearer_auth(tok);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Hermes Gateway request to {} failed: {}", endpoint, e))?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
            continue;
        }
        return Ok(resp);
    }
    Err(format!(
        "Hermes Gateway request to {} failed: unauthorized",
        endpoint
    ))
}

fn is_remote_image_path(path: &str) -> bool {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(
        ext.as_deref(),
        Some("png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico")
    )
}

fn build_remote_candidate_paths(requested_path: &str, remote_cwd: Option<&str>) -> Vec<String> {
    let norm = requested_path.trim().replace('\\', "/");
    if norm.is_empty() {
        return Vec::new();
    }
    let mut candidates = Vec::new();
    let is_abs = norm.starts_with('/') || norm.starts_with('~');
    if !is_abs {
        if let Some(cwd) = remote_cwd
            .map(str::trim)
            .filter(|s| !s.is_empty() && !is_windows_drive_path(s))
        {
            let trimmed_cwd = cwd.trim_end_matches('/');
            let joined = format!("{}/{}", trimmed_cwd, norm.trim_start_matches("./"));
            candidates.push(joined);
        }
    }
    if !candidates.iter().any(|c| c == &norm) {
        candidates.push(norm);
    }
    candidates
}

fn extract_filename_from_content_disposition(header: Option<&str>) -> Option<String> {
    let raw = header?;
    for part in raw.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed
            .strip_prefix("filename=")
            .or_else(|| trimmed.strip_prefix("FILENAME="))
        {
            let unquoted = val.trim().trim_matches('"').trim_matches('\'').trim();
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

fn estimate_data_url_byte_size(data_url: &str) -> u64 {
    let Some((_, b64)) = data_url.split_once(";base64,") else {
        return data_url.len() as u64;
    };
    let trimmed = b64.trim();
    let pad = trimmed.bytes().rev().take(2).filter(|&b| b == b'=').count();
    ((trimmed.len() * 3) / 4).saturating_sub(pad) as u64
}

#[derive(Debug, Clone)]
pub struct HermesRemoteFile {
    pub path: String,
    pub content: String,
    pub size_bytes: u64,
    pub truncated: bool,
    pub is_binary: bool,
    pub language: String,
    pub image_data_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct HermesRemoteDownload {
    pub name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HermesRemoteDirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
}

enum FsGetOutcome {
    Ok(reqwest::Response),
    HttpError(reqwest::StatusCode, String),
}

fn is_session_not_found_error(status: reqwest::StatusCode, body: &str) -> bool {
    status == reqwest::StatusCode::NOT_FOUND
        && body.to_ascii_lowercase().contains("session not found")
}

/// Sends an authenticated GET to a Hermes Gateway `/api/fs/*` endpoint.
/// If `session_id` is supplied and Hermes rejects it with `404 Session not found`
/// (e.g. an ephemeral or rotated gateway session ID that is not in the profile's
/// session DB), automatically retries without `session_id` so host-level paths
/// still open cleanly.
async fn send_authenticated_fs_get(
    base_url: &str,
    config: &HermesGatewayConfig,
    endpoint: &str,
    path: &str,
    profile: Option<&str>,
    session_id: Option<&str>,
    timeout: Duration,
) -> std::result::Result<FsGetOutcome, String> {
    let mut query: Vec<(&str, &str)> = vec![("path", path)];
    if let Some(p) = profile {
        query.push(("profile", p));
    }
    if let Some(s) = session_id {
        query.push(("session_id", s));
    }

    let resp = send_authenticated_get(base_url, config, endpoint, &query, timeout).await?;
    if resp.status().is_success() {
        return Ok(FsGetOutcome::Ok(resp));
    }

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();

    if session_id.is_some() && is_session_not_found_error(status, &body) {
        let mut retry_query: Vec<(&str, &str)> = vec![("path", path)];
        if let Some(p) = profile {
            retry_query.push(("profile", p));
        }
        let retry_resp =
            send_authenticated_get(base_url, config, endpoint, &retry_query, timeout).await?;
        if retry_resp.status().is_success() {
            return Ok(FsGetOutcome::Ok(retry_resp));
        }
        let retry_status = retry_resp.status();
        let retry_body = retry_resp.text().await.unwrap_or_default();
        return Ok(FsGetOutcome::HttpError(retry_status, retry_body));
    }

    Ok(FsGetOutcome::HttpError(status, body))
}

pub async fn get_remote_default_cwd(
    config: &HermesGatewayConfig,
) -> std::result::Result<String, String> {
    let base_url = normalize_base_url(&config.url).map_err(|e| e.to_string())?;
    let profile = config
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut query: Vec<(&str, &str)> = Vec::new();
    if let Some(p) = profile {
        query.push(("profile", p));
    }

    let resp = send_authenticated_get(
        &base_url,
        config,
        "/api/fs/default-cwd",
        &query,
        Duration::from_secs(10),
    )
    .await?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Hermes Gateway failed to get default cwd ({}): {}",
            st, txt
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Hermes default-cwd response: {}", e))?;
    body.get("cwd")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| "Hermes default-cwd response missing cwd".to_string())
}

pub async fn list_remote_directory(
    config: &HermesGatewayConfig,
    path: &str,
) -> std::result::Result<Vec<HermesRemoteDirectoryEntry>, String> {
    let base_url = normalize_base_url(&config.url).map_err(|e| e.to_string())?;
    let trimmed_path = path.trim();
    if trimmed_path.is_empty() {
        return Err("Directory path cannot be empty".to_string());
    }
    let profile = config
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut query: Vec<(&str, &str)> = vec![("path", trimmed_path)];
    if let Some(p) = profile {
        query.push(("profile", p));
    }

    let resp = send_authenticated_get(
        &base_url,
        config,
        "/api/fs/list",
        &query,
        Duration::from_secs(15),
    )
    .await?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Hermes Gateway failed to list '{}' ({}): {}",
            trimmed_path, st, txt
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Hermes fs/list response: {}", e))?;
    if let Some(err_msg) = body
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Err(format!(
            "Hermes Gateway could not list '{}': {}",
            trimmed_path, err_msg
        ));
    }
    let mut entries: Vec<HermesRemoteDirectoryEntry> = body
        .get("entries")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let name = item.get("name").and_then(|v| v.as_str())?.to_string();
                    let entry_path = item.get("path").and_then(|v| v.as_str())?.to_string();
                    let is_directory = item
                        .get("isDirectory")
                        .or_else(|| item.get("is_directory"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    Some(HermesRemoteDirectoryEntry {
                        name,
                        path: entry_path,
                        is_directory,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

pub async fn read_remote_file(
    config: &HermesGatewayConfig,
    requested_path: &str,
    remote_cwd: Option<&str>,
    session_id: Option<&str>,
) -> std::result::Result<HermesRemoteFile, String> {
    let base_url = normalize_base_url(&config.url).map_err(|e| e.to_string())?;
    let candidates = build_remote_candidate_paths(requested_path, remote_cwd);
    if candidates.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    let profile = config
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sid = session_id.map(str::trim).filter(|s| !s.is_empty());

    let mut last_err = String::from("Failed to read file from Hermes Gateway");
    for candidate in &candidates {
        if is_remote_image_path(candidate) {
            match send_authenticated_fs_get(
                &base_url,
                config,
                "/api/fs/read-data-url",
                candidate.as_str(),
                profile,
                sid,
                Duration::from_secs(15),
            )
            .await?
            {
                FsGetOutcome::Ok(resp) => {
                    let body: Value = resp
                        .json()
                        .await
                        .map_err(|e| format!("Invalid Hermes read-data-url response: {}", e))?;
                    if let Some(data_url) = body
                        .get("dataUrl")
                        .or_else(|| body.get("data_url"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        let size_bytes = body
                            .get("byteSize")
                            .or_else(|| body.get("size"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or_else(|| estimate_data_url_byte_size(data_url));
                        let resolved_path = body
                            .get("path")
                            .and_then(|v| v.as_str())
                            .unwrap_or(candidate.as_str())
                            .to_string();
                        return Ok(HermesRemoteFile {
                            path: resolved_path,
                            content: String::new(),
                            size_bytes,
                            truncated: false,
                            is_binary: true,
                            language: "text".to_string(),
                            image_data_url: Some(data_url.to_string()),
                        });
                    }
                    last_err = "Hermes read-data-url response missing dataUrl".to_string();
                }
                FsGetOutcome::HttpError(st, txt) => {
                    last_err =
                        format!("Hermes Gateway failed to read '{}' ({}): {}", candidate, st, txt);
                }
            }
            continue;
        }

        match send_authenticated_fs_get(
            &base_url,
            config,
            "/api/fs/read-text",
            candidate.as_str(),
            profile,
            sid,
            Duration::from_secs(15),
        )
        .await?
        {
            FsGetOutcome::Ok(resp) => {
                let body: Value = resp
                    .json()
                    .await
                    .map_err(|e| format!("Invalid Hermes read-text response: {}", e))?;
                let is_binary = body
                    .get("binary")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let content = if is_binary {
                    String::new()
                } else {
                    body.get("text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                };
                let size_bytes = body
                    .get("byteSize")
                    .or_else(|| body.get("size"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(content.len() as u64);
                let truncated = body
                    .get("truncated")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let language = body
                    .get("language")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("text")
                    .to_string();
                let resolved_path = body
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(candidate.as_str())
                    .to_string();
                return Ok(HermesRemoteFile {
                    path: resolved_path,
                    content,
                    size_bytes,
                    truncated,
                    is_binary,
                    language,
                    image_data_url: None,
                });
            }
            FsGetOutcome::HttpError(st, txt) => {
                last_err =
                    format!("Hermes Gateway failed to read '{}' ({}): {}", candidate, st, txt);
            }
        }
    }

    Err(last_err)
}

pub async fn download_remote_file(
    config: &HermesGatewayConfig,
    requested_path: &str,
    remote_cwd: Option<&str>,
    session_id: Option<&str>,
    max_bytes: u64,
) -> std::result::Result<HermesRemoteDownload, String> {
    let base_url = normalize_base_url(&config.url).map_err(|e| e.to_string())?;
    let candidates = build_remote_candidate_paths(requested_path, remote_cwd);
    if candidates.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    let profile = config
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sid = session_id.map(str::trim).filter(|s| !s.is_empty());

    let mut last_err = String::from("Failed to download file from Hermes Gateway");
    for candidate in &candidates {
        match send_authenticated_fs_get(
            &base_url,
            config,
            "/api/fs/download",
            candidate.as_str(),
            profile,
            sid,
            Duration::from_secs(30),
        )
        .await?
        {
            FsGetOutcome::Ok(resp) => {
                if let Some(cl) = resp.content_length() {
                    if cl > max_bytes {
                        return Err(format!(
                            "File exceeds {} MB download limit ({} bytes)",
                            max_bytes / (1024 * 1024),
                            cl
                        ));
                    }
                }
                let mime_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "application/octet-stream".to_string());
                let cd_name = extract_filename_from_content_disposition(
                    resp.headers()
                        .get(reqwest::header::CONTENT_DISPOSITION)
                        .and_then(|v| v.to_str().ok()),
                );
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| format!("Failed to read Hermes download stream: {}", e))?;
                let size_bytes = bytes.len() as u64;
                if size_bytes > max_bytes {
                    return Err(format!(
                        "File exceeds {} MB download limit ({} bytes)",
                        max_bytes / (1024 * 1024),
                        size_bytes
                    ));
                }
                let fallback_name = candidate
                    .rsplit('/')
                    .next()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("download")
                    .to_string();
                return Ok(HermesRemoteDownload {
                    name: cd_name.unwrap_or(fallback_name),
                    mime_type,
                    bytes: bytes.to_vec(),
                    size_bytes,
                });
            }
            FsGetOutcome::HttpError(st, txt) => {
                last_err = format!(
                    "Hermes Gateway failed to download '{}' ({}): {}",
                    candidate, st, txt
                );
            }
        }
    }

    Err(last_err)
}
