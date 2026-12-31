use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::workspace::{request_inline_approval, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{
    CaptainChildEventKind, CaptainPendingChildEvent, CaptainState,
};
use helix_core::connectors::router::{PromptExecutor, ServicePromptExecutor};
use helix_core::connectors::{
    create_connector, upsert_thread_binding, ConnectorTestResult, CreateMessagingConnectorInput,
    MessagingConnector, OutboundMessage, OutboundSendResult, UpsertThreadBindingInput,
    BINDING_KIND_CAPTAIN,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::{EventHub, EventSink};
use helix_core::models::{Message, MESSAGE_VISIBILITY_VISIBLE, SESSION_KIND_CAPTAIN};
use helix_core::service::{self, AcpSessionManager, CachedAcpSession};

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-cap".to_string(),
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

struct DualSink {
    hub: Arc<EventHub>,
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl EventSink for DualSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload.clone()));
        self.hub.emit(event, payload);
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

struct MockWakeupTransport {
    prompts_received: StdMutex<Vec<String>>,
    turn_counter: AtomicUsize,
    closed: AtomicBool,
    mcp_port: Option<u16>,
    mcp_token: Option<String>,
    session_id: String,
    call_post_and_ask_on_turn: Option<usize>,
}

impl MockWakeupTransport {
    fn silent(session_id: String) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_counter: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            mcp_port: None,
            mcp_token: None,
            session_id,
            call_post_and_ask_on_turn: None,
        })
    }

    fn with_curated_comms(session_id: String, mcp_port: u16, mcp_token: String) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_counter: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            mcp_port: Some(mcp_port),
            mcp_token: Some(mcp_token),
            session_id,
            call_post_and_ask_on_turn: Some(0),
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
impl Transport for MockWakeupTransport {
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

        if self.call_post_and_ask_on_turn == Some(turn_num) {
            if let (Some(port), Some(token)) = (self.mcp_port, &self.mcp_token) {
                let _ = post_mcp(
                    port,
                    token,
                    Some(&self.session_id),
                    json!({
                        "jsonrpc": "2.0",
                        "id": 101,
                        "method": "tools/call",
                        "params": {
                            "name": "captain_post_message",
                            "arguments": {
                                "title": "Milestone Ready",
                                "content": "Curated Captain summary for Telegram.",
                                "kind": "milestone"
                            }
                        }
                    }),
                )
                .await;
                let _ = post_mcp(
                    port,
                    token,
                    Some(&self.session_id),
                    json!({
                        "jsonrpc": "2.0",
                        "id": 102,
                        "method": "tools/call",
                        "params": {
                            "name": "captain_ask_user",
                            "arguments": {
                                "header": "Deploy Check",
                                "question": "Proceed with production deploy?",
                                "options": [
                                    { "label": "Yes", "description": "Ship now" },
                                    { "label": "No", "description": "Hold off" }
                                ]
                            }
                        }
                    }),
                )
                .await;
            }
        }

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-cap",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "RAW_INTERNAL_ORCHESTRATOR_SCRATCHPAD" }
                    }
                }
            })
            .to_string(),
        );

        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }).to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

struct MockTelegramConnector {
    sent: Arc<StdMutex<Vec<OutboundMessage>>>,
    counter: AtomicUsize,
}

impl MockTelegramConnector {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<OutboundMessage>>>) {
        let sent = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                sent: Arc::clone(&sent),
                counter: AtomicUsize::new(1),
            }),
            sent,
        )
    }
}

#[async_trait]
impl MessagingConnector for MockTelegramConnector {
    fn connector_id(&self) -> &str {
        "mock-tg"
    }

    fn platform(&self) -> &str {
        "telegram"
    }

