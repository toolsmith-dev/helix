use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::AvailableCommand;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::activity::{get_inbox_summary, get_project_activity_summary, ActionNeededKind};
use helix_core::captain::{
    build_planning_system_prompt, is_planning_ask_user_tool_call,
    should_auto_approve_planning_ask_user_tool_call, ASK_USER_TOOL_NAME,
};
use helix_core::db::{
    get_session_pending_context, init_memory_db, set_session_pending_context,
};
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

#[derive(Clone)]
struct PermissionProbe {
    label: &'static str,
    name: Option<&'static str>,
    title: &'static str,
    kind: Option<&'static str>,
}

#[derive(Clone, Debug)]
struct PermissionProbeOutcome {
    label: &'static str,
    response: Option<Value>,
    timed_out: bool,
}

struct MockPlanningTransport {
    prompts_received: StdMutex<Vec<String>>,
    mcp_port: u16,
    mcp_token: String,
    session_id: String,
    call_ask_user: bool,
    ask_user_calls: AtomicUsize,
    permission_probes: Vec<PermissionProbe>,
    permission_outcomes: StdMutex<Vec<PermissionProbeOutcome>>,
}

impl MockPlanningTransport {
    fn new(
        mcp_port: u16,
        mcp_token: String,
        session_id: String,
        call_ask_user: bool,
    ) -> Arc<Self> {
        Self::new_with_probes(mcp_port, mcp_token, session_id, call_ask_user, Vec::new())
    }

    fn new_with_probes(
        mcp_port: u16,
        mcp_token: String,
        session_id: String,
        call_ask_user: bool,
        permission_probes: Vec<PermissionProbe>,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            mcp_port,
            mcp_token,
            session_id,
            call_ask_user,
            ask_user_calls: AtomicUsize::new(0),
            permission_probes,
            permission_outcomes: StdMutex::new(Vec::new()),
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
        on_server_request: Option<ServerRequestHandler>,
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

        if !self.permission_probes.is_empty() {
            if let Some(handler) = on_server_request {
                for probe in &self.permission_probes {
                    let mut tool_call = json!({
                        "toolCallId": format!("tc-perm-{}", probe.label),
                        "title": probe.title,
                    });
                    if let Some(name) = probe.name {
                        tool_call["name"] = json!(name);
                    }
                    if let Some(kind) = probe.kind {
                        tool_call["kind"] = json!(kind);
                    }
                    let params = json!({
                        "sessionId": "acp-plan-1",
                        "toolCall": tool_call,
                        "options": [
                            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                        ]
                    });
                    let outcome = tokio::time::timeout(
                        Duration::from_millis(200),
                        handler("session/request_permission".to_string(), params),
                    )
                    .await;
                    let record = match outcome {
                        Ok(Ok(response)) => PermissionProbeOutcome {
                            label: probe.label,
                            response: Some(response),
                            timed_out: false,
                        },
                        Ok(Err((_, message))) => PermissionProbeOutcome {
                            label: probe.label,
                            response: Some(json!({ "error": message })),
                            timed_out: false,
                        },
                        Err(_) => PermissionProbeOutcome {
                            label: probe.label,
                            response: None,
                            timed_out: true,
                        },
                    };
                    self.permission_outcomes.lock().unwrap().push(record);
                }
            }
        }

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
            // A legitimate non-ask tool whose title mentions `ask_user` must
            // still be persisted and emitted.
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-plan-1",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-grep-1",
                            "title": "Grep for ask_user",
                            "name": "grep",
                            "status": "completed",
                            "kind": "search"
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
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "tc-grep-1",
                            "status": "completed"
                        }
                    }
                })
                .to_string(),
            );
            // Raw ACP tool_call + a name/title-less tool_call_update for the
            // MCP ask_user call: both events must be suppressed for this id.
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
                            "status": "in_progress",
                            "kind": "other"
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
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "tc-mcp-ask",
                            "status": "completed"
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
    assert!(first_prompt.contains("### Mode: Grill Me"));
    assert!(first_prompt.contains("relentless"));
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

    // Starter modes keep distinct hidden guidance based on the generated title prefix.
    let mut spec_session = plan.clone();
    spec_session.title = "Spec: Caching Layer".to_string();
    let spec_prompt = build_planning_system_prompt(&spec_session, None);
    assert!(spec_prompt.contains("### Mode: Draft Spec"));
    assert!(spec_prompt.contains("implementation-ready specification"));
    assert!(spec_prompt.contains("MUST use the structured question tool"));

    let mut brainstorm_session = plan.clone();
    brainstorm_session.title = "Brainstorm: Event Bus".to_string();
    let brainstorm_prompt = build_planning_system_prompt(&brainstorm_session, None);
    assert!(brainstorm_prompt.contains("### Mode: Freeform Brainstorm"));
    assert!(brainstorm_prompt.contains("Explore options and trade-offs"));
}

