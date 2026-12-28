use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::captain::ASK_USER_TOOL_NAME;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    SESSION_KIND_CAPTAIN, SESSION_KIND_PLANNING,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{
    self, resolve_app_control_mcp_descriptor, AcpSessionManager, CachedAcpSession,
};

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: Arc::clone(&events),
            }),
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
    let (_, body_part) = resp_str.split_once("\r\n\r\n").expect("http response");
    serde_json::from_str(body_part).expect("jsonrpc response")
}

struct MockPlanningTransport {
    prompts_received: StdMutex<Vec<String>>,
    mcp_port: u16,
    mcp_token: String,
    session_id: String,
    call_ask_user: bool,
    ask_user_calls: AtomicUsize,
}

impl MockPlanningTransport {
    fn new(
        mcp_port: u16,
        mcp_token: String,
        session_id: String,
        call_ask_user: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            mcp_port,
            mcp_token,
            session_id,
            call_ask_user,
            ask_user_calls: AtomicUsize::new(0),
        })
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
}

#[async_trait]
impl Transport for MockPlanningTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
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
        self.prompts_received
            .lock()
            .unwrap()
            .push(prompt_text);

        if self.call_ask_user && self.ask_user_calls.fetch_add(1, Ordering::SeqCst) == 0 {
            // Simulate an OMP-like ACP turn: normal read tool + MCP ask_user call.
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-plan-1",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-read-1",
                            "title": "Read src/limiter.ts",
                            "name": "read_file",
                            "status": "completed",
                            "kind": "read"
                        }
                    }
                })
                .to_string(),
            );
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-plan-1",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-mcp-ask",
                            "title": "ask_user",
                            "name": "mcp__helix-app__ask_user",
                            "status": "completed",
                            "kind": "other"
                        }
                    }
                })
                .to_string(),
            );
            let _ = post_mcp(
                self.mcp_port,
                &self.mcp_token,
                Some(&self.session_id),
                json!({
                    "jsonrpc": "2.0",
                    "id": 100,
                    "method": "tools/call",
                    "params": {
                        "name": ASK_USER_TOOL_NAME,
                        "arguments": {
                            "header": "Rate Limiting",
                            "question": "Which algorithm should we use?",
                            "options": [
                                { "label": "Token bucket", "description": "Smooth bursts" },
                                { "label": "Sliding window", "description": "Strict per-window cap" }
                            ],
                            "multiSelect": false
                        }
                    }
                }),
            )
            .await;
        }

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-plan-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Planning reply." }
                    }
                }
            })
            .to_string(),
        );

        Ok(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "end_turn" }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
    context_sent: bool,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-plan-1".to_string(),
        agent_id: agent_id.to_string(),
        working_dir: working_dir.to_string(),
        config_options: Vec::new(),
        context_sent,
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

