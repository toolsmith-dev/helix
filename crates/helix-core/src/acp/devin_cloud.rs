use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::stream::SplitSink;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use crate::acp::devin_api::{
    DevinApiClient, DevinCloudConfig, DevinCreateSessionRequest, DevinOrgResources,
    ProjectDevinConfig,
};
use crate::acp::transports::{
    Result, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};

pub const DEVIN_ACP_PROTOCOL_VERSION: u32 = 2;

type WsSink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, WsMessage>;

struct LiveDevinWs {
    sink: Arc<Mutex<WsSink>>,
    frames_tx: broadcast::Sender<String>,
    closed: Arc<AtomicBool>,
    reader_task: JoinHandle<()>,
    heartbeat_task: JoinHandle<()>,
}

impl LiveDevinWs {
    async fn connect(
        ws_url: &str,
        token: &str,
        bg_events_tx: broadcast::Sender<String>,
    ) -> Result<Self> {
        let mut request = ws_url.into_client_request()?;
        let trimmed_token = token.trim();
        if !trimmed_token.is_empty() {
            let auth_val = HeaderValue::from_str(&format!("Bearer {}", trimmed_token))
                .map_err(|e| TransportError::Agent(format!("Invalid Authorization header: {}", e)))?;
            request
                .headers_mut()
                .insert(HeaderName::from_static("authorization"), auth_val);
        }

        let (ws_stream, _) = connect_async(request).await?;
        let (sink, mut stream) = ws_stream.split();
        let sink = Arc::new(Mutex::new(sink));
        let (frames_tx, _) = broadcast::channel::<String>(512);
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
                        let s = text.to_string();
                        let _ = reader_tx.send(s.clone());
                        let _ = bg_events_tx.send(s);
                    }
                    Ok(WsMessage::Close(_)) | Err(_) => break,
                    Ok(WsMessage::Pong(_))
                    | Ok(WsMessage::Binary(_))
                    | Ok(WsMessage::Frame(_)) => {}
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
        });

        let hb_sink = sink.clone();
        let hb_closed = closed.clone();
        let heartbeat_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(25));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            loop {
                interval.tick().await;
                if hb_closed.load(Ordering::SeqCst) {
                    break;
                }
                let mut guard = hb_sink.lock().await;
                if guard
                    .send(WsMessage::Ping(b"helix-devin-ping".to_vec().into()))
                    .await
                    .is_err()
                {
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

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    async fn send_text(&self, text: String) -> Result<()> {
        let mut guard = self.sink.lock().await;
        guard.send(WsMessage::Text(text.into())).await?;
        Ok(())
    }

    fn subscribe(&self) -> broadcast::Receiver<String> {
        self.frames_tx.subscribe()
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.heartbeat_task.abort();
        {
            let mut guard = self.sink.lock().await;
            let _ = guard.close().await;
        }
        self.reader_task.abort();
    }
}

#[derive(Debug, Clone, Default)]
struct LaunchOptions {
    playbook_id: Option<String>,
    snapshot_id: Option<String>,
    repos: Vec<String>,
    max_acu_limit: Option<i64>,
    tags: Vec<String>,
}

impl LaunchOptions {
    fn from_configs(
        agent: &DevinCloudConfig,
        project: Option<&ProjectDevinConfig>,
    ) -> Self {
        let repos = project
            .map(|p| p.repos.clone())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| agent.default_repos.clone());
        let playbook_id = project
            .map(|p| p.playbook_id.trim())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let snapshot_id = project
            .map(|p| p.snapshot_id.trim())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let max_acu_limit = project.and_then(|p| p.max_acu_limit).filter(|&v| v > 0);
        let tags = project.map(|p| p.tags.clone()).unwrap_or_default();
        Self {
            playbook_id,
            snapshot_id,
            repos,
            max_acu_limit,
            tags,
        }
    }

    fn needs_rest_create(&self) -> bool {
        self.playbook_id.is_some()
            || self.snapshot_id.is_some()
            || self.max_acu_limit.is_some()
            || !self.tags.is_empty()
    }
}

struct SessionState {
    /// Last initialize params so reconnects can replay `initialize`.
    last_init_params: Option<Value>,
    /// Current Devin session ID (either from `session/new`, `session/resume`, or REST `POST /sessions`).
    active_session_id: Option<String>,
    /// Alias map when a `session/new` placeholder ID is upgraded to a REST-created `devin-...` ID.
    session_aliases: HashMap<String, String>,
    /// Whether the first prompt has been sent for the current session.
    prompt_sent: bool,
    /// Pending launch options (initialized from project/agent defaults, editable via `session/set_config_option`).
    launch_options: LaunchOptions,
    /// Cached native configOptions returned by Devin's ACP server.
    native_config_options: Vec<Value>,
    /// Cached org resources for building cloud configOptions.
    org_resources: Option<DevinOrgResources>,
    /// Organization ID auto-discovered from Devin's `session/new` `org_id` configOption.
    discovered_org_id: Option<String>,
    /// Whether Devin's ACP v2 `initialize` natively advertised `capabilities.session.prompt.image`.
    native_supports_image: bool,
    /// Whether Devin's ACP v2 `initialize` natively advertised `capabilities.session.prompt.audio`.
    native_supports_audio: bool,
    /// Whether Devin's ACP v2 `initialize` natively advertised `capabilities.session.prompt.embeddedContext`.
    native_supports_embedded: bool,
}

pub struct DevinCloudTransport {
    config: DevinCloudConfig,
    org_id: Option<String>,
    api_client: Option<DevinApiClient>,
    conn: Mutex<Option<LiveDevinWs>>,
    state: Mutex<SessionState>,
    resolved_session: StdMutex<Option<String>>,
    resolved_org: StdMutex<Option<String>>,
    bg_events_tx: broadcast::Sender<String>,
    internal_rpc_id: AtomicU64,
}