    async fn start(&self) -> Result<(), String> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: true,
            platform: "telegram".to_string(),
            bot_id: Some("bot-1".to_string()),
            bot_username: Some("helix_test_bot".to_string()),
            display_name: Some("Helix Test Bot".to_string()),
            message: "ok".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let id = self.counter.fetch_add(1, Ordering::SeqCst);
        self.sent.lock().unwrap().push(msg);
        Ok(OutboundSendResult {
            external_message_id: format!("ext-{}", id),
        })
    }

    async fn edit_message(
        &self,
        _chat_id: &str,
        _message_id: &str,
        _text: &str,
        _buttons: Option<Vec<Vec<helix_core::connectors::OutboundActionButton>>>,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn send_typing(&self, _chat_id: &str, _thread_id: Option<&str>) -> Result<(), String> {
        Ok(())
    }

    async fn answer_callback(&self, _callback_id: &str, _text: Option<&str>) -> Result<(), String> {
        Ok(())
    }
}

fn create_temp_git_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-captain-wt-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp git repo dir");
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&dir)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init"]);
    run(&["config", "user.email", "captain-test@helix.local"]);
    run(&["config", "user.name", "Captain Test"]);
    std::fs::write(dir.join("README.md"), "# Captain Test\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-m", "initial commit"]);
    dir
}

