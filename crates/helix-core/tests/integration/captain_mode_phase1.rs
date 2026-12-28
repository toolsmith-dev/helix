use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::captain::{CaptainState, CaptainTurnKind};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    MESSAGE_VISIBILITY_INTERNAL, MESSAGE_VISIBILITY_VISIBLE, SESSION_KIND_CAPTAIN,
    SESSION_KIND_STANDARD,
};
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

#[derive(Clone, Copy)]
enum MockCaptainBehavior {
    /// Emits thought + tool_call + raw text AND calls captain_post_message on first turn.
    CallsCommsOnFirstTurn,
    /// Emits plain text on first turn (no comms), then calls captain_post_message on nudge turn.
    CallsCommsOnNudge,
    /// Always emits plain text and never calls a comms tool.
    NeverCallsComms,
}

struct MockCaptainTransport {
    prompts_received: StdMutex<Vec<String>>,
    turn_counter: AtomicUsize,
    closed: AtomicBool,
    behavior: MockCaptainBehavior,
    mcp_port: u16,
    mcp_token: String,
    session_id: String,
}

impl MockCaptainTransport {
    fn new(
        behavior: MockCaptainBehavior,
        mcp_port: u16,
        mcp_token: String,
        session_id: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_counter: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            behavior,
            mcp_port,
            mcp_token,
            session_id,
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
            .and_then(|v| v.get("method").and_then(|m| m.as_str()).map(ToString::to_string))
            .unwrap_or_default()
    }
}

#[async_trait]
impl Transport for MockCaptainTransport {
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
        self.prompts_received.lock().unwrap().push(prompt_text);
        let turn_num = self.turn_counter.fetch_add(1, Ordering::SeqCst);

