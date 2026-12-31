use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::{save_app_control_config, AppControlConfig};
use helix_core::captain::{
    build_captain_system_prompt, build_captain_thin_router_hard_interrupt_prompt,
    build_captain_thin_router_soft_nudge, CaptainManager, CaptainTurnKind,
    CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX, DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
    DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{MESSAGE_VISIBILITY_INTERNAL, SESSION_KIND_CAPTAIN};
use helix_core::service::{self, AcpSessionManager, CachedAcpSession};
use helix_core::ui_preferences::{save_ui_settings, UiSettings};

struct RecordingSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: StdMutex::new(Vec::new()),
        })
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut events) = self.events.lock() {
            events.push((event.to_string(), payload));
        }
    }
}

async fn post_mcp(port: u16, token: &str, session_id: Option<&str>, body: Value) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let target = match session_id {
        Some(sid) => format!("/mcp?session_id={}", sid),
        None => "/mcp".to_string(),
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        port,
        token,
        body_str.len(),
        body_str
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8_lossy(&resp);
    let (_, body_part) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(body_part).expect("valid json-rpc response")
}

async fn call_mcp_tool(port: u16, token: &str, session_id: &str, name: &str, args: Value) -> Value {
    post_mcp(
        port,
        token,
        Some(session_id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": name, "arguments": args }
        }),
    )
    .await
}

fn content_blocks(resp: &Value) -> Vec<Value> {
    resp["result"]["content"]
        .as_array()
        .expect("content array")
        .clone()
}

fn parse_first_block(resp: &Value) -> Value {
    let blocks = content_blocks(resp);
    assert!(!blocks.is_empty(), "tool result must have a content block");
    let text = blocks[0]["text"].as_str().expect("first block text");
    serde_json::from_str(text).expect("first tool content block must be valid json")
}

fn guardrail_block(resp: &Value) -> Option<String> {
    let blocks = content_blocks(resp);
    if blocks.len() < 2 {
        return None;
    }
    for block in blocks.iter().skip(1) {
        let text = block["text"].as_str().unwrap_or("");
        if text.starts_with(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX) {
            return Some(text.to_string());
        }
    }
    None
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-thin-router".to_string(),
        agent_id: agent_id.to_string(),
        working_dir: working_dir.to_string(),
        config_options: Vec::new(),
        context_sent: true,
        needs_context_reinjection: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: false,
        supports_session_resume: false,
        supports_session_fork: false,
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    }
}

#[derive(Clone, Default)]
struct TurnScript {
    post_message_first: Option<&'static str>,
    native_tool_calls: usize,
    native_tool_updates: bool,
    helix_app_notification: Option<&'static str>,
    mcp_calls: Vec<&'static str>,
    wait_for_cancel: bool,
}

struct ScriptedTransport {
    prompts: StdMutex<Vec<String>>,
    mcp_responses: StdMutex<Vec<Value>>,
    scripts: StdMutex<VecDeque<TurnScript>>,
    cancel_count: AtomicUsize,
    cancel_notify: Notify,
    mcp_port: u16,
    mcp_token: String,
    helix_session_id: String,
}

impl ScriptedTransport {
    fn new(mcp_port: u16, mcp_token: String, helix_session_id: String) -> Arc<Self> {
        Arc::new(Self {
            prompts: StdMutex::new(Vec::new()),
            mcp_responses: StdMutex::new(Vec::new()),
            scripts: StdMutex::new(VecDeque::new()),
            cancel_count: AtomicUsize::new(0),
            cancel_notify: Notify::new(),
            mcp_port,
            mcp_token,
            helix_session_id,
        })
    }

    fn push_script(&self, script: TurnScript) {
        self.scripts.lock().unwrap().push_back(script);
    }

    fn prompt_count(&self) -> usize {
        self.prompts.lock().unwrap().len()
    }

    fn prompts(&self) -> Vec<String> {
        self.prompts.lock().unwrap().clone()
    }

    fn mcp_responses(&self) -> Vec<Value> {
        self.mcp_responses.lock().unwrap().clone()
    }

    fn extract_prompt_text(request: &str) -> String {
        let v: Value = serde_json::from_str(request).unwrap_or(Value::Null);
        v.get("params")
            .and_then(|p| p.get("prompt"))
            .and_then(|arr| arr.as_array())
            .and_then(|arr| arr.first())
            .and_then(|block| block.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string()
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }

    fn extract_method(request: &str) -> String {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| {
                v.get("method")
                    .and_then(|m| m.as_str())
                    .map(ToString::to_string)
            })
            .unwrap_or_default()
    }