#[tokio::test]
async fn test_captain_app_create_session_parent_worktree_agent_model_and_workstreams() {
    let repo_dir = create_temp_git_repo();
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let app_ctrl = Arc::new(AppControlManager::default());

    let mcp = AppControlMcpServer::start_with_acp(
        db.clone(),
        Arc::clone(&app_ctrl),
        Arc::downgrade(&acp),
        Some(sink.clone() as Arc<dyn EventSink>),
    )
    .await
    .expect("start mcp");

    let agent = service::create_agent_connection(
        &db,
        "Worker Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");

    // Probe catalog so create-time model validation accepts the advertised model id.
    acp.probed_options.lock().await.insert(
        agent.id.clone(),
        vec![SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: "claude-sonnet-4-5".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "claude-sonnet-4-5".to_string(),
                    name: "Claude Sonnet 4.5".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "claude-opus-4-1".to_string(),
                    name: "Claude Opus 4.1".to_string(),
                    description: None,
                    group: None,
                },
            ],
        }],
    );

    let project = service::create_project(
        &db,
        "Captain Repo".to_string(),
        String::new(),
        String::new(),
        repo_dir.to_string_lossy().to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain · Captain Repo".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    // Captain calls app_create_session omitting projectId and parentSessionId,
    // requesting useWorktree: true, branchName, agentId, and model.
    let resp = post_mcp(
        mcp.port,
        mcp.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "app_create_session",
                "arguments": {
                    "title": "Implement Auth",
                    "useWorktree": true,
                    "branchName": "feat/auth-workstream",
                    "agentId": agent.id,
                    "model": "claude-sonnet-4-5"
                }
            }
        }),
    )
    .await;

    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool result text");
    let parsed: Value = serde_json::from_str(text).expect("parse tool result");
    let child_sess = &parsed["data"]["session"];
    let child_id = child_sess["id"].as_str().expect("child id").to_string();

    assert_eq!(child_sess["parentSessionId"], json!(captain.id));
    assert_eq!(child_sess["projectId"], json!(project.id));
    assert_eq!(child_sess["agentConnectionId"], json!(agent.id));
    assert_eq!(child_sess["worktreeBranch"], json!("feat/auth-workstream"));
    let wt_path = child_sess["worktreePath"]
        .as_str()
        .expect("worktreePath set");
    assert!(PathBuf::from(wt_path).exists(), "worktree path must exist on disk");

    // Verify model override stored on AcpSessionManager
    {
        let overrides = acp.session_config_overrides.lock().await;
        assert_eq!(
            overrides
                .get(&child_id)
                .and_then(|m| m.get("model"))
                .map(String::as_str),
            Some("claude-sonnet-4-5")
        );
    }

    // Verify captain-child-event ("created") emitted
    {
        let evs = events.lock().unwrap();
        assert!(
            evs.iter().any(|(name, payload)| {
                name == "captain-child-event"
                    && payload["captainSessionId"] == json!(captain.id)
                    && payload["childSessionId"] == json!(child_id)
                    && payload["eventKind"] == json!("created")
            }),
            "expected captain-child-event created"
        );
    }

    // Verify app_list_sessions(childrenOnly: true) returns only the child
    let list_resp = post_mcp(
        mcp.port,
        mcp.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_list_sessions",
                "arguments": { "childrenOnly": true }
            }
        }),
    )
    .await;
    let list_parsed: Value =
        serde_json::from_str(list_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let sessions_arr = list_parsed["data"]["sessions"].as_array().unwrap();
    assert_eq!(sessions_arr.len(), 1);
    assert_eq!(sessions_arr[0]["id"], json!(child_id));

    // Verify service::list_captain_workstreams
    let workstreams = service::list_captain_workstreams(&db, &acp, captain.id.clone())
        .await
        .expect("list workstreams");
    assert_eq!(workstreams.len(), 1);
    assert_eq!(workstreams[0].session_id, child_id);
    assert_eq!(workstreams[0].project_name.as_deref(), Some("Captain Repo"));
    assert_eq!(
        workstreams[0].worktree_branch.as_deref(),
        Some("feat/auth-workstream")
    );

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn test_event_hub_captain_watcher_coalescing_and_silence_discipline() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(80);

    let hub = Arc::new(EventHub::with_default_capacity());
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let dual_sink: Arc<dyn EventSink> = Arc::new(DualSink {
        hub: Arc::clone(&hub),
        events: Arc::clone(&recorded),
    });

    acp.captain_manager
        .start_event_watcher(
            db.clone(),
            Arc::clone(&acp),
            hub.subscribe(),
            Some(Arc::clone(&dual_sink)),
        )
        .await;

    let agent = service::create_agent_connection(
        &db,
        "Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let transport = MockWakeupTransport::silent(captain.id.clone());
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let child1 = service::create_session(&db, None, "Child Alpha".to_string(), Some(agent.id.clone()))
        .await
        .expect("child1");
    let child2 = service::create_session(&db, None, "Child Beta".to_string(), Some(agent.id.clone()))
        .await
        .expect("child2");
    for cid in [&child1.id, &child2.id] {
        sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
            .bind(&captain.id)
            .bind(cid)
            .execute(&db)
            .await
            .unwrap();
    }

    // Emit rapid child events through EventHub within the 80ms debounce window
    hub.emit(
        "prompt-update",
        json!({
            "session_id": child1.id,
            "type": "stop",
            "stop_reason": "end_turn"
        }),
    );
    hub.emit(
        "prompt-update",
        json!({
            "session_id": child2.id,
            "type": "error",
            "message": "cargo build failed"
        }),
    );
    hub.emit(
        "inbox:updated",
        json!({
            "reason": "question_asked",
            "sessionId": child1.id
        }),
    );

    // Wait for debounce + wakeup turn completion (bounded poll avoids CI timing flakes)
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if !transport.prompts_received.lock().unwrap().is_empty() {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    // Brief settle window to ensure no second uncoalesced wakeup fires
    tokio::time::sleep(Duration::from_millis(150)).await;

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(
        prompts.len(),
        1,
        "rapid child events must coalesce into a single wakeup turn, got: {:?}",
        prompts
    );
    assert!(prompts[0].contains("[Workspace Update]"));
    assert!(prompts[0].contains(&child1.id));
    assert!(prompts[0].contains(&child2.id));
    assert!(prompts[0].contains("cargo build failed"));

    // Verify strict silence on autonomous wakeup (no visible messages surfaced)
    let visible = service::list_messages_for_session_with_options(&db, captain.id.clone(), false)
        .await
        .unwrap();
    assert!(
        visible.is_empty(),
        "autonomous wakeup without comms tool must stay completely silent"
    );
}

const WAKEUP_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const WAKEUP_POLL_INTERVAL: Duration = Duration::from_millis(25);

async fn wait_for_wakeup_prompts(transport: &MockWakeupTransport, expected: usize) {
    let deadline = tokio::time::Instant::now() + WAKEUP_WAIT_TIMEOUT;
    loop {
        let got = transport.prompts_received.lock().unwrap().len();
        if got >= expected {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {expected} wakeup prompt(s); got {got}");
        }
        tokio::time::sleep(WAKEUP_POLL_INTERVAL).await;
    }
}

async fn wait_for_loop_guard_paused(db: &Db, acp: &Arc<AcpSessionManager>, captain_id: &str) {
    let deadline = tokio::time::Instant::now() + WAKEUP_WAIT_TIMEOUT;
    loop {
        let live = service::get_captain_live_state(db, acp, captain_id.to_string())
            .await
            .expect("captain live state");
        if live.loop_guard_paused && live.state == CaptainState::AwaitingUser {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for loop guard to pause in AwaitingUser; last live state: {live:?}"
            );
        }
        tokio::time::sleep(WAKEUP_POLL_INTERVAL).await;
    }
}

async fn wait_for_visible_message_count(db: &Db, session_id: &str, expected: usize) -> Vec<Message> {
    let deadline = tokio::time::Instant::now() + WAKEUP_WAIT_TIMEOUT;
    loop {
        let visible =
            service::list_messages_for_session_with_options(db, session_id.to_string(), false)
                .await
                .expect("list visible messages");
        if visible.len() == expected {
            return visible;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for {expected} visible message(s); got {}",
                visible.len()
            );
        }
        tokio::time::sleep(WAKEUP_POLL_INTERVAL).await;
    }
}