#[tokio::test]
async fn omp_like_acp_can_call_planning_ask_user_via_mcp_and_pending_survives_later_tool_messages() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let (sink, events) = RecordingSink::new();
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
        Some(sink_dyn.clone()),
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

    // The synthetic ask_question message, the read tool call, and the grep
    // call whose title mentions `ask_user` are persisted; both raw MCP
    // ask_user events (tool_call + tool_call_update) are suppressed.
    let messages = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let tool_messages: Vec<_> = messages.iter().filter(|m| m.role == "tool").collect();
    assert_eq!(tool_messages.len(), 3);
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
        tool_messages.iter().any(|m| {
            let v: Value = serde_json::from_str(&m.content).unwrap_or(Value::Null);
            v.get("toolCallId").and_then(Value::as_str) == Some("tc-grep-1")
                && v.get("name").and_then(Value::as_str) == Some("grep")
                && v.get("title").and_then(Value::as_str) == Some("Grep for ask_user")
                && v.get("status").and_then(Value::as_str) == Some("completed")
        }),
        "legitimate grep tool call mentioning ask_user in its title must be persisted"
    );
    assert!(
        !tool_messages.iter().any(|m| {
            let v: Value = serde_json::from_str(&m.content).unwrap_or(Value::Null);
            v.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.ends_with("ask_user"))
        }),
        "raw MCP ask_user tool call must not be persisted as a duplicate tool message"
    );
    let recorded = events.lock().unwrap().clone();
    let prompt_tool_updates: Vec<&Value> = recorded
        .iter()
        .filter(|(name, _)| name == "prompt-update")
        .map(|(_, payload)| payload)
        .filter(|update| update.get("type").and_then(Value::as_str) == Some("toolCall"))
        .collect();
    assert!(
        prompt_tool_updates.iter().any(|update| {
            update.get("toolCallId").and_then(Value::as_str) == Some("tc-grep-1")
        }),
        "grep tool call must emit a prompt-update toolCall event"
    );
    assert!(
        !prompt_tool_updates.iter().any(|update| {
            update.get("toolCallId").and_then(Value::as_str) == Some("tc-mcp-ask")
        }),
        "raw ACP ask_user tool_call/tool_call_update must not emit prompt-update events"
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

#[test]
fn planning_ask_user_identity_is_strict() {
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("ask_user"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("mcp__helix-app__ask_user"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("mcp__helix_app__ask_user"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("mcp__helix-mcp__ask_user"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("helix-app/ask_user"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(
        None,
        Some("mcp(helix-app/ask_user)"),
        "ask_user"
    ));
    assert!(is_planning_ask_user_tool_call(None, None, "ask_user"));
    assert!(is_planning_ask_user_tool_call(None, None, "Run ask_user"));

    // A known non-matching name never falls back to title matching.
    assert!(!is_planning_ask_user_tool_call(
        None,
        Some("grep"),
        "Grep for ask_user"
    ));
    assert!(!is_planning_ask_user_tool_call(
        None,
        Some("mcp__other__ask_user"),
        "ask_user"
    ));
    assert!(!is_planning_ask_user_tool_call(
        None,
        Some("mcp__helix_secrets__ask_user"),
        "ask_user"
    ));
    assert!(!is_planning_ask_user_tool_call(
        None,
        None,
        "Grep for ask_user"
    ));
    assert!(!is_planning_ask_user_tool_call(
        None,
        Some("mcp__helix-app__captain_ask_user"),
        "mcp__helix-app__captain_ask_user"
    ));

    // Permission auto-approval rejects mutating kinds and requires helix-app/helix-mcp identity.
    assert!(should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("other"),
        Some("mcp__helix-app__ask_user"),
        "ask_user"
    ));
    assert!(should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("other"),
        Some("ask_user"),
        "ask_user"
    ));
    assert!(!should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("other"),
        Some("mcp__other__ask_user"),
        "ask_user"
    ));
    assert!(!should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("execute"),
        Some("mcp__helix-app__ask_user"),
        "ask_user"
    ));
    assert!(!should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("edit"),
        Some("mcp__helix-app__ask_user"),
        "ask_user"
    ));
    assert!(!should_auto_approve_planning_ask_user_tool_call(
        None,
        Some("other"),
        Some("grep"),
        "Grep for ask_user"
    ));
}