    async fn wait_for_cancel_since(&self, before: usize, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        while self.cancel_count.load(Ordering::SeqCst) <= before {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let _ = tokio::time::timeout(
                remaining.min(Duration::from_millis(25)),
                self.cancel_notify.notified(),
            )
            .await;
        }
        true
    }
}

#[async_trait]
impl Transport for ScriptedTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
                self.cancel_count.fetch_add(1, Ordering::SeqCst);
                self.cancel_notify.notify_waiters();
            }
        }
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        let method = Self::extract_method(&request);
        if method != "session/prompt" {
            return Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string());
        }

        let prompt_text = Self::extract_prompt_text(&request);
        self.prompts.lock().unwrap().push(prompt_text);
        let cancel_before = self.cancel_count.load(Ordering::SeqCst);
        let script = self.scripts.lock().unwrap().pop_front().unwrap_or_default();

        if let Some(content) = script.post_message_first {
            let resp = call_mcp_tool(
                self.mcp_port,
                &self.mcp_token,
                &self.helix_session_id,
                "captain_post_message",
                json!({ "content": content, "kind": "update" }),
            )
            .await;
            self.mcp_responses.lock().unwrap().push(resp);
        }

        for i in 0..script.native_tool_calls {
            let call_id = format!("native-tc-{}-{}", id, i);
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-thin-router",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": call_id,
                            "title": format!("Read source file {}", i),
                            "name": "read",
                            "status": "in_progress",
                            "kind": "read"
                        }
                    }
                })
                .to_string(),
            );
            if script.native_tool_updates {
                on_notification(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "acp-thin-router",
                            "update": {
                                "sessionUpdate": "tool_call_update",
                                "toolCallId": call_id,
                                "title": format!("Read source file {}", i),
                                "name": "read",
                                "status": "completed",
                                "kind": "read"
                            }
                        }
                    })
                    .to_string(),
                );
            }
        }

        if let Some(name) = script.helix_app_notification {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-thin-router",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": format!("helix-app-tc-{}", id),
                            "title": name,
                            "name": name,
                            "status": "in_progress",
                            "kind": "other"
                        }
                    }
                })
                .to_string(),
            );
        }

        for tool_name in &script.mcp_calls {
            let resp = call_mcp_tool(
                self.mcp_port,
                &self.mcp_token,
                &self.helix_session_id,
                tool_name,
                json!({}),
            )
            .await;
            self.mcp_responses.lock().unwrap().push(resp);
        }

        let mut stop_reason = "end_turn";
        if script.wait_for_cancel {
            if self
                .wait_for_cancel_since(cancel_before, Duration::from_secs(3))
                .await
            {
                stop_reason = "cancelled";
            }
        }

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-thin-router",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "internal captain draft" }
                    }
                }
            })
            .to_string(),
        );

        Ok(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": stop_reason }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

async fn start_captain_mcp(
    db: &Db,
    acp: &Arc<AcpSessionManager>,
) -> (Arc<AppControlMcpServer>, String, u16) {
    let sink: Arc<dyn EventSink> = RecordingSink::new();
    let mcp_srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp.app_control.clone(),
        Arc::downgrade(acp),
        Some(sink),
    )
    .await
    .expect("start app control mcp");
    *acp.app_control_mcp.lock().await = Some(Arc::clone(&mcp_srv));
    let token = mcp_srv.bearer_token().to_string();
    let port = mcp_srv.port;
    (mcp_srv, token, port)
}