        // Emit thought delta
        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-cap-1",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": "Planning delegation internally..." }
                    }
                }
            })
            .to_string(),
        );

        // Emit tool call notification
        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-cap-1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": format!("tc-{}", turn_num),
                        "title": "app_create_session",
                        "name": "app_create_session",
                        "status": "completed",
                        "kind": "other"
                    }
                }
            })
            .to_string(),
        );

        let should_call_comms = match self.behavior {
            MockCaptainBehavior::CallsCommsOnFirstTurn => turn_num == 0,
            MockCaptainBehavior::CallsCommsOnNudge => turn_num == 1,
            MockCaptainBehavior::NeverCallsComms => false,
        };

        if should_call_comms {
            let _ = post_mcp(
                self.mcp_port,
                &self.mcp_token,
                Some(&self.session_id),
                json!({
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "tools/call",
                    "params": {
                        "name": "captain_post_message",
                        "arguments": {
                            "content": format!("Captain visible reply on turn {}", turn_num),
                            "kind": "update",
                            "title": "Plan Kicked Off"
                        }
                    }
                }),
            )
            .await;
        }

        let raw_text = format!("Raw internal text on turn {}", turn_num);
        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-cap-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": raw_text }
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
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-cap-1".to_string(),
        agent_id: agent_id.to_string(),
        working_dir: working_dir.to_string(),
        config_options: Vec::new(),
        context_sent: false,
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
async fn test_captain_schema_project_and_workspace_sessions_and_visibility() {
    let db = init_memory_db().await.expect("init memory db");

    let project = service::create_project(
        &db,
        "Helix Core".to_string(),
        "desc".to_string(),
        "instr".to_string(),
        "/tmp/helix-core".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // 1. Project-scoped Captain session
    let proj_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Helix Core".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .expect("create project captain");
    assert_eq!(proj_captain.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(proj_captain.project_id.as_deref(), Some(project.id.as_str()));

    // 2. Workspace-wide Captain session (project_id = None)
    let ws_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .expect("create workspace captain");
    assert_eq!(ws_captain.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(ws_captain.project_id, None);

    // 3. Standard session defaults to 'standard'
    let std_sess = service::create_session(&db, Some(project.id.clone()), "Standard".into(), None)
        .await
        .expect("create standard session");
    assert_eq!(std_sess.session_kind, SESSION_KIND_STANDARD);

    // 4. Invalid session_kind is rejected
    let invalid = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Bad".into(),
        None,
        None,
        Some("admiral".to_string()),
    )
    .await;
    assert!(invalid.is_err());

    // Verify list queries return both scopes
    let proj_sessions = service::list_sessions_for_project(&db, project.id.clone())
        .await
        .unwrap();
    assert!(proj_sessions.iter().any(|s| s.id == proj_captain.id));
    let standalone_sessions = service::list_standalone_sessions(&db).await.unwrap();
    assert!(standalone_sessions.iter().any(|s| s.id == ws_captain.id));

    // Verify visibility filtering
    let visible_msg = service::create_message(
        &db,
        proj_captain.id.clone(),
        "user".to_string(),
        "Please coordinate this".to_string(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(visible_msg.visibility, MESSAGE_VISIBILITY_VISIBLE);

    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at) VALUES (?, ?, 'assistant', 'raw hidden thought', '[]', 'internal', CURRENT_TIMESTAMP)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&proj_captain.id)
    .execute(&db)
    .await
    .unwrap();

    let visible_only = service::list_messages_for_session(&db, proj_captain.id.clone())
        .await
        .unwrap();
    assert_eq!(visible_only.len(), 1);
    assert_eq!(visible_only[0].content, "Please coordinate this");

    let all_msgs =
        service::list_messages_for_session_with_options(&db, proj_captain.id.clone(), true)
            .await
            .unwrap();
    assert_eq!(all_msgs.len(), 2);
    assert!(all_msgs
        .iter()
        .any(|m| m.visibility == MESSAGE_VISIBILITY_INTERNAL));
}

#[tokio::test]
async fn test_captain_mcp_tools_gating_and_pending_question_isolation() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let captain_sess = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let std_sess = service::create_session(&db, None, "Standard Chat".to_string(), None)
        .await
        .unwrap();

    // Auto-attachment: resolve_app_control_mcp_descriptor attaches for Captain even when app_control is disabled
    let cap_desc = resolve_app_control_mcp_descriptor(
        &db,
        &acp_manager,
        &captain_sess.id,
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(cap_desc.is_some(), "Captain session should auto-attach helix-app MCP");

    let std_desc = resolve_app_control_mcp_descriptor(
        &db,
        &acp_manager,
        &std_sess.id,
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(std_desc.is_none(), "Standard session should not attach helix-app MCP when disabled");

    let mcp_srv = acp_manager.app_control_mcp.lock().await.clone().unwrap();
    let port = mcp_srv.port;
    let token = mcp_srv.bearer_token().to_string();

    // tools/list for Captain exposes captain_post_message, captain_ask_user, and workspace tools
    let cap_list = post_mcp(
        port,
        &token,
        Some(&captain_sess.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let cap_tool_names: Vec<String> = cap_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str().map(String::from))
        .collect();
    assert!(cap_tool_names.contains(&"captain_post_message".to_string()));
    assert!(cap_tool_names.contains(&"captain_ask_user".to_string()));
    assert!(cap_tool_names.contains(&"app_create_session".to_string()));

    // tools/list for standard session hides Captain tools
    let std_list = post_mcp(
        port,
        &token,
        Some(&std_sess.id),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let std_tool_names: Vec<String> = std_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str().map(String::from))
        .collect();
    assert!(!std_tool_names.contains(&"captain_post_message".to_string()));
    assert!(!std_tool_names.contains(&"captain_ask_user".to_string()));

    // Calling captain_post_message from standard session is rejected with PERMISSION_DENIED
    let denied_resp = post_mcp(
        port,
        &token,
        Some(&std_sess.id),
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
    assert_eq!(denied_resp["result"]["isError"], json!(true));
    let err_text = denied_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(err_text.contains("PERMISSION_DENIED"));

    // Calling captain_post_message from Captain session succeeds and emits captain-message
    let post_resp = post_mcp(
        port,
        &token,
        Some(&captain_sess.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "captain_post_message",
                "arguments": {
                    "content": "Kickoff complete!",
                    "kind": "milestone",
                    "title": "Workstreams Started",
                    "relatedSessionIds": ["child-1"]
                }
            }
        }),
    )
    .await;
    assert_ne!(post_resp["result"]["isError"], json!(true));
    assert!(acp_manager.captain_manager.comms_tool_called(&captain_sess.id));

    // Calling captain_ask_user persists interactive question card & populates pending_session_questions
    let ask_resp = post_mcp(
        port,
        &token,
        Some(&captain_sess.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "captain_ask_user",
                "arguments": {
                    "header": "Database",
                    "question": "Which migration strategy should we use?",
                    "options": [
                        { "label": "Incremental", "description": "Zero downtime" },
                        { "label": "Rebuild", "description": "Clean slate" }
                    ],
                    "multiSelect": false
                }
            }
        }),
    )
    .await;
    assert_ne!(ask_resp["result"]["isError"], json!(true));

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&captain_sess.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_count, 1, "captain_ask_user should populate pending_session_questions");

    // Verify internal tool/user messages do NOT clear the visible pending question!
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at) VALUES (?, ?, 'tool', '{\"name\":\"app_list_sessions\",\"status\":\"completed\"}', '[]', 'internal', CURRENT_TIMESTAMP)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&captain_sess.id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at) VALUES (?, ?, 'user', '[Captain Event Batch]', '[]', 'internal', CURRENT_TIMESTAMP)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&captain_sess.id)
    .execute(&db)
    .await
    .unwrap();

    let pending_after_internal: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&captain_sess.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(
        pending_after_internal, 1,
        "Internal Captain messages must NOT clear visible pending questions"
    );

    // Verify events emitted include captain-message, captain-status (awaiting_user), inbox:updated
    let evs = events.lock().unwrap().clone();
    assert!(evs.iter().any(|(name, _)| name == "captain-message"));
    assert!(evs.iter().any(|(name, payload)| {
        name == "captain-status" && payload["state"] == json!("awaiting_user")
    }));
    assert!(evs.iter().any(|(name, payload)| {
        name == "inbox:updated" && payload["reason"] == json!("question_asked")
    }));

    // Visible user reply clears pending_session_questions
    let _ = service::create_message(
        &db,
        captain_sess.id.clone(),
        "user".to_string(),
        "Go with Incremental".to_string(),
        None,
    )
    .await
    .unwrap();
    let pending_after_reply: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&captain_sess.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(pending_after_reply, 0, "Visible user reply should clear pending question");
}