impl DevinCloudTransport {
    pub async fn connect(
        config: DevinCloudConfig,
        project_config: Option<ProjectDevinConfig>,
    ) -> Result<Self> {
        let org_id = config.effective_org_id(project_config.as_ref());
        let org_id_initial = org_id.clone();
        let api_client = DevinApiClient::from_config(&config).ok();
        let ws_url = config.effective_ws_url();
        let (bg_events_tx, _) = broadcast::channel::<String>(512);
        let live = LiveDevinWs::connect(&ws_url, &config.token, bg_events_tx.clone()).await?;
        let launch_options = LaunchOptions::from_configs(&config, project_config.as_ref());

        Ok(Self {
            config,
            org_id,
            api_client,
            conn: Mutex::new(Some(live)),
            state: Mutex::new(SessionState {
                last_init_params: None,
                active_session_id: None,
                session_aliases: HashMap::new(),
                prompt_sent: false,
                launch_options,
                native_config_options: Vec::new(),
                org_resources: None,
                discovered_org_id: None,
                native_supports_image: false,
                native_supports_audio: false,
                native_supports_embedded: false,
            }),
            resolved_session: StdMutex::new(None),
            resolved_org: StdMutex::new(org_id_initial),
            bg_events_tx,
            internal_rpc_id: AtomicU64::new(900_000),
        })
    }

    fn next_internal_id(&self) -> u64 {
        self.internal_rpc_id.fetch_add(1, Ordering::SeqCst)
    }

    fn set_resolved_session_id(&self, id: String) {
        if let Ok(mut guard) = self.resolved_session.lock() {
            *guard = Some(id);
        }
    }

    fn set_resolved_org_id(&self, org_id: String) {
        if let Ok(mut guard) = self.resolved_org.lock() {
            *guard = Some(org_id);
        }
    }