async fn setup_captain_with_transport(
    db: &Db,
    acp: &Arc<AcpSessionManager>,
    title: &str,
) -> (String, Arc<ScriptedTransport>, u16, String) {
    let agent = service::create_agent_connection(
        db,
        format!("{} Agent", title),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");
    let captain = service::create_session_with_worker_and_kind(
        db,
        None,
        title.to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let (_, token, port) = start_captain_mcp(db, acp).await;
    let transport = ScriptedTransport::new(port, token.clone(), captain.id.clone());
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(
            Arc::clone(&transport) as Arc<dyn Transport>,
            &agent.id,
            "/tmp",
        ),
    );
    (captain.id, transport, port, token)
}

async fn wait_until(label: &str, mut condition: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if condition() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {label}");
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[tokio::test]
async fn thin_router_defaults_configuration_and_prompt_stop_check() {
    let manager = CaptainManager::default();
    assert_eq!(manager.thin_router_soft_tool_limit(), 6);
    assert_eq!(manager.thin_router_hard_tool_limit(), 20);
    assert!(manager.thin_router_hard_interrupt_enabled());
    assert_eq!(
        DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
        manager.thin_router_soft_tool_limit()
    );
    assert_eq!(
        DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
        manager.thin_router_hard_tool_limit()
    );

    assert!(manager.thin_router_guardrail_enabled());
    assert!(!manager.thin_router_delegation_reminder_only());

    manager.set_thin_router_guardrail_enabled(false);
    manager.set_thin_router_delegation_reminder_only(true);
    assert!(!manager.thin_router_guardrail_enabled());
    assert!(manager.thin_router_delegation_reminder_only());
    manager.set_thin_router_guardrail_enabled(true);
    manager.set_thin_router_delegation_reminder_only(false);

    manager.set_thin_router_soft_tool_limit(4);
    manager.set_thin_router_hard_tool_limit(9);
    manager.set_thin_router_hard_interrupt_enabled(false);
    assert_eq!(manager.thin_router_soft_tool_limit(), 4);
    assert_eq!(manager.thin_router_hard_tool_limit(), 9);
    assert!(!manager.thin_router_hard_interrupt_enabled());
    manager.set_thin_router_soft_tool_limit(0);
    manager.set_thin_router_hard_tool_limit(9999);
    assert_eq!(manager.thin_router_soft_tool_limit(), 1);
    assert_eq!(manager.thin_router_hard_tool_limit(), 200);

    let soft_nudge = build_captain_thin_router_soft_nudge(6);
    assert!(soft_nudge.starts_with(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX));
    assert!(soft_nudge.contains("6 tool calls this turn without messaging the user or delegating"));
    assert!(soft_nudge.contains("1-2"));
    assert!(soft_nudge.contains("app_create_session"));
    assert!(soft_nudge.contains("lightweight: true"));
    assert!(soft_nudge.contains("captain_post_message"));
    assert!(soft_nudge.contains("end your turn"));
    let hard_prompt = build_captain_thin_router_hard_interrupt_prompt(20);
    assert!(hard_prompt.starts_with(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX));
    assert!(hard_prompt.contains("interrupted by the thin-router guard after 20 tool calls"));
    assert!(hard_prompt.contains("without a user update"));
    assert!(hard_prompt.contains("captain_post_message"));
    assert!(hard_prompt.contains("lightweight: true"));
    assert!(hard_prompt.contains("app_create_session"));
    assert!(hard_prompt.contains("end your turn"));
    assert!(
        !soft_nudge.contains('\u{2014}'),
        "soft nudge must avoid em-dash"
    );
    assert!(
        !hard_prompt.contains('\u{2014}'),
        "hard prompt must avoid em-dash"
    );

    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Prompt Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let prompt = build_captain_system_prompt(&captain, None);
    assert!(prompt.contains("STOP CHECK (before your 3rd tool call in any turn)"));
    assert!(prompt.contains("Ask whether the user has heard from you this turn"));
    assert!(prompt.contains("post a one-line update via `captain_post_message`"));
    assert!(prompt.contains("lightweight helper (`app_create_session` with `lightweight: true`)"));
}

#[tokio::test]
async fn thin_router_mcp_counter_soft_nudge_and_resets() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    let (mcp_srv, token, port) = start_captain_mcp(&db, &acp).await;
    let agent = service::create_agent_connection(
        &db,
        "Counter Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Counter Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let standard = service::create_session(&db, None, "Standard Chat".to_string(), None)
        .await
        .expect("create standard session");

    let count = || {
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain.id)
    };
    assert_eq!(count(), 0);

    // Calls 1-5 count up without a nudge.
    for expected in 1..=5 {
        let resp = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
        let parsed = parse_first_block(&resp);
        assert_eq!(
            parsed["ok"],
            json!(true),
            "tool call {expected} should succeed"
        );
        assert!(
            guardrail_block(&resp).is_none(),
            "no soft nudge before the soft threshold"
        );
        assert_eq!(count(), expected);
    }

    // 6th call reaches the soft threshold and appends the guardrail as a second text block.
    let resp6 = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
    let parsed6 = parse_first_block(&resp6);
    assert_eq!(parsed6["ok"], json!(true));
    let nudge6 = guardrail_block(&resp6).expect("soft nudge on 6th tool call");
    assert!(nudge6.contains("6 tool calls this turn without messaging the user or delegating"));
    assert!(nudge6.contains("1-2"));
    assert!(nudge6.contains("app_create_session"));
    assert!(nudge6.contains("lightweight: true"));
    assert!(nudge6.contains("captain_post_message"));
    assert!(nudge6.contains("end your turn"));
    assert_eq!(count(), 6);

    // Calls 7-11 stay below the next multiple of 6.
    for expected in 7..=11 {
        let resp = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
        assert!(guardrail_block(&resp).is_none());
        assert_eq!(count(), expected);
    }

    // 12th call nudges again once.
    let resp12 = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
    let nudge12 = guardrail_block(&resp12).expect("soft nudge on 12th tool call");
    assert!(nudge12.contains("12 tool calls this turn without messaging the user or delegating"));
    assert_eq!(count(), 12);

    // Successful captain_post_message reaches the user and resets the counter.
    let post_resp = call_mcp_tool(
        port,
        &token,
        &captain.id,
        "captain_post_message",
        json!({ "content": "On it, delegating now.", "kind": "update" }),
    )
    .await;
    let post_parsed = parse_first_block(&post_resp);
    assert_eq!(post_parsed["ok"], json!(true));
    assert!(
        guardrail_block(&post_resp).is_none(),
        "successful comms tool call must not carry a guardrail nudge"
    );
    assert_eq!(count(), 0);

    // Four more calls, then a successful app_create_session delegates and resets.
    for expected in 1..=4 {
        let _resp = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
        assert_eq!(count(), expected);
    }
    let create_resp = call_mcp_tool(
        port,
        &token,
        &captain.id,
        "app_create_session",
        json!({ "title": "Thin Router Helper", "lightweight": true }),
    )
    .await;
    let create_parsed = parse_first_block(&create_resp);
    assert_eq!(
        create_parsed["ok"],
        json!(true),
        "app_create_session should succeed: {}",
        create_parsed
    );
    assert!(guardrail_block(&create_resp).is_none());
    assert_eq!(count(), 0, "app_create_session must reset the counter");

    // Thresholds restart from zero after the reset.
    for expected in 1..=6 {
        let resp = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
        if expected < 6 {
            assert!(guardrail_block(&resp).is_none());
        } else {
            let nudge = guardrail_block(&resp).expect("nudge at 6 after reset");
            assert!(
                nudge.contains("6 tool calls this turn without messaging the user or delegating"),
                "nudge should count from the reset, got: {nudge}"
            );
        }
        assert_eq!(count(), expected);
    }

    // A new Captain user turn resets the counter.
    acp.captain_manager.begin_turn(
        &captain.id,
        "turn-reset".to_string(),
        CaptainTurnKind::UserInitiated,
        0,
    );
    assert_eq!(count(), 0);
    let _resp = call_mcp_tool(port, &token, &captain.id, "app_list_projects", json!({})).await;
    assert_eq!(count(), 1);

    // Non-Captain sessions never count tool calls or receive the guardrail note.
    for _ in 0..8 {
        let resp = call_mcp_tool(port, &token, &standard.id, "app_list_projects", json!({})).await;
        let parsed = parse_first_block(&resp);
        assert_eq!(parsed["ok"], json!(true));
        assert!(
            guardrail_block(&resp).is_none(),
            "non-Captain sessions must not receive thin-router guardrail blocks"
        );
    }
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&standard.id),
        0
    );
    drop(mcp_srv);
}