#[tokio::test]
async fn test_captain_hidden_loop_and_system_prompt_injection() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let project = service::create_project(
        &db,
        "Apollo".to_string(),
        "desc".to_string(),
        "".to_string(),
        "/tmp/apollo".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let agent = service::create_agent_connection(
        &db,
        "Mock Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let captain_sess = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Apollo".to_string(),
        Some(agent.id.clone()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();

    let mcp_srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp_manager.app_control.clone(),
        Arc::downgrade(&acp_manager),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .unwrap();
    *acp_manager.app_control_mcp.lock().await = Some(Arc::clone(&mcp_srv));

    let transport = MockCaptainTransport::new(
        MockCaptainBehavior::CallsCommsOnFirstTurn,
        mcp_srv.port,
        mcp_srv.bearer_token().to_string(),
        captain_sess.id.clone(),
    );
    acp_manager.sessions.lock().await.insert(
        captain_sess.id.clone(),
        make_cached_session(transport.clone(), &agent.id, "/tmp/apollo"),
    );

    let _ = service::create_message(
        &db,
        captain_sess.id.clone(),
        "user".to_string(),
        "Build feature X".to_string(),
        None,
    )
    .await
    .unwrap();

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp_manager,
        captain_sess.id.clone(),
        "Build feature X".to_string(),
        None,
    )
    .await
    .expect("send_prompt succeeds");

    // 1. Prompt injected <captain_mode> + Project-Scoped block
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1, "No nudge needed when Captain called captain_post_message");
    assert!(prompts[0].contains("<captain_mode>"));
    assert!(prompts[0].contains("Project-Scoped Captain"));
    assert!(prompts[0].contains("Apollo"));

    // 2. Visible messages contain ONLY the user message and the captain_post_message reply
    let visible = service::list_messages_for_session(&db, captain_sess.id.clone())
        .await
        .unwrap();
    assert_eq!(visible.len(), 2);
    assert_eq!(visible[0].role, "user");
    assert_eq!(visible[1].role, "assistant");
    assert_eq!(visible[1].content, "Captain visible reply on turn 0");

    // 3. Internal messages contain raw text, thought, and tool_call
    let all = service::list_messages_for_session_with_options(&db, captain_sess.id.clone(), true)
        .await
        .unwrap();
    let internals: Vec<_> = all
        .iter()
        .filter(|m| m.visibility == MESSAGE_VISIBILITY_INTERNAL)
        .collect();
    assert!(internals.iter().any(|m| m.role == "assistant" && m.content.contains("Raw internal text")));
    assert!(internals.iter().any(|m| m.role == "thought"));
    assert!(internals.iter().any(|m| m.role == "tool"));

    // 4. Raw deltas/thoughts/tool_calls were NOT emitted on `prompt-update`, only on `captain-internal-trace`
    let evs = events.lock().unwrap().clone();
    assert!(
        !evs.iter().any(|(name, payload)| {
            name == "prompt-update"
                && matches!(
                    payload["type"].as_str(),
                    Some("delta" | "thoughtDelta" | "toolCall")
                )
        }),
        "Captain turns must suppress raw delta/thought/toolCall prompt-update events"
    );
    assert!(evs.iter().any(|(name, _)| name == "captain-internal-trace"));
    assert!(evs.iter().any(|(name, _)| name == "captain-status"));
    assert!(evs.iter().any(|(name, _)| name == "captain-message"));

    let live = service::get_captain_live_state(&db, &acp_manager, captain_sess.id.clone())
        .await
        .unwrap();
    assert_eq!(live.state, CaptainState::Idle);
    assert!(!live.recent_traces.is_empty());
}