async fn run_planning_permission_probes(
    project_policy: &str,
    probes: Vec<PermissionProbe>,
) -> (Vec<PermissionProbeOutcome>, usize) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let project = service::create_project(
        &db,
        "Policy Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/policy-project".to_string(),
        None,
        None,
        Some(project_policy.to_string()),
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
        "Grill Me: Permissions".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    let transport = MockPlanningTransport::new_with_probes(
        0,
        String::new(),
        plan.id.clone(),
        false,
        probes,
    );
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
        "Plan auth".to_string(),
        None,
    )
    .await
    .expect("send planning prompt");

    let outcomes = transport.permission_outcomes.lock().unwrap().clone();
    // Timed-out probes leave manual permission entries waiting; clear them.
    let pending_count = {
        let mut pending = acp_manager.pending_permissions.lock().await;
        let count = pending.len();
        pending.clear();
        count
    };
    (outcomes, pending_count)
}

#[tokio::test]
async fn planning_permission_auto_approval_is_scoped_and_respects_deny_all() {
    let probes = vec![
        PermissionProbe {
            label: "helix-app",
            name: Some("mcp__helix-app__ask_user"),
            title: "ask_user",
            kind: Some("other"),
        },
        PermissionProbe {
            label: "other-mcp",
            name: Some("mcp__other__ask_user"),
            title: "ask_user",
            kind: Some("other"),
        },
        PermissionProbe {
            label: "execute-kind",
            name: Some("mcp__helix-app__ask_user"),
            title: "ask_user",
            kind: Some("execute"),
        },
        PermissionProbe {
            label: "title-false-positive",
            name: Some("grep"),
            title: "Grep for ask_user",
            kind: Some("search"),
        },
    ];
    let (outcomes, _pending_count) =
        run_planning_permission_probes("ask", probes).await;

    let outcome_for = |label: &str| {
        outcomes
            .iter()
            .find(|o| o.label == label)
            .unwrap_or_else(|| panic!("missing outcome for {}", label))
    };

    let allowed = outcome_for("helix-app");
    assert!(!allowed.timed_out);
    assert_eq!(
        allowed.response.as_ref().unwrap()["outcome"]["outcome"],
        json!("selected")
    );
    assert_eq!(
        allowed.response.as_ref().unwrap()["outcome"]["optionId"],
        json!("allow_once")
    );

    for denied_or_manual in ["other-mcp", "execute-kind", "title-false-positive"] {
        let outcome = outcome_for(denied_or_manual);
        assert!(
            outcome.timed_out,
            "{} must not be auto-approved; got {:?}",
            denied_or_manual,
            outcome.response
        );
    }

    // Project deny_all keeps precedence over planning ask_user auto-approval.
    let (deny_outcomes, pending_after_deny) = run_planning_permission_probes(
        "deny_all",
        vec![PermissionProbe {
            label: "helix-app-deny-all",
            name: Some("mcp__helix-app__ask_user"),
            title: "ask_user",
            kind: Some("other"),
        }],
    )
    .await;
    assert_eq!(pending_after_deny, 0);
    let denied = &deny_outcomes[0];
    assert!(!denied.timed_out);
    assert_eq!(
        denied.response.as_ref().unwrap()["outcome"]["outcome"],
        json!("selected")
    );
    assert_eq!(
        denied.response.as_ref().unwrap()["outcome"]["optionId"],
        json!("reject_once")
    );
}