#[tokio::test]
async fn thin_router_counts_native_tool_calls_dedupes_updates_and_nudges_next_mcp_result() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    let (captain_id, transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "Native Count Captain").await;

    // First turn: 5 native tool_call notifications (each followed by a tool_call_update
    // that must not double-count), one helix-app MCP tool_call notification that is
    // counted at the MCP boundary instead, and one real MCP app_list_projects call.
    transport.push_script(TurnScript {
        native_tool_calls: 5,
        native_tool_updates: true,
        helix_app_notification: Some("app_list_projects"),
        mcp_calls: vec!["app_list_projects"],
        ..Default::default()
    });
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "[Captain Event Batch] Check the repo".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("wakeup turn succeeds");

    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain_id),
        6,
        "5 native tool calls plus 1 MCP tool call must count exactly once each"
    );
    let responses = transport.mcp_responses();
    assert_eq!(responses.len(), 1);
    let nudge = guardrail_block(&responses[0])
        .expect("6th tool call is the MCP result and must carry the soft nudge");
    assert!(nudge.contains("6 tool calls this turn without messaging the user or delegating"));

    // Second turn starts from zero.
    transport.push_script(TurnScript {
        native_tool_calls: 2,
        native_tool_updates: true,
        ..Default::default()
    });
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "[Captain Event Batch] Second check".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("second wakeup turn succeeds");
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain_id),
        2,
        "new turn must reset the counter before counting"
    );
    assert_eq!(transport.prompt_count(), 2);
}