#[tokio::test]
async fn planning_session_exposes_and_calls_structured_question_tool_without_captain_side_effects() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Grill Me: Auth Flow".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create planning session");

    let standard = service::create_session(&db, None, "Standard Chat".to_string(), None)
        .await
        .expect("create standard session");

    // Descriptor auto-attaches to planning sessions even with App Control disabled,
    // and stays off for standard sessions.
    let plan_desc = resolve_app_control_mcp_descriptor(
        &db,
        &acp_manager,
        &plan.id,
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(
        plan_desc.is_some(),
        "planning session should auto-attach helix-app MCP"
    );
    let std_desc = resolve_app_control_mcp_descriptor(
        &db,
        &acp_manager,
        &standard.id,
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(
        std_desc.is_none(),
        "standard session should not attach helix-app MCP when disabled"
    );

    let mcp_srv = acp_manager
        .app_control_mcp
        .lock()
        .await
        .clone()
        .unwrap();
    let port = mcp_srv.port;
    let token = mcp_srv.bearer_token().to_string();

    let list_tools = |sid: &str| {
        let token = token.clone();
        let sid = sid.to_string();
        async move {
            let resp = post_mcp(
                port,
                &token,
                Some(&sid),
                json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
            )
            .await;
            resp["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|t| t["name"].as_str().map(String::from))
                .collect::<Vec<String>>()
        }
    };

    // Planning tools/list exposes only the structured question tool.
    let plan_tools = list_tools(&plan.id).await;
    assert_eq!(plan_tools, vec![ASK_USER_TOOL_NAME.to_string()]);
    assert!(!plan_tools.contains(&"captain_ask_user".to_string()));
    assert!(!plan_tools.contains(&"captain_post_message".to_string()));
    assert!(!plan_tools.contains(&"app_create_session".to_string()));

    // Captain tools/list still exposes Captain tools (and not the planning tool).
    let cap_tools = list_tools(&captain.id).await;
    assert!(cap_tools.contains(&"captain_ask_user".to_string()));
    assert!(cap_tools.contains(&"captain_post_message".to_string()));
    assert!(!cap_tools.contains(&ASK_USER_TOOL_NAME.to_string()));

    // Standard sessions never see planning or Captain tools.
    let std_tools = list_tools(&standard.id).await;
    assert!(!std_tools.contains(&ASK_USER_TOOL_NAME.to_string()));
    assert!(!std_tools.contains(&"captain_ask_user".to_string()));
    assert!(!std_tools.contains(&"captain_post_message".to_string()));

    // Planning session can call the structured question tool.
    let ask_resp = post_mcp(
        port,
        &token,
        Some(&plan.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": ASK_USER_TOOL_NAME,
                "arguments": {
                    "header": "Auth Strategy",
                    "question": "Which auth approach should we use?",
                    "options": [
                        { "label": "Session cookies", "description": "Server-rendered" },
                        { "label": "JWT bearer", "description": "Stateless API" }
                    ],
                    "multiSelect": false
                }
            }
        }),
    )
    .await;
    assert_ne!(ask_resp["result"]["isError"], json!(true));
    let payload_text = ask_resp["result"]["content"][0]["text"].as_str().unwrap();
    let payload: Value = serde_json::from_str(payload_text).unwrap();
    assert_eq!(payload["ok"], json!(true));
    assert_eq!(payload["data"]["status"], json!("awaiting_user_reply"));
    let msg_id = payload["data"]["messageId"].as_str().unwrap().to_string();

    let messages = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let qmsg = messages
        .iter()
        .find(|m| m.id == msg_id)
        .expect("synthetic ask_question message persisted");
    assert_eq!(qmsg.role, "tool");
    assert_eq!(qmsg.visibility, "visible");
    let content: Value = serde_json::from_str(&qmsg.content).unwrap();
    assert_eq!(content["name"], json!("ask_question"));
    assert_eq!(content["title"], json!("ask_question"));
    assert_eq!(content["status"], json!("in_progress"));
    assert_eq!(content["kind"], json!("other"));
    let question = &content["rawInput"]["questions"][0];
    assert_eq!(question["header"], json!("Auth Strategy"));
    assert_eq!(question["question"], json!("Which auth approach should we use?"));
    assert_eq!(question["multiSelect"], json!(false));
    let options = question["options"].as_array().unwrap();
    assert_eq!(options.len(), 2);
    assert_eq!(options[0]["label"], json!("Session cookies"));
    assert_eq!(options[0]["description"], json!("Server-rendered"));
    let meta: Value =
        serde_json::from_str(qmsg.metadata_json.as_deref().expect("metadata")).unwrap();
    assert_eq!(meta["captainMessageKind"], json!("question"));

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&plan.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_count, 1);

    // No Captain-only side effects: no captain manager comms state, no Captain
    // or inbox events.
    assert!(!acp_manager.captain_manager.comms_tool_called(&plan.id));
    let recorded = events.lock().unwrap().clone();
    assert!(!recorded.iter().any(|(name, _)| name == "captain-message"));
    assert!(!recorded.iter().any(|(name, _)| name == "captain-status"));
    assert!(!recorded.iter().any(|(name, _)| name == "inbox:updated"));

    // Captain tools remain gated in planning sessions.
    let denied_post = post_mcp(
        port,
        &token,
        Some(&plan.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "captain_post_message",
                "arguments": { "content": "Unauthorized" }
            }
        }),
    )
    .await;
    assert_eq!(denied_post["result"]["isError"], json!(true));
    let denied_text = denied_post["result"]["content"][0]["text"].as_str().unwrap();
    assert!(denied_text.contains("PERMISSION_DENIED"));

    let denied_captain_ask = post_mcp(
        port,
        &token,
        Some(&plan.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "captain_ask_user",
                "arguments": { "question": "Unauthorized" }
            }
        }),
    )
    .await;
    assert_eq!(denied_captain_ask["result"]["isError"], json!(true));

    // Planning question tool stays unavailable to standard and Captain sessions.
    let denied_std = post_mcp(
        port,
        &token,
        Some(&standard.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": ASK_USER_TOOL_NAME,
                "arguments": { "question": "Unauthorized" }
            }
        }),
    )
    .await;
    assert_eq!(denied_std["result"]["isError"], json!(true));
    let denied_cap = post_mcp(
        port,
        &token,
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": ASK_USER_TOOL_NAME,
                "arguments": { "question": "Unauthorized" }
            }
        }),
    )
    .await;
    assert_eq!(denied_cap["result"]["isError"], json!(true));

    // A visible user reply clears the pending question and marks the synthetic
    // message completed (persistence/reload answer plumbing).
    service::create_message(
        &db,
        plan.id.clone(),
        "user".to_string(),
        "Auth Strategy: Passkeys with WebAuthn".to_string(),
        None,
    )
    .await
    .unwrap();
    let pending_after: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&plan.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_after, 0);

    let messages_after = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let qmsg_after = messages_after
        .iter()
        .find(|m| m.id == msg_id)
        .expect("question message remains after reload");
    let content_after: Value = serde_json::from_str(&qmsg_after.content).unwrap();
    assert_eq!(content_after["status"], json!("completed"));
    assert_eq!(
        content_after["rawInput"]["questions"][0]["question"],
        json!("Which auth approach should we use?")
    );
}