#[tokio::test]
async fn planning_hidden_context_is_injected_for_leading_slash_topic() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let project = service::create_project(
        &db,
        "Plan Target".to_string(),
        String::new(),
        "Use strict TypeScript.".to_string(),
        "/tmp/slash-plan".to_string(),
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
        "Grill Me: API Refactor".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    let topic = "/api refactor";
    service::create_message(
        &db,
        plan.id.clone(),
        "user".to_string(),
        topic.to_string(),
        None,
    )
    .await
    .unwrap();
    let handoff = "Handoff brief: keep the public API stable.";
    set_session_pending_context(
        &db,
        &plan.id,
        Some("compacted"),
        Some(handoff),
    )
    .await
    .expect("set pending context transfer");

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

    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        topic.to_string(),
        None,
    )
    .await
    .expect("slash planning prompt");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    let first_prompt = &prompts[0];
    assert!(first_prompt.contains("<planning_mode>"));
    assert!(first_prompt.contains("MUST use the structured question tool"));
    assert!(first_prompt.contains("Use strict TypeScript."));
    assert!(first_prompt.contains("[Session Handoff Summary]"));
    assert!(first_prompt.contains(handoff));
    assert!(first_prompt.ends_with(topic));
    assert!(
        first_prompt.find("<planning_mode>").unwrap() < first_prompt.find(topic).unwrap(),
        "hidden planning context should be prepended before the leading-slash topic"
    );

    let messages = service::list_messages_for_session(&db, plan.id.clone())
        .await
        .unwrap();
    let user_messages: Vec<_> = messages.iter().filter(|m| m.role == "user").collect();
    assert_eq!(user_messages.len(), 1);
    assert_eq!(user_messages[0].content, topic);
    assert!(messages.iter().all(|m| {
        !m.content.contains("<planning_mode>")
            && !m.content.contains("[Session Handoff Summary]")
    }));

    // Initial context (including pending transfer) was delivered and cleared.
    let (mode, payload) = get_session_pending_context(&db, &plan.id)
        .await
        .expect("pending context");
    assert_eq!(mode, None);
    assert_eq!(payload, None);

    // Context is marked sent for planning, so the second turn is topic-only.
    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        "Next decision".to_string(),
        None,
    )
    .await
    .expect("second planning prompt");
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1], "Next decision");
    assert!(!prompts[1].contains("<planning_mode>"));
}

#[tokio::test]
async fn planning_native_slash_command_is_dispatched_without_planning_context() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let project = service::create_project(
        &db,
        "Native Slash Target".to_string(),
        String::new(),
        "Use strict TypeScript.".to_string(),
        "/tmp/native-slash-plan".to_string(),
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
        "Grill Me: Native Command".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    let handoff = "Handoff brief: preserve native command dispatch.";
    set_session_pending_context(
        &db,
        &plan.id,
        Some("compacted"),
        Some(handoff),
    )
    .await
    .expect("set pending context transfer");

    // Agent advertises a native slash command (with leading slash, as some
    // ACP agents report it).
    acp_manager.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![AvailableCommand {
            name: "/compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );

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

    let compact_prompt = "/compact keep API details";
    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        compact_prompt.to_string(),
        None,
    )
    .await
    .expect("native compact prompt");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert_eq!(
        prompts[0], compact_prompt,
        "native slash command must dispatch unchanged without planning context"
    );
    assert!(!prompts[0].contains("<planning_mode>"));
    assert!(!prompts[0].contains("Use strict TypeScript."));

    // Context was not delivered, so it must not be marked sent or cleared.
    let (mode, payload) = get_session_pending_context(&db, &plan.id)
        .await
        .expect("pending context after native command");
    assert_eq!(mode.as_deref(), Some("compacted"));
    assert_eq!(payload.as_deref(), Some(handoff));

    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        "Outline the caching plan".to_string(),
        None,
    )
    .await
    .expect("planning prompt after native command");
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].contains("<planning_mode>"));
    assert!(prompts[1].contains("Use strict TypeScript."));
    assert!(prompts[1].contains("[Session Handoff Summary]"));
    assert!(prompts[1].contains(handoff));
    assert!(prompts[1].ends_with("Outline the caching plan"));

    let (mode, payload) = get_session_pending_context(&db, &plan.id)
        .await
        .expect("pending context after delivered planning prompt");
    assert_eq!(mode, None);
    assert_eq!(payload, None);
}