#[tokio::test]
async fn thin_router_hard_threshold_interrupts_once_and_reminder_does_not_loop() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (captain_id, transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "Hard Guard Captain").await;
    let sink: Arc<dyn EventSink> = RecordingSink::new();

    // Turn 1 (user): 20 native tool calls without a comms/delegation call. The turn
    // blocks until the thin-router guard cancels it like "Send now".
    transport.push_script(TurnScript {
        native_tool_calls: 20,
        wait_for_cancel: true,
        ..Default::default()
    });
    // Turn 2 (internal guardrail reminder): misbehave again with 25 native calls.
    // The hard interrupt is already spent for this user turn episode, so it must
    // NOT be cancelled again and must NOT queue another reminder.
    transport.push_script(TurnScript {
        native_tool_calls: 25,
        wait_for_cancel: false,
        ..Default::default()
    });

    service::send_prompt(
        Some(Arc::clone(&sink)),
        &db,
        &acp,
        captain_id.clone(),
        "Investigate the whole codebase inline".to_string(),
        None,
    )
    .await
    .expect("send_prompt unwinds cleanly after guard interrupt");

    wait_until("guard reminder prompt dispatched and settled", || {
        transport.prompt_count() >= 2
            && !acp.pending_messages.is_dispatching(&captain_id)
            && !acp.captain_manager.is_in_turn(&captain_id)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(120)).await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport.prompt_count(),
        2,
        "exactly one user turn and one guard reminder prompt must run"
    );
    let prompts = transport.prompts();
    assert!(prompts[0].contains("Investigate the whole codebase inline"));
    let reminder = &prompts[1];
    assert!(reminder.contains(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX));
    assert!(reminder.contains(
        "interrupted by the thin-router guard after 20 tool calls without a user update"
    ));
    assert!(reminder.contains("captain_post_message"));
    assert!(reminder.contains("lightweight: true"));
    assert!(reminder.contains("app_create_session"));
    assert!(reminder.contains("end your turn"));
    assert!(
        !reminder.contains('\u{2014}'),
        "hard interrupt prompt must not contain em-dash characters"
    );

    let pending = service::get_pending_messages(&acp, captain_id.clone());
    assert!(
        pending.items.is_empty() && pending.priority_id.is_none(),
        "reminder must drain cleanly and leave no paused/wedged pending queue: {pending:?}"
    );
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain_id),
        25,
        "reminder turn counts its own calls without re-triggering the hard interrupt"
    );
    assert!(acp
        .captain_manager
        .captain_thin_router_hard_interrupt_fired(&captain_id));

    // Reminder is persisted as an internal system message, never a visible user message.
    let all_messages =
        service::list_messages_for_session_with_options(&db, captain_id.clone(), true)
            .await
            .expect("list all messages");
    let reminder_messages: Vec<_> = all_messages
        .iter()
        .filter(|m| m.content.contains(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX))
        .collect();
    assert_eq!(reminder_messages.len(), 1);
    assert_eq!(reminder_messages[0].visibility, MESSAGE_VISIBILITY_INTERNAL);
    assert_eq!(reminder_messages[0].role, "system");

    // A fresh user turn re-arms the hard interrupt exactly once, and still never loops.
    transport.push_script(TurnScript {
        native_tool_calls: 20,
        wait_for_cancel: true,
        ..Default::default()
    });
    transport.push_script(TurnScript {
        native_tool_calls: 0,
        wait_for_cancel: false,
        ..Default::default()
    });
    service::send_prompt(
        Some(Arc::clone(&sink)),
        &db,
        &acp,
        captain_id.clone(),
        "Second inline investigation".to_string(),
        None,
    )
    .await
    .expect("second user turn unwinds cleanly");

    wait_until(
        "second guard reminder prompt dispatched and settled",
        || {
            transport.prompt_count() >= 4
                && !acp.pending_messages.is_dispatching(&captain_id)
                && !acp.captain_manager.is_in_turn(&captain_id)
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 2);
    assert_eq!(transport.prompt_count(), 4);
    assert!(transport.prompts()[3].contains("after 20 tool calls without a user update"));
}

