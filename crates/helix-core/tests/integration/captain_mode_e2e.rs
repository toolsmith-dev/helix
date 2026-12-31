use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::captain::{
    CaptainChildEventKind, CaptainPendingChildEvent, CaptainState, CaptainTurnKind,
};
use helix_core::connectors::{
    create_connector, upsert_thread_binding, ConnectorManager, ConnectorTestResult,
    CreateMessagingConnectorInput, MessagingConnector, OutboundMessage, OutboundSendResult,
    UpsertThreadBindingInput, BINDING_KIND_CAPTAIN,
};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink};
use helix_core::models::{
    MESSAGE_VISIBILITY_INTERNAL, MESSAGE_VISIBILITY_VISIBLE, SESSION_KIND_CAPTAIN,
};
use helix_core::service::{self, AcpSessionManager, CachedAcpSession, PendingPermission};

struct DualSink {
    hub: Arc<EventHub>,
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl DualSink {
    fn new() -> (Arc<Self>, Arc<EventHub>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let hub = Arc::new(EventHub::with_default_capacity());
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                hub: Arc::clone(&hub),
                events: Arc::clone(&events),
            }),
            hub,
            events,
        )
    }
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

const WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(20);
/// Short grace after a settled positive condition to catch unexpected extra output.
const SETTLE_GRACE: Duration = Duration::from_millis(100);