async fn wait_for_pending_wakeups_drained(acp: &AcpSessionManager, captain_id: &str) {
    let deadline = tokio::time::Instant::now() + WAKEUP_WAIT_TIMEOUT;
    loop {
        if !acp.captain_manager.has_pending_wakeups(captain_id) {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for pending wakeup batch to drain");
        }
        tokio::time::sleep(WAKEUP_POLL_INTERVAL).await;
    }
}

#[tokio::test]
async fn test_autonomous_wakeup_loop_guard_cap_and_user_reset() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(2);

    let (sink, _events) = RecordingSink::new();

    let agent = service::create_agent_connection(
        &db,
        "Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain Loop Guard".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let transport = MockWakeupTransport::silent(captain.id.clone());
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let wave_event = |i: usize| CaptainPendingChildEvent {
        captain_session_id: captain.id.clone(),
        child_session_id: format!("child-{}", i),
        child_title: format!("Worker {}", i),
        project_id: None,
        project_name: None,
        worktree_branch: None,
        event_kind: CaptainChildEventKind::TurnCompleted,
        summary: Some(format!("Wave {}", i)),
        timestamp: chrono::Utc::now().to_rfc3339(),
        requeue_on_loop_guard: false,
    };

    // Enqueue waves 1-2 (cap = 2), waiting for each wave's wakeup turn to
    // begin before enqueueing the next so debounced flushes cannot coalesce
    // multiple waves into one batch.
    for i in 1..=2 {
        acp.captain_manager.enqueue_child_event(
            db.clone(),
            Arc::downgrade(&acp),
            Some(sink.clone() as Arc<dyn EventSink>),
            wave_event(i),
        );
        wait_for_wakeup_prompts(&transport, i).await;
    }

    // Only 2 autonomous wakeups should have executed
    assert_eq!(
        transport.prompts_received.lock().unwrap().len(),
        2,
        "cap of 2 must allow exactly 2 autonomous wakeup turns"
    );

    // Wave 3 trips the guard: live state must reflect loop_guard_paused
    acp.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(&acp),
        Some(sink.clone() as Arc<dyn EventSink>),
        wave_event(3),
    );
    wait_for_loop_guard_paused(&db, &acp, &captain.id).await;

    // Exactly 1 visible loop_guard alert message persisted (written right
    // after the guard flips in the same flush task)
    let visible = wait_for_visible_message_count(&db, &captain.id, 1).await;
    assert!(visible[0].content.contains("paused after 2 consecutive wakeups"));
    let meta: Value = serde_json::from_str(visible[0].metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(meta["captainMessageKind"], json!("loop_guard"));

    // Wave 4 while paused must be dropped without running another wakeup turn
    acp.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(&acp),
        Some(sink.clone() as Arc<dyn EventSink>),
        wave_event(4),
    );
    wait_for_pending_wakeups_drained(&acp, &captain.id).await;
    assert_eq!(
        transport.prompts_received.lock().unwrap().len(),
        2,
        "paused Captains must drop subsequent wakeup waves without running a turn"
    );

    // User sending a message resets loop guard and consecutive counter
    service::send_prompt(
        Some(sink.clone() as Arc<dyn EventSink>),
        &db,
        &acp,
        captain.id.clone(),
        "Thanks, keep going!".to_string(),
        None,
    )
    .await
    .expect("user prompt");

    let live_after = service::get_captain_live_state(&db, &acp, captain.id.clone())
        .await
        .unwrap();
    assert!(!live_after.loop_guard_paused);
    assert_eq!(live_after.consecutive_wakeups, 0);
}