#[tokio::test]
async fn test_captain_two_tier_fallback_and_autonomous_wakeup_silence() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let mcp_srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp_manager.app_control.clone(),
        Arc::downgrade(&acp_manager),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .unwrap();
    *acp_manager.app_control_mcp.lock().await = Some(Arc::clone(&mcp_srv));

    let agent = service::create_agent_connection(
        &db,
        "Mock Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    // --- Case A: User-initiated turn, Tier 1 auto-nudge succeeds ---
    let sess_a = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain A".to_string(),
        Some(agent.id.clone()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let transport_a = MockCaptainTransport::new(
        MockCaptainBehavior::CallsCommsOnNudge,
        mcp_srv.port,
        mcp_srv.bearer_token().to_string(),
        sess_a.id.clone(),
    );
    acp_manager.sessions.lock().await.insert(
        sess_a.id.clone(),
        make_cached_session(transport_a.clone(), &agent.id, "/tmp"),
    );

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp_manager,
        sess_a.id.clone(),
        "Status check?".to_string(),
        None,
    )
    .await
    .unwrap();

    let prompts_a = transport_a.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_a.len(), 2, "Should auto-nudge once when comms tool was missed");
    assert!(prompts_a[0].contains("Workspace-Wide Captain"));
    assert!(prompts_a[1].contains("System Reminder"));

    let vis_a = service::list_messages_for_session(&db, sess_a.id.clone())
        .await
        .unwrap();
    assert_eq!(vis_a.len(), 1);
    assert_eq!(vis_a[0].content, "Captain visible reply on turn 1");

    // --- Case B: User-initiated turn, Tier 2 visible fallback after nudge still misses comms ---
    let sess_b = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain B".to_string(),
        Some(agent.id.clone()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let transport_b = MockCaptainTransport::new(
        MockCaptainBehavior::NeverCallsComms,
        mcp_srv.port,
        mcp_srv.bearer_token().to_string(),
        sess_b.id.clone(),
    );
    acp_manager.sessions.lock().await.insert(
        sess_b.id.clone(),
        make_cached_session(transport_b.clone(), &agent.id, "/tmp"),
    );

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp_manager,
        sess_b.id.clone(),
        "Quick question?".to_string(),
        None,
    )
    .await
    .unwrap();

    let prompts_b = transport_b.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_b.len(), 2, "Should nudge at most once");
    let vis_b = service::list_messages_for_session(&db, sess_b.id.clone())
        .await
        .unwrap();
    assert_eq!(vis_b.len(), 1, "Tier 2 fallback should surface visible reply");
    assert!(vis_b[0].content.contains("Raw internal text on turn 1"));
    assert!(vis_b[0]
        .metadata_json
        .as_deref()
        .unwrap_or("")
        .contains("\"captainMessageKind\":\"fallback\""));

    // --- Case C: Autonomous wakeup without comms tool stays completely silent ---
    events.lock().unwrap().clear();
    let sess_c = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain C".to_string(),
        Some(agent.id.clone()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let transport_c = MockCaptainTransport::new(
        MockCaptainBehavior::NeverCallsComms,
        mcp_srv.port,
        mcp_srv.bearer_token().to_string(),
        sess_c.id.clone(),
    );
    acp_manager.sessions.lock().await.insert(
        sess_c.id.clone(),
        make_cached_session(transport_c.clone(), &agent.id, "/tmp"),
    );

    service::send_captain_turn(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp_manager,
        sess_c.id.clone(),
        "[Captain Event Batch] Child finished step 1".to_string(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .unwrap();

    let prompts_c = transport_c.prompts_received.lock().unwrap().clone();
    assert_eq!(
        prompts_c.len(),
        1,
        "Autonomous wakeups must NEVER auto-nudge"
    );
    let vis_c = service::list_messages_for_session(&db, sess_c.id.clone())
        .await
        .unwrap();
    assert!(
        vis_c.is_empty(),
        "Autonomous wakeups without comms tool must stay completely silent"
    );
    let evs_c = events.lock().unwrap().clone();
    assert!(
        !evs_c.iter().any(|(name, _)| name == "captain-message"),
        "No captain-message should be emitted on silent autonomous wakeup"
    );
}

#[tokio::test]
async fn test_captain_system_prompt_enforces_fast_non_blocking_turns() {
    let db = init_memory_db().await.expect("init memory db");

    let project = service::create_project(
        &db,
        "Nebula".to_string(),
        "desc".to_string(),
        "".to_string(),
        "/tmp/nebula".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let ws_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();

    let proj_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Nebula".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();

    let ws_prompt = helix_core::captain::build_captain_system_prompt(&ws_captain, None);
    let proj_prompt = helix_core::captain::build_captain_system_prompt(&proj_captain, Some(&project));

    for (label, prompt) in [
        ("Workspace Captain", &ws_prompt),
        ("Project Captain", &proj_prompt),
    ] {
        assert!(
            prompt.contains("Keep Captain turns fast (seconds, not minutes)"),
            "{label} prompt should enforce fast turns"
        );
        assert!(
            prompt.contains("NEVER run long-running or blocking shell commands directly in the Captain session"),
            "{label} prompt should prohibit long-running/blocking shell commands"
        );
        assert!(
            prompt.contains("winget") && prompt.contains("brew") && prompt.contains("apt") && prompt.contains("npm install"),
            "{label} prompt should list package installer examples"
        );
        assert!(
            prompt.contains("Always delegate execution work")
                && prompt.contains("app_create_session")
                && prompt.contains("app_start_teamwork")
                && prompt.contains("captain_post_message"),
            "{label} prompt should require delegating execution work and ending turn immediately"
        );
        assert!(
            prompt.contains("instantaneous (<2s) read-only/control checks")
                && prompt.contains("gh pr view")
                && prompt.contains("git worktree remove"),
            "{label} prompt should restrict direct commands to instantaneous (<2s) checks"
        );
    }

    assert!(ws_prompt.contains("Workspace-Wide Captain"));
    assert!(proj_prompt.contains("Project-Scoped Captain"));
}

#[tokio::test]
async fn test_captain_system_prompt_teamwork_heuristic_and_project_delegation() {
    let db = init_memory_db().await.expect("init memory db");

    let project = service::create_project(
        &db,
        "Nebula".to_string(),
        "desc".to_string(),
        "".to_string(),
        "/tmp/nebula".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let ws_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();

    let proj_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Nebula".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();

    let ws_prompt = helix_core::captain::build_captain_system_prompt(&ws_captain, None);
    let proj_prompt = helix_core::captain::build_captain_system_prompt(&proj_captain, Some(&project));

    // 1. Both Workspace & Project Captains get the refined Standard vs. Agent Teamwork heuristic.
    for (label, prompt) in [
        ("Workspace Captain", &ws_prompt),
        ("Project Captain", &proj_prompt),
    ] {
        assert!(
            prompt.contains("**Standard child session** (`app_create_session`): simple questions, read-only investigations/research, quick one-line/small targeted fixes (1–3 files), chores, single-step tasks, or when the user asks for a quick single session"),
            "{label} prompt should enumerate standard child session cases"
        );
        assert!(
            prompt.contains("**Agent Teamwork** (`app_start_teamwork(")
                && prompt.contains("larger multi-step work, cross-file features, full-stack changes")
                && prompt.contains("UI work that benefits from dedicated planning + implementation + QA/visual verification + code review")
                && prompt.contains("broad refactors, audits, and parallelizable/remote-worker-verified work"),
            "{label} prompt should enumerate Agent Teamwork cases including UI/QA/review"
        );
        assert!(
            prompt.contains("Pass `autoTeam: true` when no preset is selected")
                && prompt.contains("set `autoRunPlan` as appropriate"),
            "{label} prompt should document Auto Team and autoRunPlan usage"
        );
        assert!(
            prompt.contains("**Ask when in doubt**")
                && prompt.contains("`captain_ask_user` with concise options")
                && prompt.contains("\"Quick standard session\" vs. \"Agent Teamwork — plan + QA + review\"")
                && prompt.contains("Do not ask when the choice is obvious or the user already specified (composer Teamwork toggle, `/team`, or an explicit request)"),
            "{label} prompt should cover the captain_ask_user boundary and when not to ask"
        );
        assert!(
            prompt.contains("**Default isolated worktrees**: Default `useWorktree: true`")
                && prompt.contains("every coding/editing workstream in a git project")
                && prompt.contains("`useWorktree: false` only for read-only/research tasks, non-git projects, or when the user explicitly wants the main checkout"),
            "{label} prompt should default coding workstreams to isolated worktrees"
        );
        assert!(
            prompt.contains("**Honor preferences**")
                && prompt.contains("explicit request in the user's current message overrides everything")
                && prompt.contains("<execution_preference>")
                && prompt.contains("global delegation preference"),
            "{label} prompt should honor explicit requests and <execution_preference>"
        );
    }

    // 2. Workspace Captain clarifies Project Captain delegation vs. direct child sessions / Teamwork.
    assert!(
        ws_prompt.contains("coordinating multiple independent projects in parallel or handing off to an existing Project Captain"),
        "Workspace Captain prompt should clarify when to use captain_delegate_to_project"
    );
    assert!(
        ws_prompt.contains("For interactive single-project work, spawn child sessions (`app_create_session`) or Teamwork (`app_start_teamwork`) directly without an extra hop."),
        "Workspace Captain prompt should clarify direct child session / Teamwork spawning without an extra hop"
    );
    assert!(
        !proj_prompt.contains("For interactive single-project work, spawn child sessions"),
        "Project Captain prompt should keep its project-scoped block without Workspace Captain delegation guidance"
    );
}