async fn wait_for_prompts(transport: &ScriptedCaptainTransport, expected: usize) {
    let deadline = tokio::time::Instant::now() + WAIT_TIMEOUT;
    loop {
        if transport.prompts_received.lock().unwrap().len() >= expected {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            let got = transport.prompts_received.lock().unwrap().len();
            panic!("timed out waiting for {expected} prompt(s); got {got}");
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

async fn wait_for_captain_state(
    db: &helix_core::db::Db,
    acp: &Arc<AcpSessionManager>,
    captain_id: &str,
    expected: CaptainState,
    label: &str,
) -> helix_core::captain::CaptainLiveState {
    let deadline = tokio::time::Instant::now() + WAIT_TIMEOUT;
    loop {
        let live = service::get_captain_live_state(db, acp, captain_id.to_string())
            .await
            .expect("captain live state");
        if live.state == expected {
            return live;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {label}; expected {expected:?}, last live state: {live:?}");
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

async fn wait_until(label: &str, mut condition: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT_TIMEOUT;
    loop {
        if condition() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {label}");
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

fn create_temp_git_repo(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-cap-e2e-{}-{}", prefix, uuid::Uuid::new_v4()));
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
    run(&["config", "user.email", "e2e@helix.local"]);
    run(&["config", "user.name", "Helix E2E"]);
    std::fs::write(dir.join("README.md"), format!("# {}\n", prefix)).unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-m", "initial commit"]);
    dir
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-e2e".to_string(),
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

type TurnScriptFn = Box<
    dyn Fn(usize, String, u16, String, String) -> std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send>>
        + Send
        + Sync,
>;

struct ScriptedCaptainTransport {
    prompts_received: StdMutex<Vec<String>>,
    turn_counter: AtomicUsize,
    closed: AtomicBool,
    mcp_port: u16,
    mcp_token: String,
    session_id: String,
    script: TurnScriptFn,
}

impl ScriptedCaptainTransport {
    fn new(
        mcp_port: u16,
        mcp_token: String,
        session_id: String,
        script: TurnScriptFn,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_counter: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            mcp_port,
            mcp_token,
            session_id,
            script,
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
impl Transport for ScriptedCaptainTransport {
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
        self.prompts_received.lock().unwrap().push(prompt_text.clone());
        let turn_num = self.turn_counter.fetch_add(1, Ordering::SeqCst);

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-e2e",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": format!("Internal thought on turn {}", turn_num) }
                    }
                }
            })
            .to_string(),
        );

        let raw_text = (self.script)(
            turn_num,
            prompt_text,
            self.mcp_port,
            self.mcp_token.clone(),
            self.session_id.clone(),
        )
        .await;

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-e2e",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": raw_text }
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

struct MockConnector {
    sent: Arc<StdMutex<Vec<OutboundMessage>>>,
    counter: AtomicUsize,
}

impl MockConnector {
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
impl MessagingConnector for MockConnector {
    fn connector_id(&self) -> &str {
        "e2e-tg"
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
            platform: "telegram".into(),
            bot_id: Some("b1".into()),
            bot_username: Some("helix_e2e_bot".into()),
            display_name: Some("Helix E2E Bot".into()),
            message: "ok".into(),
        })
    }
    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let n = self.counter.fetch_add(1, Ordering::SeqCst);
        self.sent.lock().unwrap().push(msg);
        Ok(OutboundSendResult {
            external_message_id: format!("tg-msg-{}", n),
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

/// Full end-to-end Workspace-Wide Captain lifecycle:
/// 1. User starts a Workspace-Wide Captain spanning two git repositories (one with no default agent).
/// 2. Captain delegates to 2 parallel worktree children via `app_create_session` (inheriting agent on Alpha)
///    and posts a clean update via `captain_post_message` with `relatedSessionIds`.
/// 3. Both children finish rapidly -> EventHub watcher coalesces into 1 `[Workspace Update]` wakeup.
/// 4. Captain calls `captain_ask_user` -> visible question + `pending_session_questions` + `AwaitingUser`.
/// 5. Visible user reply clears pending question.
#[tokio::test]
async fn e2e_workspace_captain_cross_project_worktrees_coalesced_wakeup_and_question() {
    let repo_alpha = create_temp_git_repo("alpha");
    let repo_beta = create_temp_git_repo("beta");

    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(60);

    let (dual_sink, hub, events) = DualSink::new();
    let sink_dyn: Arc<dyn EventSink> = dual_sink;

    acp.captain_manager
        .start_event_watcher(
            db.clone(),
            Arc::clone(&acp),
            hub.subscribe(),
            Some(Arc::clone(&sink_dyn)),
        )
        .await;

    let mcp = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp.app_control.clone(),
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");
    *acp.app_control_mcp.lock().await = Some(Arc::clone(&mcp));

    let agent = service::create_agent_connection(
        &db,
        "Captain E2E Agent".into(),
        "stdio".into(),
        r#"{"command":"echo"}"#.into(),
        None,
    )
    .await
    .expect("create agent");

    // Project Alpha has NO default_agent_connection_id (verifies Captain agent inheritance!)
    let proj_alpha = service::create_project(
        &db,
        "Alpha API".into(),
        String::new(),
        String::new(),
        repo_alpha.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create alpha");

    let proj_beta = service::create_project(
        &db,
        "Beta UI".into(),
        String::new(),
        String::new(),
        repo_beta.to_string_lossy().to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create beta");

    // Workspace-wide Captain (project_id = None)
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".into(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.into()),
    )
    .await
    .expect("create workspace captain");

    let spawned_ids = Arc::new(StdMutex::new(Vec::<String>::new()));
    let spawned_ids_script = Arc::clone(&spawned_ids);
    let alpha_id = proj_alpha.id.clone();
    let beta_id = proj_beta.id.clone();

    let transport = ScriptedCaptainTransport::new(
        mcp.port,
        mcp.bearer_token().to_string(),
        captain.id.clone(),
        Box::new(move |turn_num, _prompt, port, token, sid| {
            let spawned_ids_script = Arc::clone(&spawned_ids_script);
            let alpha_id = alpha_id.clone();
            let beta_id = beta_id.clone();
            Box::pin(async move {
                if turn_num == 0 {
                    let r1 = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 10,
                            "method": "tools/call",
                            "params": {
                                "name": "app_create_session",
                                "arguments": {
                                    "projectId": alpha_id,
                                    "title": "Alpha REST Endpoints",
                                    "useWorktree": true,
                                    "branchName": "feat/alpha-api"
                                }
                            }
                        }),
                    )
                    .await;
                    let p1: Value = serde_json::from_str(
                        r1["result"]["content"][0]["text"].as_str().unwrap(),
                    )
                    .unwrap();
                    let cid1 = p1["data"]["session"]["id"].as_str().unwrap().to_string();

                    let r2 = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 11,
                            "method": "tools/call",
                            "params": {
                                "name": "app_create_session",
                                "arguments": {
                                    "projectId": beta_id,
                                    "title": "Beta Dashboard UI",
                                    "useWorktree": true,
                                    "branchName": "feat/beta-ui"
                                }
                            }
                        }),
                    )
                    .await;
                    let p2: Value = serde_json::from_str(
                        r2["result"]["content"][0]["text"].as_str().unwrap(),
                    )
                    .unwrap();
                    let cid2 = p2["data"]["session"]["id"].as_str().unwrap().to_string();

                    spawned_ids_script.lock().unwrap().extend([cid1.clone(), cid2.clone()]);

                    let _ = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 12,
                            "method": "tools/call",
                            "params": {
                                "name": "captain_post_message",
                                "arguments": {
                                    "title": "Two Workstreams Kicked Off",
                                    "kind": "update",
                                    "content": "Spun up isolated worktrees for Alpha API and Beta UI.",
                                    "relatedSessionIds": [cid1, cid2]
                                }
                            }
                        }),
                    )
                    .await;
                    "RAW_TURN_0_SCRATCHPAD".to_string()
                } else {
                    // Autonomous wakeup turn: ask user for deploy confirmation
                    let _ = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 20,
                            "method": "tools/call",
                            "params": {
                                "name": "captain_ask_user",
                                "arguments": {
                                    "header": "Release Gate",
                                    "question": "Both workstreams passed checks. Ready to merge?",
                                    "options": [
                                        { "label": "Merge both", "description": "Merge Alpha and Beta PRs" },
                                        { "label": "Hold", "description": "Let me review diffs first" }
                                    ]
                                }
                            }
                        }),
                    )
                    .await;
                    "RAW_WAKEUP_SCRATCHPAD".to_string()
                }
            })
        }),
    );

    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    // User sends kickoff prompt
    let _ = service::create_message(
        &db,
        captain.id.clone(),
        "user".into(),
        "Coordinate Alpha API and Beta UI workstreams".into(),
        None,
    )
    .await
    .unwrap();

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "Coordinate Alpha API and Beta UI workstreams".into(),
        None,
    )
    .await
    .expect("send_prompt kickoff");

    // Verify Workspace-Wide prompt + natural prose/escalation instructions injected
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Workspace-Wide Captain"));
    assert!(prompts[0].contains("Stuck-child escalation"));

    // Verify both workstreams created with worktrees, parent_session_id, and inherited agent_connection_id
    let child_ids = spawned_ids.lock().unwrap().clone();
    assert_eq!(child_ids.len(), 2);
    let workstreams = service::list_captain_workstreams(&db, &acp, captain.id.clone())
        .await
        .expect("list workstreams");
    assert_eq!(workstreams.len(), 2);
    let alpha_ws = workstreams.iter().find(|w| w.session_id == child_ids[0]).unwrap();
    assert_eq!(alpha_ws.project_name.as_deref(), Some("Alpha API"));
    assert_eq!(alpha_ws.worktree_branch.as_deref(), Some("feat/alpha-api"));
    assert_eq!(
        alpha_ws.agent_connection_id.as_deref(),
        Some(agent.id.as_str()),
        "Child in project without default agent must inherit Captain's agent_connection_id"
    );
    assert!(PathBuf::from(alpha_ws.worktree_path.as_deref().unwrap()).exists());

    // Verify visible thread is clean and raw prompt-update deltas were suppressed (real flattened check!)
    let visible = service::list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    assert_eq!(visible.len(), 2);
    assert_eq!(visible[1].content, "Spun up isolated worktrees for Alpha API and Beta UI.");
    assert!(
        !events.lock().unwrap().iter().any(|(name, payload)| {
            name == "prompt-update"
                && matches!(
                    payload["type"].as_str(),
                    Some("delta" | "thoughtDelta" | "toolCall")
                )
        }),
        "Captain must suppress raw delta/thoughtDelta/toolCall prompt-update events"
    );

    // Simulate both children completing with visible assistant summaries -> coalesced wakeup
    let _ = service::create_message(
        &db,
        child_ids[0].clone(),
        "assistant".into(),
        "Alpha endpoints implemented and tested.".into(),
        None,
    )
    .await
    .unwrap();
    let _ = service::create_message(
        &db,
        child_ids[1].clone(),
        "assistant".into(),
        "Beta dashboard components built.".into(),
        None,
    )
    .await
    .unwrap();

    hub.emit(
        "prompt-update",
        json!({ "session_id": child_ids[0], "type": "stop", "stop_reason": "end_turn" }),
    );
    hub.emit(
        "prompt-update",
        json!({ "session_id": child_ids[1], "type": "stop", "stop_reason": "end_turn" }),
    );

    // Wait for the coalesced wakeup prompt, then for its turn to finalize after
    // `captain_ask_user` has persisted the pending question.
    wait_for_prompts(&transport, 2).await;
    let live = wait_for_captain_state(
        &db,
        &acp,
        &captain.id,
        CaptainState::AwaitingUser,
        "coalesced wakeup turn to finalize after captain_ask_user",
    )
    .await;
    tokio::time::sleep(SETTLE_GRACE).await;

    let prompts_after = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_after.len(), 2, "Both child stops must coalesce into 1 wakeup turn");
    assert!(prompts_after[1].contains("[Workspace Update]"));
    assert!(prompts_after[1].contains("Alpha endpoints implemented"));
    assert!(prompts_after[1].contains("Beta dashboard components built"));

    // Captain asked a question -> AwaitingUser + pending_session_questions populated
    assert_eq!(live.state, CaptainState::AwaitingUser);

    let visible_after = service::list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    assert_eq!(visible_after.len(), 3);
    assert_eq!(visible_after[2].role, "tool");
    assert_eq!(visible_after[2].visibility, MESSAGE_VISIBILITY_VISIBLE);

    // Internal log contains all hidden raw scratchpad + thoughts + wakeup prompt
    let all_msgs = service::list_messages_for_session_with_options(&db, captain.id.clone(), true)
        .await
        .unwrap();
    assert!(all_msgs.iter().any(|m| {
        m.visibility == MESSAGE_VISIBILITY_INTERNAL && m.content.contains("RAW_TURN_0_SCRATCHPAD")
    }));
    assert!(all_msgs.iter().any(|m| {
        m.visibility == MESSAGE_VISIBILITY_INTERNAL && m.content.contains("RAW_WAKEUP_SCRATCHPAD")
    }));

    let _ = std::fs::remove_dir_all(&repo_alpha);
    let _ = std::fs::remove_dir_all(&repo_beta);
}