#[tokio::test]
async fn test_forwarded_child_permissions_to_captain_and_resolution() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let app_ctrl = Arc::new(AppControlManager::default());

    let project = service::create_project(
        &db,
        "Perm Project".to_string(),
        String::new(),
        String::new(),
        "/tmp/perm-proj".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain Perm".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let child = service::create_session(
        &db,
        Some(project.id.clone()),
        "Child Auth Fix".to_string(),
        None,
    )
    .await
    .expect("create child");
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(&captain.id)
        .bind("fix/auth-bug")
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // Spawn child permission request
    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp);
    let app_ctrl_bg = Arc::clone(&app_ctrl);
    let sink_bg: Arc<dyn EventSink> = sink.clone();
    let child_id_bg = child.id.clone();
    let approval_task = tokio::spawn(async move {
        let ctx = WorkspaceContext {
            db: &db_bg,
            acp_manager: acp_bg,
            app_control: &app_ctrl_bg,
            sink: Some(&sink_bg),
            calling_session_id: Some(&child_id_bg),
        };
        request_inline_approval(
            &ctx,
            "run_command",
            "Run migration script".to_string(),
            json!({
                "cmd": "sqlx migrate run",
                "payload": "p".repeat(20 * 1024),
                "items": (0..300).collect::<Vec<_>>()
            }),
        )
        .await
    });

    // Wait briefly for pending permission to register
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Captain's live state must surface the child's pending permission with workstream metadata
    let live = service::get_session_live_state(&acp, captain.id.clone())
        .await
        .expect("captain live state should exist with forwarded permission");
    assert_eq!(live.pending_permissions.len(), 1);
    let perm = &live.pending_permissions[0];
    assert_eq!(perm["sessionId"], json!(child.id));
    assert_eq!(perm["rawInput"]["items"].as_array().unwrap().len(), 256);
    let payload = perm["rawInput"]["payload"].as_str().unwrap();
    assert!(payload.len() <= 16 * 1024);
    assert!(payload.ends_with("\n... [truncated]"));
    let emitted = events.lock().unwrap().clone();
    let emitted_perm = emitted
        .iter()
        .find(|(e, _)| e == "acp-permission-request")
        .map(|(_, p)| p.clone())
        .expect("emitted inline permission event");
    assert_eq!(emitted_perm["rawInput"]["items"].as_array().unwrap().len(), 256);
    let emitted_payload = emitted_perm["rawInput"]["payload"].as_str().unwrap();
    assert!(emitted_payload.len() <= 16 * 1024);
    assert!(emitted_payload.ends_with("\n... [truncated]"));
    assert_eq!(perm["parentSessionId"], json!(captain.id));
    assert_eq!(perm["childSessionTitle"], json!("Child Auth Fix"));
    assert_eq!(perm["childWorktreeBranch"], json!("fix/auth-bug"));
    assert_eq!(perm["childProjectName"], json!("Perm Project"));
    let request_id = perm["requestId"].as_str().unwrap().to_string();

    // Workstreams list must reflect has_pending_permission = true
    let workstreams = service::list_captain_workstreams(&db, &acp, captain.id.clone())
        .await
        .unwrap();
    assert_eq!(workstreams.len(), 1);
    assert!(workstreams[0].has_pending_permission);

    // Approve directly from Captain thread
    let sink_ref: Arc<dyn EventSink> = sink.clone();
    service::respond_permission_with_sink(
        Some(&sink_ref),
        &db,
        &acp,
        request_id,
        Some("allow".to_string()),
        None,
    )
    .await
    .expect("respond permission");

    let approval_res = approval_task.await.expect("join approval task");
    assert!(approval_res.is_ok(), "child approval should succeed");

    // Verify permission_requested and permission_resolved captain-child-events were emitted
    let evs = events.lock().unwrap();
    assert!(evs.iter().any(|(name, p)| {
        name == "captain-child-event" && p["eventKind"] == json!("permission_requested")
    }));
    assert!(evs.iter().any(|(name, p)| {
        name == "captain-child-event" && p["eventKind"] == json!("permission_resolved")
    }));
}