#[tokio::test]
async fn thin_router_hard_threshold_skips_posted_turn_and_non_captain_sessions() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());

    // Captain turn that already called captain_post_message: hard interrupt must not fire.
    let (captain_id, captain_transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "Posted First Captain").await;
    captain_transport.push_script(TurnScript {
        post_message_first: Some("Acknowledged, delegating now."),
        native_tool_calls: 25,
        wait_for_cancel: false,
        ..Default::default()
    });
    service::send_prompt(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "Handle this request".to_string(),
        None,
    )
    .await
    .expect("turn with comms tool call completes normally");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(captain_transport.prompt_count(), 1);
    assert_eq!(captain_transport.cancel_count.load(Ordering::SeqCst), 0);
    let post_resp = captain_transport
        .mcp_responses()
        .into_iter()
        .next()
        .expect("captain_post_message response");
    assert_eq!(parse_first_block(&post_resp)["ok"], json!(true));

    // Non-Captain session with the same 25 native tool calls never counts or interrupts.
    let agent = service::create_agent_connection(
        &db,
        "Standard Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create standard agent");
    let standard = service::create_session(
        &db,
        None,
        "Standard Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create standard session");
    let standard_transport = ScriptedTransport::new(0, String::new(), standard.id.clone());
    standard_transport.push_script(TurnScript {
        native_tool_calls: 25,
        wait_for_cancel: false,
        ..Default::default()
    });
    acp.sessions.lock().await.insert(
        standard.id.clone(),
        make_cached_session(
            Arc::clone(&standard_transport) as Arc<dyn Transport>,
            &agent.id,
            "/tmp",
        ),
    );
    service::send_prompt(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        standard.id.clone(),
        "Do standard work".to_string(),
        None,
    )
    .await
    .expect("standard session turn succeeds");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(standard_transport.prompt_count(), 1);
    assert_eq!(standard_transport.cancel_count.load(Ordering::SeqCst), 0);
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&standard.id),
        0
    );
}