/// Verifies:
/// - Mid-turn child event deferral (buffered while Captain is in-turn, flushed immediately on turn end).
/// - Forwarded child permissions preserve `AwaitingUser` across `get_captain_live_state` and `finalize_captain_status`,
///   and support both approval (`allow`) and denial (`deny`) from the Captain thread.
#[tokio::test]
async fn e2e_mid_turn_wakeup_deferral_and_forwarded_permission_allow_and_deny() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(30);

    let (dual_sink, _hub, events) = DualSink::new();
    let sink_dyn: Arc<dyn EventSink> = dual_sink;

    let mcp = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp.app_control.clone(),
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");
    *acp.app_control_mcp.lock().await = Some(Arc::clone(&mcp));

    let agent = service::create_agent_connection(
        &db,
        "Agent".into(),
        "stdio".into(),
        r#"{"command":"echo"}"#.into(),
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain Deferral".into(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.into()),
    )
    .await
    .unwrap();

    let child = service::create_session(&db, None, "Child Perm Worker".into(), Some(agent.id.clone()))
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(&captain.id)
        .bind("feat/perm-worker")
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // Register a pending permission on child BEFORE Captain finishes a turn
    let (tx_deny, rx_deny) = tokio::sync::oneshot::channel();
    let mut payload_deny = json!({
        "requestId": "perm-deny-1",
        "sessionId": child.id,
        "title": "Delete temp files",
        "toolName": "bash",
        "options": [
            { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
            { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
        ]
    });
    helix_core::captain::enrich_child_permission_payload(&db, &child.id, &mut payload_deny)
        .await
        .expect("enrich deny perm");
    acp.pending_permissions.lock().await.insert(
        "perm-deny-1".into(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".into(),
            event_payload: payload_deny,
            created_at: chrono::Utc::now(),
            tx: tx_deny,
        },
    );

    // Even before any Captain turn, get_captain_live_state must report AwaitingUser for pending child perm!
    let live_before = service::get_captain_live_state(&db, &acp, captain.id.clone())
        .await
        .unwrap();
    assert_eq!(
        live_before.state,
        CaptainState::AwaitingUser,
        "get_captain_live_state must reflect AwaitingUser when a child permission is pending"
    );

    // Scripted transport: Turn 0 signals it is in-flight, waits for the background
    // child event to be enqueued mid-turn, then sleeps 120ms so the 30ms debounce
    // timer fires and defers while the turn is active, and finally posts a message.
    // Turn 1 receives the deferred wakeup!
    let turn0_started = Arc::new(tokio::sync::Notify::new());
    let turn0_event_enqueued = Arc::new(tokio::sync::Notify::new());
    let turn0_started_script = Arc::clone(&turn0_started);
    let turn0_event_enqueued_script = Arc::clone(&turn0_event_enqueued);
    let transport = ScriptedCaptainTransport::new(
        mcp.port,
        mcp.bearer_token().to_string(),
        captain.id.clone(),
        Box::new(move |turn_num, _prompt, port, token, sid| {
            let turn0_started = Arc::clone(&turn0_started_script);
            let turn0_event_enqueued = Arc::clone(&turn0_event_enqueued_script);
            Box::pin(async move {
                if turn_num == 0 {
                    turn0_started.notify_one();
                    turn0_event_enqueued.notified().await;
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    let _ = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 31,
                            "method": "tools/call",
                            "params": {
                                "name": "captain_post_message",
                                "arguments": { "content": "Acked user turn while child pending perm." }
                            }
                        }),
                    )
                    .await;
                }
                format!("raw turn {}", turn_num)
            })
        }),
    );

    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    // Background task enqueues the child event as soon as Turn 0 is in-flight.
    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp);
    let sink_bg = Arc::clone(&sink_dyn);
    let cap_id_bg = captain.id.clone();
    let child_id_bg = child.id.clone();
    let turn0_started_bg = Arc::clone(&turn0_started);
    let turn0_event_enqueued_bg = Arc::clone(&turn0_event_enqueued);
    tokio::spawn(async move {
        turn0_started_bg.notified().await;
        acp_bg.captain_manager.enqueue_child_event(
            db_bg,
            Arc::downgrade(&acp_bg),
            Some(sink_bg),
            CaptainPendingChildEvent {
                captain_session_id: cap_id_bg,
                child_session_id: child_id_bg,
                child_title: "Child Perm Worker".into(),
                project_id: None,
                project_name: None,
                worktree_branch: Some("feat/perm-worker".into()),
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Mid-turn completion".into()),
                timestamp: chrono::Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        );
        turn0_event_enqueued_bg.notify_one();
    });

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "Check status".into(),
        None,
    )
    .await
    .expect("user prompt");

    // Wait for the deferred wakeup turn, then for it to finalize while the child
    // permission is still pending.
    wait_for_prompts(&transport, 2).await;
    let live_still_perm = wait_for_captain_state(
        &db,
        &acp,
        &captain.id,
        CaptainState::AwaitingUser,
        "deferred wakeup turn to finalize with pending child permission",
    )
    .await;
    tokio::time::sleep(SETTLE_GRACE).await;

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(
        prompts.len(),
        2,
        "Mid-turn child event must be deferred and flushed immediately after Captain turn ends"
    );
    assert!(prompts[1].contains("Mid-turn completion"));

    // After both turns, child permission is STILL pending -> finalize_captain_status preserved AwaitingUser!
    assert_eq!(live_still_perm.state, CaptainState::AwaitingUser);

    // Deny the forwarded child permission from Captain thread
    service::respond_permission_with_sink(
        Some(&sink_dyn),
        &db,
        &acp,
        "perm-deny-1".into(),
        Some("deny".into()),
        None,
    )
    .await
    .expect("deny child permission");
    assert_eq!(rx_deny.await.unwrap().as_deref(), Some("deny"));

    // Now test approval on a second permission
    let (tx_allow, rx_allow) = tokio::sync::oneshot::channel();
    let mut payload_allow = json!({
        "requestId": "perm-allow-2",
        "sessionId": child.id,
        "title": "Run cargo test",
        "toolName": "bash",
        "options": [
            { "optionId": "allow", "name": "Allow", "kind": "allow_once" }
        ]
    });
    helix_core::captain::enrich_child_permission_payload(&db, &child.id, &mut payload_allow)
        .await
        .expect("enrich allow perm");
    acp.pending_permissions.lock().await.insert(
        "perm-allow-2".into(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".into(),
            event_payload: payload_allow,
            created_at: chrono::Utc::now(),
            tx: tx_allow,
        },
    );

    service::respond_permission_with_sink(
        Some(&sink_dyn),
        &db,
        &acp,
        "perm-allow-2".into(),
        Some("allow".into()),
        None,
    )
    .await
    .expect("allow child permission");
    assert_eq!(rx_allow.await.unwrap().as_deref(), Some("allow"));

    // After resolving all permissions, Captain transitions cleanly back to Idle
    let live_final = service::get_captain_live_state(&db, &acp, captain.id.clone())
        .await
        .unwrap();
    assert_eq!(live_final.state, CaptainState::Idle);

    let resolved_events = events
        .lock()
        .unwrap()
        .iter()
        .filter(|(n, p)| n == "captain-child-event" && p["eventKind"] == json!("permission_resolved"))
        .count();
    assert_eq!(resolved_events, 2);
}