#[tokio::test]
async fn local_http_and_websocket_planning_sessions_get_planning_contract() {
    for transport_name in ["http", "websocket"] {
        let db = init_memory_db().await.expect("init memory db");
        let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
            SecretStore::ephemeral(),
        )));
        let agent = service::create_agent_connection(
            &db,
            format!("Local {}", transport_name),
            transport_name.to_string(),
            "{\"url\":\"ws://127.0.0.1:9\"}".to_string(),
            None,
        )
        .await
        .expect("create agent");
        let plan = service::create_session_with_worker_kind_and_parent(
            &db,
            None,
            "Grill Me: Remote Transport".to_string(),
            Some(agent.id.clone()),
            None,
            Some(SESSION_KIND_PLANNING.to_string()),
            None,
        )
        .await
        .expect("create planning session");

        // Record the attached helix-app MCP descriptor as ensure_acp_session would.
        acp_manager
            .session_helix_app_mcp
            .lock()
            .unwrap()
            .insert(plan.id.clone(), true);

        let transport = MockPlanningTransport::new(0, String::new(), plan.id.clone(), false);
        acp_manager.sessions.lock().await.insert(
            plan.id.clone(),
            make_cached_session(
                transport.clone(),
                &agent.id,
                "/tmp/local-transport-plan",
                false,
            ),
        );

        let topic = "Plan caching";
        service::send_prompt(
            None,
            &db,
            &acp_manager,
            plan.id.clone(),
            topic.to_string(),
            None,
        )
        .await
        .expect("local http/websocket planning prompt");

        let prompts = transport.prompts_received.lock().unwrap().clone();
        assert_eq!(prompts.len(), 1);
        assert!(
            prompts[0].contains("<planning_mode>"),
            "{} planning session with helix-app MCP attached must get the planning contract",
            transport_name
        );
        assert!(prompts[0].contains("MUST use the structured question tool"));
        assert!(prompts[0].ends_with(topic));
    }
}

#[tokio::test]
async fn cloud_planning_session_omits_planning_tool_contract_without_mcp() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let agent = service::create_agent_connection(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        "{\"orgId\":\"org-test\"}".to_string(),
        None,
    )
    .await
    .expect("create cloud agent");
    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Grill Me: Cloud Plan".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    let topic = "Design a webhook retry system";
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
        make_cached_session(transport.clone(), &agent.id, "/tmp/cloud-plan", false),
    );

    service::send_prompt(
        None,
        &db,
        &acp_manager,
        plan.id.clone(),
        topic.to_string(),
        None,
    )
    .await
    .expect("cloud planning prompt");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert!(
        !prompts[0].contains("<planning_mode>"),
        "cloud/non-MCP planning must not be told to call ask_user: {}",
        prompts[0]
    );
    assert!(!prompts[0].contains("MUST use the structured question tool"));
    assert!(prompts[0].ends_with(topic));
}

#[tokio::test]
async fn planning_questions_are_excluded_from_inbox_and_project_attention() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let project = service::create_project(
        &db,
        "Inbox Policy".to_string(),
        String::new(),
        String::new(),
        "/tmp/inbox-policy".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let plan = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Spec: Inbox Isolation".to_string(),
        None,
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        None,
    )
    .await
    .expect("create planning session");

    let mut args = serde_json::Map::new();
    args.insert("question".to_string(), json!("Which storage engine?"));
    args.insert(
        "options".to_string(),
        json!(["SQLite", "Postgres"]),
    );
    helix_core::captain::handle_planning_ask_user(&db, &plan.id, &args)
        .await
        .expect("create planning question");

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&plan.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_count, 1);

    let inbox = get_inbox_summary(&db, &acp_manager)
        .await
        .expect("inbox summary");
    assert!(
        !inbox.action_needed.iter().any(|item| {
            item.kind == ActionNeededKind::PendingQuestion
                && item.session_id.as_deref() == Some(plan.id.as_str())
        }),
        "planning questions must not appear in Unified Inbox"
    );
    assert_eq!(inbox.action_needed_count, 0);

    let activity = get_project_activity_summary(&db, &acp_manager, &project.id)
        .await
        .expect("project activity");
    assert_eq!(activity.pending_questions_count, 0);
    assert_eq!(activity.needs_attention_count, 0);
}