#[tokio::test]
async fn test_connector_captain_curated_mirroring_and_child_permission_forwarding() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let app_ctrl = Arc::new(AppControlManager::default());
    let (sink, _events) = RecordingSink::new();

    let mcp = AppControlMcpServer::start_with_acp(
        db.clone(),
        Arc::clone(&app_ctrl),
        Arc::downgrade(&acp),
        Some(sink.clone() as Arc<dyn EventSink>),
    )
    .await
    .expect("start mcp");

    // Create connector record & register mock Telegram adapter
    let connector_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: "telegram".to_string(),
            name: "Captain Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: "interactive".to_string(),
            mirror_desktop_updates: true,
            forward_all_notifications: false,
            config_json: json!({ "mode": "dispatcher" }).to_string(),
        },
    )
    .await
    .expect("create connector");

    let (mock_tg, sent_msgs) = MockTelegramConnector::new();
    acp.connector_manager
        .register_active_connector(&connector_rec.id, mock_tg)
        .await;

    let agent = service::create_agent_connection(
        &db,
        "Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Telegram Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: connector_rec.id.clone(),
            external_chat_id: "chat-42".to_string(),
            external_thread_id: None,
            session_id: captain.id.clone(),
            binding_kind: Some(BINDING_KIND_CAPTAIN.to_string()),
        },
    )
    .await
    .expect("bind captain to telegram");

    // Part A: ServicePromptExecutor returns ONLY curated captain_post_message + captain_ask_user
    // and NEVER raw internal orchestrator scratchpad.
    let transport = MockWakeupTransport::with_curated_comms(
        captain.id.clone(),
        mcp.port,
        mcp.bearer_token().to_string(),
    );
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let (milestone_tx, _milestone_rx) = mpsc::unbounded_channel();
    let executor = ServicePromptExecutor;
    let outcome = executor
        .execute_prompt(
            &db,
            &acp,
            Some(sink.clone() as Arc<dyn EventSink>),
            &captain.id,
            "Deploy update?",
            None,
            milestone_tx,
        )
        .await
        .expect("execute_prompt");

    assert!(outcome.response_text.contains("Milestone Ready"));
    assert!(outcome
        .response_text
        .contains("Curated Captain summary for Telegram."));
    assert!(outcome.response_text.contains("Proceed with production deploy?"));
    assert!(
        !outcome
            .response_text
            .contains("RAW_INTERNAL_ORCHESTRATOR_SCRATCHPAD"),
        "raw internal orchestrator output must never leak to connector"
    );

    // Part B: ConnectorManager::handle_hub_event ignores raw prompt-update stop for Captain
    // and mirrors tool-curated captain-message events instead.
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "prompt-update",
            &json!({ "session_id": captain.id, "type": "stop" }),
        )
        .await;
    assert_eq!(
        sent_msgs.lock().unwrap().len(),
        0,
        "raw prompt-update stop must not mirror internal Captain output"
    );

    let visible_msg = Message {
        id: "cap-msg-visible-1".to_string(),
        session_id: captain.id.clone(),
        role: "assistant".to_string(),
        content: "All 3 workstreams passed tests.".to_string(),
        attachments: "[]".to_string(),
        visibility: MESSAGE_VISIBILITY_VISIBLE.to_string(),
        metadata_json: Some(
            json!({ "captainMessageKind": "summary", "title": "All Green" }).to_string(),
        ),
        created_at: chrono::Utc::now(),
    };

    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-message",
            &json!({
                "sessionId": captain.id,
                "message": visible_msg,
            }),
        )
        .await;

    {
        let msgs = sent_msgs.lock().unwrap();
        assert_eq!(msgs.len(), 1);
        assert!(msgs[0].text.contains("All Green"));
        assert!(msgs[0].text.contains("All 3 workstreams passed tests."));
    }

    // Part C: Child permission request forwards to bound Captain's Telegram chat via parentSessionId
    let child = service::create_session(&db, None, "Child Deploy".to_string(), None)
        .await
        .unwrap();
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "acp-permission-request",
            &json!({
                "requestId": "req-child-1",
                "sessionId": child.id,
                "parentSessionId": captain.id,
                "toolName": "bash",
                "title": "Run deploy.sh"
            }),
        )
        .await;

    {
        let msgs = sent_msgs.lock().unwrap();
        assert_eq!(msgs.len(), 2);
        assert!(msgs[1].text.contains("Permission Required"));
        assert!(msgs[1].text.contains("bash"));
    }
}