#[tokio::test]
async fn planning_hidden_context_is_injected_on_first_prompt_only_and_user_message_stays_topic_only() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let project = service::create_project(
        &db,
        "Plan Target".to_string(),
        String::new(),
        "Use strict TypeScript.".to_string(),
        "/tmp/plan-target".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent = service::create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("create agent");

    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Grill Me: Refactor Auth".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    // Mirror the frontend: the visible user message is persisted before send_prompt.
    let topic = "Refactor auth middleware";
    service::create_message(
        &db,
        plan.id.clone(),
        "user".to_string(),
        topic.to_string(),
        None,
    )
    .await
    .unwrap();

    let transport = MockPlanningTransport::new(0, String::new(), plan.id.clone(), false);
    acp_manager.sessions.lock().await.insert(
        plan.id.clone(),
        make_cached_session(
            transport.clone(),
            &agent.id,
            &project.working_dir,
            false,
        ),
    );

    service::send_prompt(None, &db, &acp_manager, plan.id.clone(), topic.to_string(), None)
        .await
        .expect("first planning prompt");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    let first_prompt = &prompts[0];
    assert!(first_prompt.contains("<planning_mode>"));
    assert!(first_prompt.contains("read-only"));
    assert!(first_prompt.contains("One decision at a time"));
    assert!(first_prompt.contains(ASK_USER_TOOL_NAME));
    assert!(first_prompt.contains("2-5 concrete options"));
    assert!(first_prompt.contains("markdown tables"));
    assert!(first_prompt.contains("multiSelect"));
    assert!(first_prompt.contains("summarize the final implementation plan"));
    assert!(first_prompt.contains("Use strict TypeScript."));
    assert!(first_prompt.ends_with(topic));
    assert!(
        first_prompt.find("<planning_mode>").unwrap() < first_prompt.find(topic).unwrap(),
        "hidden planning context should be prepended before the user's topic"
    );

    // Hidden context must never be persisted as a visible message.
    let messages = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let user_messages: Vec<_> = messages.iter().filter(|m| m.role == "user").collect();
    assert_eq!(user_messages.len(), 1);
    assert_eq!(user_messages[0].content, topic);
    assert!(messages.iter().all(|m| {
        !m.content.contains("<planning_mode>")
            && !m.content.contains("2-5 concrete options")
            && !m.content.contains("Read-only & exploratory")
    }));

    // Second turn: context is already sent, so no hidden planning context is re-injected.
    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        "Auth Strategy: Passkeys".to_string(),
        None,
    )
    .await
    .expect("second planning prompt");
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1], "Auth Strategy: Passkeys");
}