#[tokio::test]
async fn thin_router_hard_threshold_can_trigger_from_mcp_tool_calls_with_custom_limits() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    service::update_ui_settings_with_captain(
        &db,
        &acp,
        UiSettings {
            captain_thin_router_soft_tool_limit: 2,
            captain_thin_router_hard_tool_limit: 5,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save custom thin-router limits");
    let (captain_id, transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "MCP Hard Guard Captain").await;

    transport.push_script(TurnScript {
        mcp_calls: vec![
            "app_list_projects",
            "app_list_projects",
            "app_list_projects",
            "app_list_projects",
            "app_list_projects",
        ],
        wait_for_cancel: true,
        ..Default::default()
    });
    transport.push_script(TurnScript::default());

    service::send_prompt(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "Use MCP tools inline".to_string(),
        None,
    )
    .await
    .expect("MCP-driven turn unwinds cleanly");

    wait_until("MCP-driven guard reminder settled", || {
        transport.prompt_count() >= 2
            && !acp.pending_messages.is_dispatching(&captain_id)
            && !acp.captain_manager.is_in_turn(&captain_id)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert_eq!(transport.prompt_count(), 2);
    let prompts = transport.prompts();
    assert!(prompts[1].contains("interrupted by the thin-router guard after 5 tool calls"));
    let responses = transport.mcp_responses();
    assert_eq!(responses.len(), 5);
    let nudge2 = guardrail_block(&responses[1]).expect("soft nudge at custom limit 2");
    assert!(nudge2.contains("2 tool calls this turn without messaging the user or delegating"));
    assert!(
        guardrail_block(&responses[0]).is_none(),
        "first call has no nudge"
    );
}

#[tokio::test]
async fn thin_router_settings_shape_defaults_and_round_trip() {
    let defaults = UiSettings::default();
    assert!(defaults.captain_thin_router_guardrail_enabled);
    assert_eq!(defaults.captain_thin_router_soft_tool_limit, 6);
    assert_eq!(defaults.captain_thin_router_hard_tool_limit, 20);
    assert!(!defaults.captain_thin_router_delegation_reminder_only);

    let json = serde_json::to_value(&defaults).expect("serialize ui settings");
    assert_eq!(json["captainThinRouterGuardrailEnabled"], json!(true));
    assert_eq!(json["captainThinRouterSoftToolLimit"], json!(6));
    assert_eq!(json["captainThinRouterHardToolLimit"], json!(20));
    assert_eq!(json["captainThinRouterDelegationReminderOnly"], json!(false));

    let legacy: UiSettings =
        serde_json::from_str(r#"{"maxConsecutiveAutonomousWakeups":25}"#)
            .expect("legacy partial settings deserialize");
    assert_eq!(legacy.max_consecutive_autonomous_wakeups, 25);
    assert!(legacy.captain_thin_router_guardrail_enabled);
    assert_eq!(legacy.captain_thin_router_soft_tool_limit, 6);
    assert_eq!(legacy.captain_thin_router_hard_tool_limit, 20);
    assert!(!legacy.captain_thin_router_delegation_reminder_only);

    let low = UiSettings {
        captain_thin_router_soft_tool_limit: 0,
        captain_thin_router_hard_tool_limit: 0,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(low.captain_thin_router_soft_tool_limit, 1);
    assert_eq!(low.captain_thin_router_hard_tool_limit, 1);
    let high = UiSettings {
        captain_thin_router_soft_tool_limit: 9999,
        captain_thin_router_hard_tool_limit: 9999,
        ..Default::default()
    }
    .sanitized();
    assert_eq!(high.captain_thin_router_soft_tool_limit, 100);
    assert_eq!(high.captain_thin_router_hard_tool_limit, 200);

    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let custom = UiSettings {
        captain_thin_router_guardrail_enabled: false,
        captain_thin_router_soft_tool_limit: 9,
        captain_thin_router_hard_tool_limit: 33,
        captain_thin_router_delegation_reminder_only: true,
        ..Default::default()
    };
    let saved = service::update_ui_settings_with_captain(&db, &acp, custom.clone(), None)
        .await
        .expect("save custom guardrail settings");
    assert_eq!(saved, custom);
    assert_eq!(service::get_ui_settings(&db).await, custom);
    assert!(!acp.captain_manager.thin_router_guardrail_enabled());
    assert_eq!(acp.captain_manager.thin_router_soft_tool_limit(), 9);
    assert_eq!(acp.captain_manager.thin_router_hard_tool_limit(), 33);
    assert!(acp.captain_manager.thin_router_delegation_reminder_only());

    let fresh = AcpSessionManager::default();
    service::load_captain_loop_guard_settings(&db, &fresh).await;
    assert!(!fresh.captain_manager.thin_router_guardrail_enabled());
    assert_eq!(fresh.captain_manager.thin_router_soft_tool_limit(), 9);
    assert_eq!(fresh.captain_manager.thin_router_hard_tool_limit(), 33);
    assert!(fresh.captain_manager.thin_router_delegation_reminder_only());

    let restored = UiSettings::default();
    let saved_default = service::update_ui_settings_with_captain(&db, &acp, restored.clone(), None)
        .await
        .expect("save default guardrail settings");
    assert_eq!(saved_default, restored);
    assert!(acp.captain_manager.thin_router_guardrail_enabled());
    assert_eq!(acp.captain_manager.thin_router_soft_tool_limit(), 6);
    assert_eq!(acp.captain_manager.thin_router_hard_tool_limit(), 20);
    assert!(!acp.captain_manager.thin_router_delegation_reminder_only());
}

#[tokio::test]
async fn thin_router_disabled_mode_produces_no_nudges_and_no_interrupt() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    let disabled = UiSettings {
        captain_thin_router_guardrail_enabled: false,
        captain_thin_router_soft_tool_limit: 2,
        captain_thin_router_hard_tool_limit: 3,
        ..Default::default()
    };
    service::update_ui_settings_with_captain(&db, &acp, disabled.clone(), None)
        .await
        .expect("save disabled guardrail settings");
    let (captain_id, transport, port, token) =
        setup_captain_with_transport(&db, &acp, "Disabled Guard Captain").await;

    // Disabled guardrail never appends soft nudges.
    for _ in 0..6 {
        let resp = call_mcp_tool(port, &token, &captain_id, "app_list_projects", json!({})).await;
        let parsed = parse_first_block(&resp);
        assert_eq!(parsed["ok"], json!(true));
        assert!(
            guardrail_block(&resp).is_none(),
            "disabled guardrail must not append soft nudge blocks"
        );
    }
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain_id),
        6
    );

    // Disabled guardrail never hard-interrupts a Captain turn.
    transport.push_script(TurnScript {
        native_tool_calls: 6,
        wait_for_cancel: false,
        ..Default::default()
    });
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "[Captain Event Batch] Work".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("wakeup turn succeeds");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(transport.prompt_count(), 1);
    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 0);
    let pending = service::get_pending_messages(&acp, captain_id.clone());
    assert!(pending.items.is_empty() && pending.priority_id.is_none());
    let all_messages =
        service::list_messages_for_session_with_options(&db, captain_id.clone(), true)
            .await
            .expect("list messages");
    assert!(all_messages
        .iter()
        .all(|m| !m.content.contains(CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX)));

    // Per-turn live reload: a fresh manager still holds default enabled settings in
    // memory, but persisted disabled settings are read at the start of the turn.
    let fresh_acp = Arc::new(AcpSessionManager::default());
    fresh_acp.captain_manager.set_thin_router_soft_tool_limit(2);
    fresh_acp.captain_manager.set_thin_router_hard_tool_limit(3);
    assert!(fresh_acp.captain_manager.thin_router_guardrail_enabled());
    let (fresh_id, fresh_transport, _port, _token) =
        setup_captain_with_transport(&db, &fresh_acp, "Fresh Reload Captain").await;
    fresh_transport.push_script(TurnScript {
        native_tool_calls: 6,
        wait_for_cancel: false,
        ..Default::default()
    });
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &fresh_acp,
        fresh_id.clone(),
        "[Captain Event Batch] Fresh work".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("fresh wakeup turn succeeds");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(fresh_transport.prompt_count(), 1);
    assert_eq!(fresh_transport.cancel_count.load(Ordering::SeqCst), 0);
    assert!(!fresh_acp.captain_manager.thin_router_guardrail_enabled());
}

#[tokio::test]
async fn thin_router_reminder_only_mode_nudges_without_interrupting() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    let settings = UiSettings {
        captain_thin_router_guardrail_enabled: true,
        captain_thin_router_soft_tool_limit: 2,
        captain_thin_router_hard_tool_limit: 3,
        captain_thin_router_delegation_reminder_only: true,
        ..Default::default()
    };
    service::update_ui_settings_with_captain(&db, &acp, settings, None)
        .await
        .expect("save reminder-only guardrail settings");
    let (captain_id, transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "Reminder Only Captain").await;

    transport.push_script(TurnScript {
        native_tool_calls: 5,
        mcp_calls: vec!["app_list_projects"],
        wait_for_cancel: false,
        ..Default::default()
    });
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "[Captain Event Batch] Reminder only".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("wakeup turn succeeds");
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 0);
    assert_eq!(transport.prompt_count(), 1);
    assert_eq!(
        acp.captain_manager
            .captain_thin_router_tool_call_count(&captain_id),
        6
    );
    let responses = transport.mcp_responses();
    assert_eq!(responses.len(), 1);
    let nudge = guardrail_block(&responses[0])
        .expect("reminder-only mode still appends soft delegation reminders");
    assert!(nudge.contains("6 tool calls this turn without messaging the user or delegating"));
    assert!(!acp
        .captain_manager
        .captain_thin_router_hard_interrupt_fired(&captain_id));
    assert!(service::get_pending_messages(&acp, captain_id.clone()).items.is_empty());
}