/// Verifies connector mirroring for Captain sessions:
/// - `captain_post_message` and `captain_ask_user` mirror cleanly to bound Telegram connector.
/// - Raw internal assistant text and autonomous wakeup silence NEVER leak to connectors.
/// - Forwarded child `acp-permission-request` mirrors to the parent Captain's connector chat.
#[tokio::test]
async fn e2e_connector_mirroring_for_captain_messages_and_child_permissions() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (dual_sink, hub, _events) = DualSink::new();
    let sink_dyn: Arc<dyn EventSink> = dual_sink;

    let mcp = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp.app_control.clone(),
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");
    *acp.app_control_mcp.lock().await = Some(Arc::clone(&mcp));

    let agent = service::create_agent_connection(
        &db,
        "Agent".into(),
        "stdio".into(),
        r#"{"command":"echo"}"#.into(),
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Connector Captain".into(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.into()),
    )
    .await
    .unwrap();

    let child = service::create_session(&db, None, "Child DB".into(), Some(agent.id.clone()))
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // Register mock Telegram connector + bind to Captain session
    let conn_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            name: "E2E Telegram".into(),
            platform: "telegram".into(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: "interactive".into(),
            mirror_desktop_updates: true,
            forward_all_notifications: false,
            config_json: json!({ "mode": "dispatcher" }).to_string(),
        },
    )
    .await
    .expect("create connector");
    let _ = upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: conn_rec.id.clone(),
            external_chat_id: "chat-cap-1".into(),
            external_thread_id: None,
            session_id: captain.id.clone(),
            binding_kind: Some(BINDING_KIND_CAPTAIN.into()),
        },
    )
    .await
    .expect("bind captain");

    let (mock_conn, sent_msgs) = MockConnector::new();
    let conn_mgr = Arc::new(ConnectorManager::new());
    conn_mgr
        .register_active_connector(&conn_rec.id, mock_conn)
        .await;
    conn_mgr
        .start_event_listener(db.clone(), hub.subscribe(), Some(Arc::clone(&sink_dyn)))
        .await;

    // 1. Captain calls captain_post_message + emits raw internal text on user turn
    let transport = ScriptedCaptainTransport::new(
        mcp.port,
        mcp.bearer_token().to_string(),
        captain.id.clone(),
        Box::new(|turn_num, _prompt, port, token, sid| {
            Box::pin(async move {
                if turn_num == 0 {
                    let _ = post_mcp(
                        port,
                        &token,
                        Some(&sid),
                        json!({
                            "jsonrpc": "2.0",
                            "id": 50,
                            "method": "tools/call",
                            "params": {
                                "name": "captain_post_message",
                                "arguments": {
                                    "title": "Build Green",
                                    "content": "All CI checks passed.",
                                    "kind": "milestone"
                                }
                            }
                        }),
                    )
                    .await;
                }
                "SECRET_RAW_INTERNAL_SCRATCHPAD".to_string()
            })
        }),
    );

    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "Status?".into(),
        None,
    )
    .await
    .expect("user prompt");

    // 2. Silent autonomous wakeup (must NOT send anything to connector)
    service::send_captain_turn(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "[Workspace Update] Routine progress".into(),
        None,
        CaptainTurnKind::AutonomousWakeup,
    )
    .await
    .expect("silent wakeup");

    // 3. Forwarded child permission request -> mirrored to Captain's Telegram chat!
    let mut perm_payload = json!({
        "requestId": "tg-perm-1",
        "sessionId": child.id,
        "title": "Run migration",
        "toolName": "bash",
        "options": [
            { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
            { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
        ]
    });
    helix_core::captain::enrich_child_permission_payload(&db, &child.id, &mut perm_payload)
        .await
        .expect("enrich perm");
    hub.emit("acp-permission-request", perm_payload);

    wait_until("connector mirroring to deliver message and forwarded permission", || {
        let sent = sent_msgs.lock().unwrap();
        sent.iter().any(|m| {
            m.text.contains("Build Green") && m.text.contains("All CI checks passed.")
        }) && sent
            .iter()
            .any(|m| m.text.contains("Run migration") || !m.buttons.is_empty())
    })
    .await;
    tokio::time::sleep(SETTLE_GRACE).await;

    let sent = sent_msgs.lock().unwrap().clone();
    assert!(
        sent.iter().any(|m| m.text.contains("Build Green") && m.text.contains("All CI checks passed.")),
        "Curated captain_post_message must be mirrored to connector, got: {:?}",
        sent.iter().map(|m| &m.text).collect::<Vec<_>>()
    );
    assert!(
        !sent.iter().any(|m| m.text.contains("SECRET_RAW_INTERNAL_SCRATCHPAD")),
        "Raw internal scratchpad must NEVER leak to connector"
    );
    assert!(
        sent.iter().any(|m| m.text.contains("Run migration") || !m.buttons.is_empty()),
        "Child permission request must be forwarded to parent Captain's connector chat"
    );
}