#[tokio::test]
async fn omp_like_acp_can_call_planning_ask_user_via_mcp_and_pending_survives_later_tool_messages() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "Limiter".to_string(),
        String::new(),
        String::new(),
        "/tmp/limiter".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent = service::create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("create agent");
    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Spec: Rate Limiting".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    // OMP-like ACP without advertised MCP HTTP support still gets the helix-app
    // MCP server through the stdio proxy descriptor.
    let plan_desc = resolve_app_control_mcp_descriptor(
        &db,
        &acp_manager,
        &plan.id,
        Some(&sink_dyn),
        false,
    )
    .await
    .expect("planning helix-app descriptor");
    assert_eq!(plan_desc["type"], json!("stdio"));
    let args = plan_desc["args"].as_array().unwrap();
    assert!(args.iter().any(|a| a == "--mcp-stdio-proxy"));
    assert!(args.iter().any(|a| a
        .as_str()
        .is_some_and(|s| s.contains("session_id=") && s.contains(&plan.id))));

    let mcp_srv = acp_manager
        .app_control_mcp
        .lock()
        .await
        .clone()
        .unwrap();
    let port = mcp_srv.port;
    let token = mcp_srv.bearer_token().to_string();

    let transport = MockPlanningTransport::new(port, token, plan.id.clone(), true);
    acp_manager.sessions.lock().await.insert(
        plan.id.clone(),
        make_cached_session(
            transport.clone(),
            &agent.id,
            &project.working_dir,
            true,
        ),
    );

    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        "Plan rate limiting".to_string(),
        None,
    )
    .await
    .expect("planning prompt with OMP-like ACP");

    // The ACP called ask_user through helix-app MCP during the turn.
    assert_eq!(transport.ask_user_calls.load(Ordering::SeqCst), 1);

    // Only the synthetic ask_question tool message + the read tool call are
    // persisted; the raw MCP ask_user call is suppressed to avoid a duplicate.
    let messages = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let tool_messages: Vec<_> = messages.iter().filter(|m| m.role == "tool").collect();
    assert_eq!(tool_messages.len(), 2);
    assert!(tool_messages.iter().any(|m| {
        let v: Value = serde_json::from_str(&m.content).unwrap_or(Value::Null);
        v.get("name").and_then(Value::as_str) == Some("ask_question")
            && v.get("status").and_then(Value::as_str) == Some("in_progress")
    }));
    assert!(tool_messages.iter().any(|m| {
        let v: Value = serde_json::from_str(&m.content).unwrap_or(Value::Null);
        v.get("name").and_then(Value::as_str) == Some("read_file")
    }));
    assert!(
        !tool_messages.iter().any(|m| {
            let v: Value = serde_json::from_str(&m.content).unwrap_or(Value::Null);
            v.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.ends_with("ask_user"))
        }),
        "raw MCP ask_user tool call must not be persisted as a duplicate tool message"
    );

    // The later visible read_file tool message (persisted at turn end after the
    // mid-turn synthetic question) must not clear the pending question.
    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&plan.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(
        pending_count, 1,
        "planning pending question must survive later visible tool messages in the same turn"
    );

    // Answering clears the pending question and the next prompt carries the answer.
    service::create_message(
        &db,
        plan.id.clone(),
        "user".to_string(),
        "Rate Limiting: Token bucket".to_string(),
        None,
    )
    .await
    .unwrap();
    let pending_after: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&plan.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_after, 0);

    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        "Rate Limiting: Token bucket".to_string(),
        None,
    )
    .await
    .expect("answer prompt");
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1], "Rate Limiting: Token bucket");
}