#[tokio::test]
async fn thin_router_settings_saved_directly_apply_on_next_turn() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control");
    let acp = Arc::new(AcpSessionManager::default());
    // Simulate a settings sync path that persists UiSettings without applying to the
    // live manager instance, then verify the next Captain turn reads them from the DB.
    let synced = UiSettings {
        captain_thin_router_guardrail_enabled: true,
        captain_thin_router_soft_tool_limit: 2,
        captain_thin_router_hard_tool_limit: 4,
        captain_thin_router_delegation_reminder_only: false,
        ..Default::default()
    };
    save_ui_settings(&db, synced, None)
        .await
        .expect("save synced settings");
    assert_eq!(acp.captain_manager.thin_router_hard_tool_limit(), 20);
    let (captain_id, transport, _port, _token) =
        setup_captain_with_transport(&db, &acp, "Synced Settings Captain").await;

    transport.push_script(TurnScript {
        native_tool_calls: 4,
        wait_for_cancel: true,
        ..Default::default()
    });
    transport.push_script(TurnScript::default());
    service::send_captain_turn(
        Some(RecordingSink::new() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain_id.clone(),
        "[Captain Event Batch] Synced settings".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("wakeup turn unwinds cleanly");

    wait_until("synced hard limit guard reminder settled", || {
        transport.prompt_count() >= 2
            && !acp.pending_messages.is_dispatching(&captain_id)
            && !acp.captain_manager.is_in_turn(&captain_id)
    })
    .await;
    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert!(transport.prompts()[1].contains("after 4 tool calls without a user update"));
}