#[tokio::test]
async fn test_captain_idle_eviction_protection_and_longer_timeout() {
    let acp = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(120), Duration::from_secs(1800))
            .with_session_load_timeout(Duration::from_secs(5)),
    );
    assert_eq!(acp.session_load_timeout, Duration::from_secs(5));

    let captain_id = "captain-evict-test".to_string();
    let normal_id = "normal-evict-test".to_string();

    let mut captain_cached = make_cached_session(
        MockWakeupTransport::silent(captain_id.clone()) as Arc<dyn Transport>,
        "agent-1",
        "/tmp",
    );
    captain_cached.supports_session_load = true;

    let mut normal_cached = make_cached_session(
        MockWakeupTransport::silent(normal_id.clone()) as Arc<dyn Transport>,
        "agent-1",
        "/tmp",
    );
    normal_cached.supports_session_load = true;

    {
        let mut map = acp.sessions.lock().await;
        map.insert(captain_id.clone(), captain_cached);
        map.insert(normal_id.clone(), normal_cached);
    }

    // Mark captain as actively monitoring 2 child workstreams
    acp.captain_manager.set_status(
        &captain_id,
        helix_core::captain::CaptainState::WaitingOnChildren,
        "Monitoring 2 active workstreams".to_string(),
        2,
    );

    let now = std::time::Instant::now();

    // After 3 minutes (> 2m idle_timeout), normal resumable session is evicted,
    // but active Captain monitoring children MUST stay alive.
    let evicted = acp
        .evict_idle_sessions_at(now + Duration::from_secs(180))
        .await;
    assert_eq!(evicted, 1);
    assert!(acp.sessions.lock().await.contains_key(&captain_id));
    assert!(!acp.sessions.lock().await.contains_key(&normal_id));

    // Even after 40 minutes, Captain is STILL protected while WaitingOnChildren
    let evicted_while_active = acp
        .evict_idle_sessions_at(now + Duration::from_secs(2400))
        .await;
    assert_eq!(evicted_while_active, 0);
    assert!(acp.sessions.lock().await.contains_key(&captain_id));

    // Once Captain transitions to Idle with 0 children, it still uses the 30-minute
    // no_resume_idle_timeout instead of the aggressive 2-minute timeout.
    acp.captain_manager.set_status(
        &captain_id,
        helix_core::captain::CaptainState::Idle,
        String::new(),
        0,
    );
    let evicted_at_3m = acp
        .evict_idle_sessions_at(now + Duration::from_secs(180))
        .await;
    assert_eq!(evicted_at_3m, 0);
    assert!(acp.sessions.lock().await.contains_key(&captain_id));

    // Past 30 minutes while Idle with 0 children, it can finally be evicted cleanly.
    let evicted_at_31m = acp
        .evict_idle_sessions_at(now + Duration::from_secs(1860))
        .await;
    assert_eq!(evicted_at_31m, 1);
    assert!(!acp.sessions.lock().await.contains_key(&captain_id));
}