    async fn ensure_connected(&self) -> Result<()> {
        let needs_reconnect = {
            let guard = self.conn.lock().await;
            match guard.as_ref() {
                Some(c) => c.is_closed(),
                None => true,
            }
        };
        if !needs_reconnect {
            return Ok(());
        }

        let ws_url = self.config.effective_ws_url();
        let new_live =
            LiveDevinWs::connect(&ws_url, &self.config.token, self.bg_events_tx.clone()).await?;
        {
            let mut guard = self.conn.lock().await;
            if let Some(old) = guard.take() {
                old.close().await;
            }
            *guard = Some(new_live);
        }

        // Replay initialize + session/resume on reconnect as recommended by Devin docs.
        let (init_params, active_sid) = {
            let st = self.state.lock().await;
            (st.last_init_params.clone(), st.active_session_id.clone())
        };
        if let Some(params) = init_params {
            let id = self.next_internal_id();
            let req = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "initialize",
                "params": params,
            })
            .to_string();
            let _ = self.raw_request_response(req, None, None, None).await?;
        }
        if let Some(sid) = active_sid {
            let id = self.next_internal_id();
            let req = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/resume",
                "params": {
                    "sessionId": sid,
                    "cwd": "",
                    "mcpServers": []
                }
            })
            .to_string();
            let _ = self.raw_request_response(req, None, None, None).await;
        }
        Ok(())
    }

    async fn raw_send(&self, text: String) -> Result<()> {
        let guard = self.conn.lock().await;
        let conn = guard.as_ref().ok_or(TransportError::Closed)?;
        conn.send_text(text).await
    }

    async fn raw_subscribe(&self) -> Result<broadcast::Receiver<String>> {
        let guard = self.conn.lock().await;
        let conn = guard.as_ref().ok_or(TransportError::Closed)?;
        Ok(conn.subscribe())
    }

    async fn wait_for_devin_turn_completion(
        &self,
        mut rx: broadcast::Receiver<String>,
        ack_req_id: Option<u64>,
        target_session_id: Option<&str>,
        on_notification: Option<&(dyn Fn(String) + Send + Sync)>,
        on_server_request: Option<&ServerRequestHandler>,
        on_traffic: Option<&TrafficLogger>,
    ) -> Result<String> {
        // First advance past any frames already handled by `raw_request_response`
        // up to and including the ACK response for `ack_req_id`.
        if let Some(ack_id) = ack_req_id {
            loop {
                match rx.recv().await {
                    Ok(line) => {
                        if is_response_for_id(&line, ack_id) {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        return Ok("end_turn".to_string());
                    }
                }
            }
        }

        let mut saw_activity = false;
        let mut last_message_id: Option<String> = None;
        let mut had_message_text = false;
        let mut saw_tool_between_text = false;
        loop {
            match rx.recv().await {
                Ok(mut line) => {
                    if let Some(logger) = on_traffic {
                        logger("in", &line);
                    }
                    if let Some((method, server_req_id, params)) = extract_server_request(&line) {
                        let reply = if let Some(handler) = on_server_request {
                            match handler(method, params).await {
                                Ok(res) => json!({
                                    "jsonrpc": "2.0",
                                    "id": server_req_id,
                                    "result": res,
                                })
                                .to_string(),
                                Err((code, msg)) => json!({
                                    "jsonrpc": "2.0",
                                    "id": server_req_id,
                                    "error": { "code": code, "message": msg }
                                })
                                .to_string(),
                            }
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": server_req_id,
                                "error": { "code": -32601, "message": "Client method not supported" }
                            })
                            .to_string()
                        };
                        if let Some(logger) = on_traffic {
                            logger("out", &reply);
                        }
                        let _ = self.raw_send(reply).await;
                        continue;
                    }

                    // Inspect notification for message boundary separation & turn completion.
                    let mut terminal_stop_reason: Option<String> = None;
                    if let Ok(mut val) = serde_json::from_str::<Value>(&line) {
                        if val.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                            let is_matching_session = {
                                let notif_sid = val
                                    .get("params")
                                    .and_then(|p| p.get("sessionId"))
                                    .and_then(|v| v.as_str());
                                match (target_session_id, notif_sid) {
                                    (Some(want), Some(got)) => want == got,
                                    _ => true,
                                }
                            };
                            if is_matching_session {
                                if let Some(upd) =
                                    val.get_mut("params").and_then(|p| p.get_mut("update"))
                                {
                                    let kind = upd
                                        .get("sessionUpdate")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    match kind.as_str() {
                                        "agent_message_chunk" => {
                                            saw_activity = true;
                                            let msg_id = upd
                                                .get("messageId")
                                                .and_then(|v| v.as_str())
                                                .map(String::from);
                                            let is_new_message = had_message_text
                                                && (saw_tool_between_text
                                                    || (msg_id.is_some()
                                                        && last_message_id.is_some()
                                                        && msg_id != last_message_id));
                                            if let Some(text_val) = upd
                                                .get_mut("content")
                                                .and_then(|c| c.get_mut("text"))
                                                .and_then(|t| t.as_str().map(String::from))
                                            {
                                                if !text_val.is_empty() {
                                                    if is_new_message && !text_val.starts_with('\n')
                                                    {
                                                        if let Some(content_obj) = upd
                                                            .get_mut("content")
                                                            .and_then(|c| c.as_object_mut())
                                                        {
                                                            content_obj.insert(
                                                                "text".to_string(),
                                                                Value::String(format!(
                                                                    "\n\n{}",
                                                                    text_val
                                                                )),
                                                            );
                                                        }
                                                        line = val.to_string();
                                                    }
                                                    had_message_text = true;
                                                    saw_tool_between_text = false;
                                                    if msg_id.is_some() {
                                                        last_message_id = msg_id;
                                                    }
                                                }
                                            }
                                        }
                                        "agent_thought_chunk" => {
                                            saw_activity = true;
                                        }
                                        "tool_call" | "tool_call_update" => {
                                            saw_activity = true;
                                            if had_message_text {
                                                saw_tool_between_text = true;
                                            }
                                        }
                                        "state_update" => {
                                            let state = upd
                                                .get("state")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("");
                                            let stop_reason = upd
                                                .get("stopReason")
                                                .and_then(|v| v.as_str())
                                                .map(String::from);
                                            if state == "working" || state == "running" {
                                                saw_activity = true;
                                            } else if stop_reason.is_some()
                                                || matches!(
                                                    state,
                                                    "idle" | "finished" | "cancelled" | "error"
                                                )
                                            {
                                                terminal_stop_reason = Some(
                                                    stop_reason
                                                        .unwrap_or_else(|| "end_turn".to_string()),
                                                );
                                            }
                                        }
                                        "session_info_update" => {
                                            let status = upd
                                                .get("_meta")
                                                .and_then(|m| m.get("cognition.ai/session"))
                                                .and_then(|s| s.get("cognition.ai/statusEnum"))
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("");
                                            if saw_activity
                                                && matches!(
                                                    status,
                                                    "blocked"
                                                        | "finished"
                                                        | "suspended"
                                                        | "terminated"
                                                        | "error"
                                                )
                                            {
                                                terminal_stop_reason =
                                                    Some("end_turn".to_string());
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }

                    // Forward notification to Helix UI/stream handler.
                    if let Some(cb) = on_notification {
                        cb(line);
                    }

                    if let Some(reason) = terminal_stop_reason {
                        return Ok(reason);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return Ok("end_turn".to_string()),
            }
        }
    }

    async fn raw_request_response(
        &self,
        request: String,
        on_notification: Option<&(dyn Fn(String) + Send + Sync)>,
        on_server_request: Option<&ServerRequestHandler>,
        on_traffic: Option<&TrafficLogger>,
    ) -> Result<String> {
        let req_id = serde_json::from_str::<Value>(&request)
            .ok()
            .and_then(|v| v.get("id").and_then(|i| i.as_u64()))
            .ok_or(TransportError::IdMismatch)?;

        let mut rx = self.raw_subscribe().await?;
        if let Some(logger) = on_traffic {
            logger("out", &request);
        }
        self.raw_send(request).await?;

        loop {
            match rx.recv().await {
                Ok(line) => {
                    if let Some(logger) = on_traffic {
                        logger("in", &line);
                    }
                    if is_response_for_id(&line, req_id) {
                        return Ok(line);
                    } else if let Some((method, server_req_id, params)) =
                        extract_server_request(&line)
                    {
                        let reply = if let Some(handler) = on_server_request {
                            match handler(method, params).await {
                                Ok(res) => json!({
                                    "jsonrpc": "2.0",
                                    "id": server_req_id,
                                    "result": res,
                                })
                                .to_string(),
                                Err((code, msg)) => json!({
                                    "jsonrpc": "2.0",
                                    "id": server_req_id,
                                    "error": { "code": code, "message": msg }
                                })
                                .to_string(),
                            }
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": server_req_id,
                                "error": { "code": -32601, "message": "Client method not supported" }
                            })
                            .to_string()
                        };
                        if let Some(logger) = on_traffic {
                            logger("out", &reply);
                        }
                        let _ = self.raw_send(reply).await;
                    } else if let Some(cb) = on_notification {
                        cb(line);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    return Err(TransportError::NoResponseDetails(
                        "Devin Cloud event stream closed before agent responded".to_string(),
                    ));
                }
            }
        }
    }

    async fn build_augmented_config_options(&self) -> Vec<Value> {
        let (native, launch, resources) = {
            let st = self.state.lock().await;
            (
                st.native_config_options.clone(),
                st.launch_options.clone(),
                st.org_resources.clone(),
            )
        };
        let mut opts = native;
        let existing_ids: Vec<String> = opts
            .iter()
            .filter_map(|o| o.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();

        if let Some(res) = resources {
            // If Devin returned a `repos` option with empty choices, hydrate it from REST repositories.
            if !res.repositories.is_empty() {
                if let Some(repos_opt) = opts
                    .iter_mut()
                    .find(|o| o.get("id").and_then(|v| v.as_str()) == Some("repos"))
                {
                    let empty_choices = repos_opt
                        .get("options")
                        .and_then(|v| v.as_array())
                        .map(|a| a.is_empty())
                        .unwrap_or(true);
                    if empty_choices {
                        let choices: Vec<Value> = res
                            .repositories
                            .iter()
                            .map(|r| {
                                let label = r
                                    .full_name
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or(&r.full_name);
                                json!({ "value": r.full_name, "name": label })
                            })
                            .collect();
                        if let Some(obj) = repos_opt.as_object_mut() {
                            obj.insert("options".to_string(), Value::Array(choices));
                        }
                    }
                }
            }

            if !res.playbooks.is_empty() && !existing_ids.iter().any(|id| id == "playbook_id") {
                let mut choices = vec![json!({ "value": "", "name": "None (default)" })];
                for pb in &res.playbooks {
                    choices.push(json!({
                        "value": pb.playbook_id,
                        "name": pb.title,
                    }));
                }
                opts.push(json!({
                    "id": "playbook_id",
                    "name": "Playbook",
                    "category": "playbook",
                    "type": "select",
                    "currentValue": launch.playbook_id.unwrap_or_default(),
                    "options": choices,
                }));
            }

            if !res.blueprints.is_empty() && !existing_ids.iter().any(|id| id == "snapshot_id") {
                let mut choices = vec![json!({ "value": "", "name": "Default VM" })];
                for bp in &res.blueprints {
                    choices.push(json!({
                        "value": bp.id,
                        "name": bp.name,
                    }));
                }
                opts.push(json!({
                    "id": "snapshot_id",
                    "name": "VM Template",
                    "category": "environment",
                    "type": "select",
                    "currentValue": launch.snapshot_id.unwrap_or_default(),
                    "options": choices,
                }));
            }
        }

        if !existing_ids.iter().any(|id| id == "max_acu_limit") {
            let current = launch
                .max_acu_limit
                .map(|v| v.to_string())
                .unwrap_or_default();
            opts.push(json!({
                "id": "max_acu_limit",
                "name": "Max ACUs",
                "category": "budget",
                "type": "select",
                "currentValue": current,
                "options": [
                    { "value": "", "name": "Unlimited" },
                    { "value": "5", "name": "5 ACUs" },
                    { "value": "10", "name": "10 ACUs" },
                    { "value": "25", "name": "25 ACUs" },
                    { "value": "50", "name": "50 ACUs" },
                    { "value": "100", "name": "100 ACUs" }
                ],
            }));
        }

        opts
    }

    async fn maybe_fetch_org_resources(&self) {
        let (already_loaded, discovered_org) = {
            let st = self.state.lock().await;
            (st.org_resources.is_some(), st.discovered_org_id.clone())
        };
        if already_loaded {
            return;
        }
        let effective_org = self.org_id.as_deref().or(discovered_org.as_deref());
        let (Some(client), Some(org_id)) = (self.api_client.as_ref(), effective_org) else {
            return;
        };
        let resources = client.list_org_resources(org_id).await;
        let mut st = self.state.lock().await;
        st.org_resources = Some(resources);
    }

    async fn rewrite_outgoing_request(&self, mut val: Value) -> (Value, String) {
        let method = val
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        match method.as_str() {
            "initialize" => {
                if let Some(params) = val.get_mut("params").and_then(|v| v.as_object_mut()) {
                    // ACP v2 (Devin Cloud) uses `info` and `capabilities` instead of
                    // ACP v1's `clientInfo` and `clientCapabilities`.
                    let info = params
                        .remove("clientInfo")
                        .or_else(|| params.get("info").cloned())
                        .unwrap_or_else(|| json!({ "name": "helix", "version": env!("CARGO_PKG_VERSION") }));
                    params.remove("clientCapabilities");
                    params.insert(
                        "protocolVersion".to_string(),
                        Value::Number(DEVIN_ACP_PROTOCOL_VERSION.into()),
                    );
                    params.insert("info".to_string(), info);
                    params.insert("capabilities".to_string(), json!({}));
                    let mut st = self.state.lock().await;
                    st.last_init_params = Some(Value::Object(params.clone()));
                }
            }
            "session/new" => {
                if let Some(params) = val.get_mut("params").and_then(|v| v.as_object_mut()) {
                    // Never send localhost MCP servers to Devin Cloud.
                    params.insert("mcpServers".to_string(), Value::Array(vec![]));
                    if let Some(ref org_id) = self.org_id {
                        let meta = params
                            .entry("_meta".to_string())
                            .or_insert_with(|| json!({}));
                        if let Some(meta_obj) = meta.as_object_mut() {
                            meta_obj
                                .insert("cognition.ai/orgId".to_string(), Value::String(org_id.clone()));
                        }
                    }
                }
            }
            "session/list" => {
                if let Some(ref org_id) = self.org_id {
                    let params = val
                        .as_object_mut()
                        .unwrap()
                        .entry("params".to_string())
                        .or_insert_with(|| json!({}));
                    if let Some(p_obj) = params.as_object_mut() {
                        let meta = p_obj
                            .entry("_meta".to_string())
                            .or_insert_with(|| json!({}));
                        if let Some(meta_obj) = meta.as_object_mut() {
                            meta_obj.insert(
                                "cognition.ai/orgIds".to_string(),
                                Value::Array(vec![Value::String(org_id.clone())]),
                            );
                        }
                    }
                }
            }
            "session/resume" | "session/load" => {
                if let Some(params) = val.get_mut("params").and_then(|v| v.as_object_mut()) {
                    params.insert("mcpServers".to_string(), Value::Array(vec![]));
                    if let Some(sid) = params
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                    {
                        let resolved = {
                            let st = self.state.lock().await;
                            st.session_aliases.get(&sid).cloned().unwrap_or(sid)
                        };
                        params.insert("sessionId".to_string(), Value::String(resolved.clone()));
                        let mut st = self.state.lock().await;
                        st.active_session_id = Some(resolved.clone());
                        st.prompt_sent = true;
                        self.set_resolved_session_id(resolved);
                    }
                }
            }
            "session/prompt" | "session/cancel" | "session/set_config_option" => {
                if let Some(params) = val.get_mut("params").and_then(|v| v.as_object_mut()) {
                    if let Some(sid) = params
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                    {
                        let resolved = {
                            let st = self.state.lock().await;
                            st.session_aliases.get(&sid).cloned().unwrap_or(sid)
                        };
                        params.insert("sessionId".to_string(), Value::String(resolved));
                    }
                }
            }
            _ => {}
        }

        (val, method)
    }
}

#[async_trait]
impl Transport for DevinCloudTransport {
    fn resolved_session_id(&self) -> Option<String> {
        self.resolved_session.lock().ok().and_then(|g| g.clone())
    }

    fn resolved_org_id(&self) -> Option<String> {
        self.resolved_org.lock().ok().and_then(|g| g.clone())
    }

    fn subscribe_background_frames(&self) -> Option<broadcast::Receiver<String>> {
        Some(self.bg_events_tx.subscribe())
    }

    async fn send(&self, message: String) -> Result<()> {
        self.ensure_connected().await?;
        let rewritten = if let Ok(val) = serde_json::from_str::<Value>(&message) {
            let (out, _) = self.rewrite_outgoing_request(val).await;
            out.to_string()
        } else {
            message
        };
        self.raw_send(rewritten).await
    }

    async fn recv(&self) -> Result<Option<String>> {
        let mut rx = self.raw_subscribe().await?;
        match rx.recv().await {
            Ok(line) => Ok(Some(line)),
            Err(broadcast::error::RecvError::Lagged(_)) => self.recv().await,
            Err(broadcast::error::RecvError::Closed) => Ok(None),
        }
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
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String> {
        self.ensure_connected().await?;

        let parsed = serde_json::from_str::<Value>(&request)?;
        let req_id = parsed
            .get("id")
            .cloned()
            .ok_or(TransportError::IdMismatch)?;
        let (mut rewritten, method) = self.rewrite_outgoing_request(parsed).await;

        // Intercept REST-backed cloud launch configOptions (`playbook_id`, `snapshot_id`, `max_acu_limit`).
        if method == "session/set_config_option" {
            let config_id = rewritten
                .get("params")
                .and_then(|p| p.get("configId"))
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let value = rewritten
                .get("params")
                .and_then(|p| p.get("value"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();

            if matches!(config_id, "playbook_id" | "snapshot_id" | "max_acu_limit") {
                {
                    let mut st = self.state.lock().await;
                    match config_id {
                        "playbook_id" => {
                            st.launch_options.playbook_id =
                                if value.is_empty() { None } else { Some(value) };
                        }
                        "snapshot_id" => {
                            st.launch_options.snapshot_id =
                                if value.is_empty() { None } else { Some(value) };
                        }
                        "max_acu_limit" => {
                            st.launch_options.max_acu_limit = value.parse::<i64>().ok().filter(|&v| v > 0);
                        }
                        _ => {}
                    }
                }
                let updated_options = self.build_augmented_config_options().await;
                return Ok(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "configOptions": updated_options,
                    }
                })
                .to_string());
            }
        }

        // Hybrid REST v3 session launch on the first prompt when playbook/snapshot/ACU limit/tags are configured.
        if method == "session/prompt" {
            let (
                should_use_rest,
                effective_org_id,
                native_supports_image,
                native_supports_audio,
                native_supports_embedded,
            ) = {
                let st = self.state.lock().await;
                let org = self.org_id.clone().or_else(|| st.discovered_org_id.clone());
                let use_rest = !st.prompt_sent
                    && st.launch_options.needs_rest_create()
                    && org.is_some()
                    && self.api_client.is_some();
                (
                    use_rest,
                    org,
                    st.native_supports_image,
                    st.native_supports_audio,
                    st.native_supports_embedded,
                )
            };

            if should_use_rest {
                let old_sid = rewritten
                    .get("params")
                    .and_then(|p| p.get("sessionId"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let (launch_opts, org_id, client) = {
                    let st = self.state.lock().await;
                    (
                        st.launch_options.clone(),
                        effective_org_id.unwrap(),
                        self.api_client.clone().unwrap(),
                    )
                };

                // Upload any inline image/audio/resource-blob blocks to Devin's attachments API
                // so the remote Devin Cloud VM receives them via `attachment_urls`.
                let attachments = extract_devin_binary_attachments(&rewritten);
                let mut uploaded_urls = Vec::new();
                let mut uploaded_resource_indices = HashSet::new();
                for att in attachments {
                    let bytes = crate::service::decode_base64(&att.data_base64).map_err(|e| {
                        TransportError::Agent(format!(
                            "Failed to decode attachment {} for Devin Cloud: {}",
                            att.filename, e
                        ))
                    })?;
                    let url = client
                        .upload_attachment(
                            &org_id,
                            att.filename,
                            bytes,
                            att.mime_type.as_deref(),
                        )
                        .await
                        .map_err(TransportError::Agent)?;
                    if att.kind == "resource" {
                        uploaded_resource_indices.insert(att.block_index);
                    }
                    uploaded_urls.push(url);
                }

                let prompt_text = extract_prompt_text(&rewritten, &uploaded_resource_indices);

                let create_req = DevinCreateSessionRequest {
                    prompt: prompt_text,
                    playbook_id: launch_opts.playbook_id.clone(),
                    snapshot_id: launch_opts.snapshot_id.clone(),
                    repos: if launch_opts.repos.is_empty() {
                        None
                    } else {
                        Some(launch_opts.repos.clone())
                    },
                    max_acu_limit: launch_opts.max_acu_limit,
                    tags: if launch_opts.tags.is_empty() {
                        None
                    } else {
                        Some(launch_opts.tags.clone())
                    },
                    attachment_urls: if uploaded_urls.is_empty() {
                        None
                    } else {
                        Some(uploaded_urls)
                    },
                    title: None,
                };

                let created = client
                    .create_session(&org_id, &create_req)
                    .await
                    .map_err(TransportError::Agent)?;
                let real_sid = created.session_id.clone();

                {
                    let mut st = self.state.lock().await;
                    if let Some(old) = old_sid {
                        st.session_aliases.insert(old, real_sid.clone());
                    }
                    st.active_session_id = Some(real_sid.clone());
                    st.prompt_sent = true;
                }
                self.set_resolved_session_id(real_sid.clone());

                // Attach live WebSocket to the newly created Devin Cloud session via session/resume.
                let resume_id = self.next_internal_id();
                let resume_req = json!({
                    "jsonrpc": "2.0",
                    "id": resume_id,
                    "method": "session/resume",
                    "params": {
                        "sessionId": real_sid,
                        "cwd": "",
                        "mcpServers": []
                    }
                })
                .to_string();
                let _ = self
                    .raw_request_response(
                        resume_req,
                        Some(&on_notification),
                        on_server_request.as_ref(),
                        on_traffic.as_ref(),
                    )
                    .await;

                // Notify user with a concise status chunk including the Devin session URL.
                let session_url = created.url.unwrap_or_else(|| {
                    let clean = real_sid.strip_prefix("devin-").unwrap_or(&real_sid);
                    format!("https://app.devin.ai/sessions/{}", clean)
                });
                let launch_note = json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": real_sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": format!("Devin Cloud session started ({}).\n\nLive VM: {}\n", real_sid, session_url)
                            }
                        }
                    }
                })
                .to_string();
                on_notification(launch_note);

                return Ok(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "stopReason": "end_turn"
                    }
                })
                .to_string());
            } else {
                // For WebSocket ACP v2 prompts, upload any binary attachments that Devin does not
                // accept natively over WS (e.g. non-image `resource` blobs, or `image`/`audio` when
                // Devin did not advertise native WS support) via `POST /organizations/{org_id}/attachments`
                // and replace them with Devin's `ATTACHMENT:"<url>"` reference. When Devin does not
                // natively support `embeddedContext`, also inline `embedded_text_resource` blocks
                // as fenced `type: "text"` blocks.
                let mut replacements: HashMap<usize, String> = HashMap::new();
                let mut uploaded_resource_indices: HashSet<usize> = HashSet::new();
                if let (Some(org_id), Some(client)) =
                    (effective_org_id.as_deref(), self.api_client.as_ref())
                {
                    let to_upload: Vec<DevinBinaryAttachment> =
                        extract_devin_binary_attachments(&rewritten)
                            .into_iter()
                            .filter(|att| match att.kind.as_str() {
                                "image" => !native_supports_image,
                                "audio" => !native_supports_audio,
                                "resource" => true,
                                _ => false,
                            })
                            .collect();
                    for att in to_upload {
                        let bytes =
                            crate::service::decode_base64(&att.data_base64).map_err(|e| {
                                TransportError::Agent(format!(
                                    "Failed to decode attachment {} for Devin Cloud: {}",
                                    att.filename, e
                                ))
                            })?;
                        let url = client
                            .upload_attachment(
                                org_id,
                                att.filename,
                                bytes,
                                att.mime_type.as_deref(),
                            )
                            .await
                            .map_err(TransportError::Agent)?;
                        if att.kind == "resource" {
                            uploaded_resource_indices.insert(att.block_index);
                        }
                        replacements.insert(att.block_index, url);
                    }
                }
                if !replacements.is_empty() || !native_supports_embedded {
                    rewrite_prompt_blocks_for_ws(
                        &mut rewritten,
                        &replacements,
                        &uploaded_resource_indices,
                        !native_supports_embedded,
                    );
                }
                let mut st = self.state.lock().await;
                st.prompt_sent = true;
            }
        }

        // Subscribe BEFORE sending `session/prompt` so we never miss notifications
        // emitted immediately after Devin's async ACK response.
        let post_ack_rx = if method == "session/prompt" {
            Some(self.raw_subscribe().await?)
        } else {
            None
        };

        let response = self
            .raw_request_response(
                rewritten.to_string(),
                Some(&on_notification),
                on_server_request.as_ref(),
                on_traffic.as_ref(),
            )
            .await?;

        // Devin Cloud's ACP v2 `session/prompt` returns an immediate ACK with no
        // `stopReason`, then streams `session/update` notifications asynchronously
        // until a `state_update` with `state: "idle"` / `stopReason` arrives.
        if method == "session/prompt" {
            if let Ok(resp_val) = serde_json::from_str::<Value>(&response) {
                let has_error = resp_val.get("error").is_some();
                let has_stop_reason = resp_val
                    .get("result")
                    .and_then(|r| r.get("stopReason"))
                    .and_then(|v| v.as_str())
                    .is_some();
                if !has_error && !has_stop_reason {
                    if let Some(rx) = post_ack_rx {
                        let target_sid = rewritten
                            .get("params")
                            .and_then(|p| p.get("sessionId"))
                            .and_then(|v| v.as_str());
                        let stop_reason = self
                            .wait_for_devin_turn_completion(
                                rx,
                                req_id.as_u64(),
                                target_sid,
                                Some(&on_notification),
                                on_server_request.as_ref(),
                                on_traffic.as_ref(),
                            )
                            .await?;
                        return Ok(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "stopReason": stop_reason,
                            }
                        })
                        .to_string());
                    }
                }
            }
        }

        // Post-process `initialize` to normalize ACP v2 (`info`, `capabilities`)
        // into Helix's ACP v1 `InitializeResult` shape (`agentInfo`, `agentCapabilities`).
        if method == "initialize" {
            if let Ok(mut resp_val) = serde_json::from_str::<Value>(&response) {
                if let Some(result) = resp_val.get_mut("result").and_then(|v| v.as_object_mut()) {
                    if !result.contains_key("agentInfo") {
                        if let Some(info) = result.get("info").cloned() {
                            result.insert("agentInfo".to_string(), info);
                        }
                    }
                    if !result.contains_key("agentCapabilities") {
                        let prompt_caps = result
                            .get("capabilities")
                            .and_then(|c| c.get("session"))
                            .and_then(|s| s.get("prompt"));
                        let native_image = prompt_caps
                            .and_then(|p| p.get("image"))
                            .map(cap_is_enabled)
                            .unwrap_or(false);
                        let native_audio = prompt_caps
                            .and_then(|p| p.get("audio"))
                            .map(cap_is_enabled)
                            .unwrap_or(false);
                        let native_embedded = prompt_caps
                            .and_then(|p| p.get("embeddedContext"))
                            .map(cap_is_enabled)
                            .unwrap_or(false);
                        {
                            let mut st = self.state.lock().await;
                            st.native_supports_image = native_image;
                            st.native_supports_audio = native_audio;
                            st.native_supports_embedded = native_embedded;
                        }
                        let can_upload = self.api_client.is_some();
                        result.insert(
                            "agentCapabilities".to_string(),
                            json!({
                                "sessionCapabilities": {
                                    "resume": {},
                                    "list": {}
                                },
                                "promptCapabilities": {
                                    "image": native_image || can_upload,
                                    "audio": native_audio || can_upload,
                                    "embeddedContext": native_embedded || can_upload
                                }
                            }),
                        );
                    }
                }
                return Ok(resp_val.to_string());
            }
        }

        // Post-process `session/new` to record the allocated session ID and augment `configOptions`.
        if method == "session/new" {
            if let Ok(mut resp_val) = serde_json::from_str::<Value>(&response) {
                if let Some(result) = resp_val.get_mut("result").and_then(|v| v.as_object_mut()) {
                    if let Some(sid) = result.get("sessionId").and_then(|v| v.as_str()) {
                        let sid_str = sid.to_string();
                        let native_opts: Vec<Value> = result
                            .get("configOptions")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default()
                            .into_iter()
                            .map(normalize_devin_config_option)
                            .collect();
                        let discovered_org = native_opts.iter().find_map(|opt| {
                            if opt.get("id").and_then(|v| v.as_str()) == Some("org_id") {
                                opt.get("currentValue")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(String::from)
                            } else {
                                None
                            }
                        });
                        {
                            let mut st = self.state.lock().await;
                            st.active_session_id = Some(sid_str.clone());
                            st.prompt_sent = false;
                            st.native_config_options = native_opts;
                            if st.discovered_org_id.is_none() {
                                if let Some(ref discovered) = discovered_org {
                                    self.set_resolved_org_id(discovered.clone());
                                }
                                st.discovered_org_id = discovered_org;
                            }
                        }
                        self.set_resolved_session_id(sid_str);
                    }
                    self.maybe_fetch_org_resources().await;
                    let augmented = self.build_augmented_config_options().await;
                    result.insert("configOptions".to_string(), Value::Array(augmented));
                }
                return Ok(resp_val.to_string());
            }
        }

        // Post-process `session/set_config_option` & `session/resume` responses to normalize `configId` -> `id`
        // and capture `org_id` if present.
        if matches!(method.as_str(), "session/set_config_option" | "session/resume") {
            if let Ok(mut resp_val) = serde_json::from_str::<Value>(&response) {
                if let Some(result) = resp_val.get_mut("result").and_then(|v| v.as_object_mut()) {
                    let meta_org = result
                        .get("_meta")
                        .and_then(|m| m.get("cognition.ai/session"))
                        .and_then(|s| s.get("cognition.ai/orgId"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    if let Some(arr) = result.get("configOptions").and_then(|v| v.as_array()) {
                        let normalized: Vec<Value> = arr
                            .iter()
                            .cloned()
                            .map(normalize_devin_config_option)
                            .collect();
                        let discovered_org = normalized
                            .iter()
                            .find_map(|opt| {
                                if opt.get("id").and_then(|v| v.as_str()) == Some("org_id") {
                                    opt.get("currentValue")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(String::from)
                                } else {
                                    None
                                }
                            })
                            .or(meta_org);
                        {
                            let mut st = self.state.lock().await;
                            // Preserve existing option choices if a config_option update omits them.
                            let merged: Vec<Value> = normalized
                                .into_iter()
                                .map(|mut next_opt| {
                                    let opt_id = next_opt
                                        .get("id")
                                        .and_then(|v| v.as_str())
                                        .map(String::from);
                                    let next_empty = next_opt
                                        .get("options")
                                        .and_then(|v| v.as_array())
                                        .map(|a| a.is_empty())
                                        .unwrap_or(true);
                                    if next_empty {
                                        if let Some(ref oid) = opt_id {
                                            if let Some(prev) = st.native_config_options.iter().find(
                                                |p| p.get("id").and_then(|v| v.as_str()) == Some(oid),
                                            ) {
                                                if let Some(prev_opts) = prev.get("options").cloned() {
                                                    if let Some(obj) = next_opt.as_object_mut() {
                                                        obj.insert("options".to_string(), prev_opts);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    next_opt
                                })
                                .collect();
                            st.native_config_options = merged;
                            if let Some(ref discovered) = discovered_org {
                                if st.discovered_org_id.is_none() {
                                    self.set_resolved_org_id(discovered.clone());
                                    st.discovered_org_id = Some(discovered.clone());
                                }
                            }
                        }
                        let augmented = self.build_augmented_config_options().await;
                        result.insert("configOptions".to_string(), Value::Array(augmented));
                    } else if let Some(discovered) = meta_org {
                        let mut st = self.state.lock().await;
                        if st.discovered_org_id.is_none() {
                            self.set_resolved_org_id(discovered.clone());
                            st.discovered_org_id = Some(discovered);
                        }
                    }
                }
                return Ok(resp_val.to_string());
            }
        }

        Ok(response)
    }

    async fn close(&self) -> Result<()> {
        let mut guard = self.conn.lock().await;
        if let Some(live) = guard.take() {
            live.close().await;
        }
        Ok(())
    }
}

fn normalize_devin_config_option(mut opt: Value) -> Value {
    if let Some(obj) = opt.as_object_mut() {
        if !obj.contains_key("id") {
            if let Some(cid) = obj.remove("configId") {
                obj.insert("id".to_string(), cid);
            }
        }
        // Tag Devin's `devin_version` selector as category "model" so Helix's
        // UnifiedModelPicker and /model command treat it as the primary model picker.
        if obj.get("id").and_then(|v| v.as_str()) == Some("devin_version")
            && !obj.contains_key("category")
        {
            obj.insert("category".to_string(), Value::String("model".to_string()));
        }
    }
    opt
}

fn is_response_for_id(message: &str, req_id: u64) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(message) else {
        return false;
    };
    v.get("id").and_then(|id| id.as_u64()) == Some(req_id) && v.get("method").is_none()
}

fn extract_server_request(message: &str) -> Option<(String, Value, Value)> {
    let v = serde_json::from_str::<Value>(message).ok()?;
    let method = v.get("method")?.as_str()?.to_string();
    let id = v.get("id")?.clone();
    let params = v.get("params").cloned().unwrap_or(Value::Null);
    Some((method, id, params))
}

fn cap_is_enabled(val: &Value) -> bool {
    match val {
        Value::Bool(b) => *b,
        Value::Object(_) => true,
        _ => false,
    }
}

struct DevinBinaryAttachment {
    block_index: usize,
    kind: String,
    filename: String,
    mime_type: Option<String>,
    data_base64: String,
}

fn mime_to_ext(mime_type: Option<&str>, fallback: &str) -> String {
    let Some(mime) = mime_type else {
        return fallback.to_string();
    };
    let normalized = mime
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
        "audio/mp4" | "audio/m4a" => "m4a".to_string(),
        "application/pdf" => "pdf".to_string(),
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
            fallback.to_string()
        }
    }
}

fn filename_from_uri(uri: &str) -> Option<String> {
    let stripped = uri.trim().trim_end_matches('/');
    let seg = stripped.rsplit(['/', '\\']).next()?;
    if seg.is_empty() {
        None
    } else {
        Some(seg.to_string())
    }
}

fn extract_devin_binary_attachments(req: &Value) -> Vec<DevinBinaryAttachment> {
    let mut out = Vec::new();
    let Some(arr) = req
        .get("params")
        .and_then(|p| p.get("prompt"))
        .and_then(|v| v.as_array())
    else {
        return out;
    };
    for (idx, block) in arr.iter().enumerate() {
        let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "image" | "audio" => {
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
                    .map(String::from);
                let ext = mime_to_ext(
                    mime_type.as_deref(),
                    if kind == "image" { "png" } else { "mp3" },
                );
                out.push(DevinBinaryAttachment {
                    block_index: idx,
                    kind: kind.to_string(),
                    filename: format!("{}-{}.{}", kind, idx + 1, ext),
                    mime_type,
                    data_base64: data.to_string(),
                });
            }
            "resource" => {
                let Some(res) = block.get("resource") else {
                    continue;
                };
                let blob = res
                    .get("blob")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if blob.is_empty() {
                    continue;
                }
                let mime_type = res
                    .get("mimeType")
                    .or_else(|| res.get("mime_type"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let filename = res
                    .get("uri")
                    .and_then(|v| v.as_str())
                    .and_then(filename_from_uri)
                    .unwrap_or_else(|| {
                        format!("attachment-{}.{}", idx + 1, mime_to_ext(mime_type.as_deref(), "bin"))
                    });
                out.push(DevinBinaryAttachment {
                    block_index: idx,
                    kind: "resource".to_string(),
                    filename,
                    mime_type,
                    data_base64: blob.to_string(),
                });
            }
            _ => {}
        }
    }
    out
}

fn format_embedded_text_resource(block: &Value) -> Option<String> {
    if block.get("type").and_then(|v| v.as_str()) != Some("resource") {
        return None;
    }
    let res = block.get("resource")?;
    let text = res.get("text").and_then(|v| v.as_str())?;
    let filename = res
        .get("uri")
        .and_then(|v| v.as_str())
        .and_then(filename_from_uri);
    let mime_type = res
        .get("mimeType")
        .or_else(|| res.get("mime_type"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ext = filename
        .as_deref()
        .and_then(|name| std::path::Path::new(name).extension())
        .and_then(|e| e.to_str())
        .unwrap_or("");
    let header = match (filename.as_deref(), mime_type) {
        (Some(name), Some(mime)) => format!("[Attached file: {} ({})]", name, mime),
        (Some(name), None) => format!("[Attached file: {}]", name),
        (None, Some(mime)) => format!("[Attached file ({})]", mime),
        (None, None) => "[Attached file]".to_string(),
    };
    let fence = if text.contains("```") { "````" } else { "```" };
    Some(format!("{}\n{}{}\n{}\n{}", header, fence, ext, text, fence))
}

fn is_local_staged_attachment_note(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("[Attached file:")
        && trimmed.contains("saved at:")
        && trimmed.contains("You can inspect or read this file from that path.]")
}

fn rewrite_prompt_blocks_for_ws(
    req: &mut Value,
    replacements: &HashMap<usize, String>,
    uploaded_resource_indices: &HashSet<usize>,
    rewrite_text_resources: bool,
) {
    let Some(arr) = req
        .get_mut("params")
        .and_then(|p| p.get_mut("prompt"))
        .and_then(|v| v.as_array_mut())
    else {
        return;
    };
    let mut new_blocks = Vec::with_capacity(arr.len());
    for (idx, block) in arr.drain(..).enumerate() {
        if let Some(url) = replacements.get(&idx) {
            new_blocks.push(json!({
                "type": "text",
                "text": format!("ATTACHMENT:\"{}\"", url),
            }));
        } else if rewrite_text_resources
            && block.get("type").and_then(|v| v.as_str()) == Some("resource")
        {
            if let Some(formatted) = format_embedded_text_resource(&block) {
                new_blocks.push(json!({
                    "type": "text",
                    "text": formatted,
                }));
            } else {
                new_blocks.push(block);
            }
        } else if idx > 0
            && uploaded_resource_indices.contains(&(idx - 1))
            && block.get("type").and_then(|v| v.as_str()) == Some("text")
            && block
                .get("text")
                .and_then(|v| v.as_str())
                .is_some_and(is_local_staged_attachment_note)
        {
            // Drop the local host temp-path fallback note immediately following an uploaded
            // `embedded_blob_resource` block while preserving unrelated fallback notes (e.g. >10 MB).
            continue;
        } else {
            new_blocks.push(block);
        }
    }
    *arr = new_blocks;
}

fn extract_prompt_text(req: &Value, uploaded_resource_indices: &HashSet<usize>) -> String {
    let mut parts = Vec::new();
    if let Some(arr) = req
        .get("params")
        .and_then(|p| p.get("prompt"))
        .and_then(|v| v.as_array())
    {
        for (idx, block) in arr.iter().enumerate() {
            if let Some(formatted) = format_embedded_text_resource(block) {
                parts.push(formatted);
            } else if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                if idx > 0
                    && uploaded_resource_indices.contains(&(idx - 1))
                    && is_local_staged_attachment_note(text)
                {
                    continue;
                }
                if !text.trim().is_empty() {
                    parts.push(text.to_string());
                }
            }
        }
    }
    parts.join("\n\n")
}
