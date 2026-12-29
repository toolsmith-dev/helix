use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::{save_app_control_config, AppControlConfig, AppControlManager};
use helix_core::captain_wakeups::{
    has_pending_wakeup, list_pending_captain_wakeups, process_due_captain_wakeups_tick,
    MAX_NORMAL_SESSION_ACTIVE_WAKEUPS,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    CAPTAIN_WAKEUP_STATUS_PENDING, CAPTAIN_WAKEUP_WAKE_ON_EXIT_0,
    CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED, SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER,
    SESSION_KIND_PLANNING, SESSION_KIND_STANDARD,
};
use helix_core::service::{self, AcpSessionManager, CachedAcpSession};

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
    let (_, body_part) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(body_part).expect("valid json-rpc response")
}

fn parse_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("tool text must be json")
}

fn parse_tool_data(resp: &Value) -> Value {
    let parsed = parse_tool_text(resp);
    assert_eq!(
        parsed["ok"],
        json!(true),
        "expected ok tool response, got: {}",
        parsed
    );
    parsed["data"].clone()
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-session-wakeup".to_string(),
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

struct MockSessionWakeupTransport {
    prompts_received: StdMutex<Vec<String>>,
    closed: AtomicBool,
}

impl MockSessionWakeupTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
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
impl Transport for MockSessionWakeupTransport {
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

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-session-wakeup",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Resumed task after wakeup." }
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

async fn enable_workspace_app_control(db: &helix_core::db::Db) {
    save_app_control_config(
        db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control + workspace actions");
}

#[cfg(target_os = "windows")]
fn cmd_check_file_exists(path: &std::path::Path) -> String {
    format!(
        "if (Test-Path '{}') {{ exit 0 }} else {{ exit 1 }}",
        path.to_string_lossy().replace('\'', "''")
    )
}

#[cfg(not(target_os = "windows"))]
fn cmd_check_file_exists(path: &std::path::Path) -> String {
    format!("test -f '{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

#[cfg(target_os = "windows")]
fn cmd_read_file(path: &std::path::Path) -> String {
    format!(
        "Get-Content -Raw '{}'",
        path.to_string_lossy().replace('\'', "''")
    )
}

#[cfg(not(target_os = "windows"))]
fn cmd_read_file(path: &std::path::Path) -> String {
    format!("cat '{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

#[cfg(target_os = "windows")]
fn cmd_print_pwd() -> &'static str {
    "(Get-Location).Path"
}

#[cfg(not(target_os = "windows"))]
fn cmd_print_pwd() -> &'static str {
    "pwd"
}

#[tokio::test]
async fn normal_session_conditional_wakeup_exit_0_and_output_changed_dispatches_prompt_at_zero_tokens_until_flip()
{
    let db = init_memory_db().await.expect("init db");
    enable_workspace_app_control(&db).await;

    let agent = service::create_agent_connection(
        &db,
        "Mock Agent".into(),
        "stdio".into(),
        "{}".into(),
        None,
    )
    .await
    .expect("create agent");

    let session = service::create_session(
        &db,
        None,
        "PR Watcher Session".into(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create normal session");

    let acp = Arc::new(AcpSessionManager::default());
    let transport = MockSessionWakeupTransport::new();
    {
        let mut sessions = acp.sessions.lock().await;
        sessions.insert(
            session.id.clone(),
            make_cached_session(transport.clone(), &agent.id, "."),
        );
    }

    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        manager,
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");

    // 1. Verify tools/list exposes app_schedule_wakeup, app_list_wakeups, app_cancel_wakeup to normal session
    let list_tools_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let tool_names: Vec<&str> = list_tools_resp["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"app_schedule_wakeup"));
    assert!(tool_names.contains(&"app_list_wakeups"));
    assert!(tool_names.contains(&"app_cancel_wakeup"));
    assert!(!tool_names.contains(&"captain_schedule_wakeup"));

    // 2. Schedule an exit_0 conditional wakeup waiting for a temp file to appear
    let tmp_dir = std::env::temp_dir().join(format!("helix-norm-wk-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let flag_file = tmp_dir.join("ci-green.flag");

    let sched_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 10,
                    "intervalSeconds": 10,
                    "reason": "Wait for CI flag file",
                    "dedupeKey": "ci-flag",
                    "checkCommand": cmd_check_file_exists(&flag_file),
                    "wakeOn": CAPTAIN_WAKEUP_WAKE_ON_EXIT_0,
                    "maxChecks": 5
                }
            }
        }),
    )
    .await;
    let sched_data = parse_tool_data(&sched_resp);
    let wk_id = sched_data["id"].as_str().unwrap().to_string();
    assert_eq!(sched_data["status"], json!(CAPTAIN_WAKEUP_STATUS_PENDING));
    assert_eq!(sched_data["initialCheck"]["matched"], json!(false));

    // 3. List wakeups via app_list_wakeups
    let listed_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "app_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    let listed_data = parse_tool_data(&listed_resp);
    assert_eq!(listed_data["count"], json!(1));
    assert_eq!(listed_data["wakeups"][0]["id"], json!(wk_id));

    // 4. First tick while condition is FALSE -> 0 LLM prompts, silently rescheduled
    let future_1 = Utc::now() + ChronoDuration::seconds(30);
    let claimed_1 = process_due_captain_wakeups_tick(&db, &acp, Some(&sink_dyn), future_1)
        .await
        .expect("tick 1");
    assert!(claimed_1.is_empty(), "should not wake while condition is false");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        transport.prompts_received.lock().unwrap().is_empty(),
        "0 LLM prompts expected while condition is unmatched"
    );

    // 5. Flip condition (create flag file) -> next tick fires and dispatches [Scheduled Wakeup] prompt
    std::fs::write(&flag_file, "ok").unwrap();
    let future_2 = future_1 + ChronoDuration::seconds(30);
    let claimed_2 = process_due_captain_wakeups_tick(&db, &acp, Some(&sink_dyn), future_2)
        .await
        .expect("tick 2");
    assert_eq!(claimed_2.len(), 1);

    // Wait briefly for the spawned send_prompt task to hit MockSessionWakeupTransport
    let mut received = Vec::new();
    for _ in 0..40 {
        received = transport.prompts_received.lock().unwrap().clone();
        if !received.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(received.len(), 1, "expected exactly 1 prompt after condition flipped");
    assert!(
        received[0].contains("[Scheduled Wakeup (ci-flag)]"),
        "expected [Scheduled Wakeup] header, got: {}",
        received[0]
    );
    assert!(
        received[0].contains("Wait for CI flag file"),
        "expected wakeup reason in prompt, got: {}",
        received[0]
    );

    // 6. Test output_changed conditional wakeup + cancel via app_cancel_wakeup
    let state_file = tmp_dir.join("pr-state.txt");
    std::fs::write(&state_file, "OPEN|PENDING").unwrap();

    let sched_out = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 10,
                    "intervalSeconds": 10,
                    "reason": "Watch PR state change",
                    "dedupeKey": "pr-state",
                    "checkCommand": cmd_read_file(&state_file),
                    "wakeOn": CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED,
                    "maxChecks": 5
                }
            }
        }),
    )
    .await;
    let out_data = parse_tool_data(&sched_out);
    assert!(out_data["lastCheckOutputHash"].as_str().is_some());

    // Unchanged output -> 0 wakes
    let t3 = future_2 + ChronoDuration::seconds(30);
    let c3 = process_due_captain_wakeups_tick(&db, &acp, Some(&sink_dyn), t3)
        .await
        .expect("tick 3");
    assert!(c3.is_empty());

    // Cancel via app_cancel_wakeup(dedupeKey)
    let cancel_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "app_cancel_wakeup",
                "arguments": { "dedupeKey": "pr-state" }
            }
        }),
    )
    .await;
    let cancel_data = parse_tool_data(&cancel_resp);
    assert_eq!(cancel_data["cancelledCount"], json!(1));
    assert!(list_pending_captain_wakeups(&db, &session.id)
        .await
        .unwrap()
        .is_empty());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn normal_session_rejects_child_state_changed_enforces_cap_defaults_check_cwd_and_cleans_up_on_delete()
{
    let db = init_memory_db().await.expect("init db");
    enable_workspace_app_control(&db).await;

    let tmp_root = std::env::temp_dir().join(format!("helix-norm-cwd-{}", uuid::Uuid::new_v4()));
    let project_dir = tmp_root.join("proj");
    let worktree_dir = tmp_root.join("wt");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&worktree_dir).unwrap();

    let project = service::create_project(
        &db,
        "Wakeup Project".into(),
        String::new(),
        String::new(),
        project_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Normal Session".into(),
        None,
    )
    .await
    .expect("create session");

    let acp = Arc::new(AcpSessionManager::default());
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start_with_acp(db.clone(), manager, Arc::downgrade(&acp), None)
        .await
        .expect("start mcp");

    // 1. Reject wakeOn: child_state_changed on non-Captain session
    let heartbeat_err = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 30,
                    "reason": "Try heartbeat",
                    "wakeOn": "child_state_changed"
                }
            }
        }),
    )
    .await;
    assert_eq!(heartbeat_err["result"]["isError"], json!(true));
    let hb_parsed = parse_tool_text(&heartbeat_err);
    assert!(
        hb_parsed["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("Captain"),
        "expected Captain-only error, got: {}",
        hb_parsed
    );

    // 2. checkCwd defaults to project working_dir when worktree_path is unset
    let cwd_proj_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Check project cwd",
                    "dedupeKey": "cwd-check",
                    "checkCommand": cmd_print_pwd(),
                    "wakeOn": "exit_0"
                }
            }
        }),
    )
    .await;
    let cwd_proj_data = parse_tool_data(&cwd_proj_resp);
    let stdout_proj = cwd_proj_data["initialCheck"]["stdoutPreview"]
        .as_str()
        .unwrap_or("");
    let canonical_proj = std::fs::canonicalize(&project_dir).unwrap_or(project_dir.clone());
    assert!(
        stdout_proj
            .to_ascii_lowercase()
            .contains(&project_dir.file_name().unwrap().to_string_lossy().to_ascii_lowercase())
            || stdout_proj
                .to_ascii_lowercase()
                .contains(&canonical_proj.to_string_lossy().to_ascii_lowercase()),
        "expected project_dir in stdout, got: {}",
        stdout_proj
    );

    // 3. When session has worktree_path, checkCwd defaults to worktree_path over project_dir
    sqlx::query("UPDATE sessions SET worktree_path = ? WHERE id = ?")
        .bind(worktree_dir.to_string_lossy().to_string())
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();
    let cwd_wt_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Check worktree cwd",
                    "dedupeKey": "cwd-check",
                    "checkCommand": cmd_print_pwd(),
                    "wakeOn": "exit_0"
                }
            }
        }),
    )
    .await;
    let cwd_wt_data = parse_tool_data(&cwd_wt_resp);
    let stdout_wt = cwd_wt_data["initialCheck"]["stdoutPreview"]
        .as_str()
        .unwrap_or("");
    assert!(
        stdout_wt
            .to_ascii_lowercase()
            .contains(&worktree_dir.file_name().unwrap().to_string_lossy().to_ascii_lowercase()),
        "expected worktree_dir in stdout, got: {}",
        stdout_wt
    );

    // 4. Enforce MAX_NORMAL_SESSION_ACTIVE_WAKEUPS (5) cap; already have 1 ("cwd-check"), add 4 more
    for idx in 2..=MAX_NORMAL_SESSION_ACTIVE_WAKEUPS {
        let resp = post_mcp(
            srv.port,
            srv.bearer_token(),
            Some(&session.id),
            json!({
                "jsonrpc": "2.0",
                "id": 10 + idx,
                "method": "tools/call",
                "params": {
                    "name": "app_schedule_wakeup",
                    "arguments": {
                        "delaySeconds": 120,
                        "reason": format!("Wakeup #{}", idx),
                        "dedupeKey": format!("wk-{}", idx)
                    }
                }
            }),
        )
        .await;
        let _ = parse_tool_data(&resp);
    }

    // 6th distinct wakeup should be rejected with a clear cap error
    let cap_err = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 120,
                    "reason": "Over cap wakeup",
                    "dedupeKey": "wk-over-cap"
                }
            }
        }),
    )
    .await;
    assert_eq!(cap_err["result"]["isError"], json!(true));
    let cap_parsed = parse_tool_text(&cap_err);
    assert!(
        cap_parsed["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains(&format!("maximum {}", MAX_NORMAL_SESSION_ACTIVE_WAKEUPS)),
        "expected max active wakeups error, got: {}",
        cap_parsed
    );

    // Replacing an existing dedupeKey at the cap still succeeds
    let replace_ok = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&session.id),
        json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 180,
                    "reason": "Replaced wakeup #2",
                    "dedupeKey": "wk-2"
                }
            }
        }),
    )
    .await;
    let _ = parse_tool_data(&replace_ok);

    // 5. Deleting the session cleans up all armed wakeups
    assert!(has_pending_wakeup(&db, &session.id).await.unwrap());
    service::delete_session(&db, &acp, session.id.clone())
        .await
        .expect("delete session");
    assert!(
        !has_pending_wakeup(&db, &session.id).await.unwrap(),
        "deleting session must leave no pending wakeups"
    );

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn captain_backward_compatibility_and_child_wakeup_suppresses_premature_captain_wake() {
    let db = init_memory_db().await.expect("init db");
    enable_workspace_app_control(&db).await;

    let captain = service::create_session(&db, None, "Captain".into(), None)
        .await
        .expect("create captain");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain.id)
        .execute(&db)
        .await
        .unwrap();

    let child = service::create_session(&db, None, "CI Watcher Child".into(), None)
        .await
        .expect("create child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        manager,
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp");

    // 1. Captain can still use captain_schedule_wakeup / captain_list_wakeups / captain_cancel_wakeup
    let cap_sched = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Captain heartbeat",
                    "dedupeKey": "cap-hb",
                    "wakeOn": "child_state_changed"
                }
            }
        }),
    )
    .await;
    let cap_data = parse_tool_data(&cap_sched);
    assert_eq!(cap_data["wakeOn"], json!("child_state_changed"));

    let cap_list = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "captain_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(parse_tool_data(&cap_list)["count"], json!(1));

    let cap_cancel = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "captain_cancel_wakeup",
                "arguments": { "dedupeKey": "cap-hb" }
            }
        }),
    )
    .await;
    assert_eq!(parse_tool_data(&cap_cancel)["cancelledCount"], json!(1));

    // 2. Child arms a wakeup via app_schedule_wakeup, then ends its turn -> Captain must NOT be prematurely woken
    let child_sched = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&child.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Wait for CI checks",
                    "dedupeKey": "child-ci"
                }
            }
        }),
    )
    .await;
    let _ = parse_tool_data(&child_sched);

    events.lock().unwrap().clear();
    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink_dyn),
            "prompt-update",
            &json!({ "type": "stop", "sessionId": child.id, "stopReason": "end_turn" }),
        )
        .await;

    let child_events_while_waiting: Vec<_> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|(ev, _)| ev == "captain-child-event")
        .cloned()
        .collect();
    assert!(
        child_events_while_waiting.is_empty(),
        "Captain must not be woken when child ends turn while waiting on an armed wakeup"
    );

    // 3. Once the child's wakeup is cancelled/cleared and the child finishes its turn, Captain IS notified
    let _ = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&child.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "app_cancel_wakeup",
                "arguments": { "dedupeKey": "child-ci" }
            }
        }),
    )
    .await;

    events.lock().unwrap().clear();
    acp.captain_manager
        .handle_hub_event(
            &db,
            &acp,
            Some(&sink_dyn),
            "prompt-update",
            &json!({ "type": "stop", "sessionId": child.id, "stopReason": "end_turn" }),
        )
        .await;

    let child_events_after_done: Vec<_> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|(ev, _)| ev == "captain-child-event")
        .cloned()
        .collect();
    assert_eq!(
        child_events_after_done.len(),
        1,
        "Captain should be notified once child finishes with no pending wakeups"
    );
}

async fn post_mcp_descriptor(desc: &Value, body: Value) -> Value {
    let url = desc["url"].as_str().expect("descriptor url");
    let auth = desc["headers"]
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|h| h["name"] == "Authorization")
                .and_then(|h| h["value"].as_str())
        })
        .expect("Authorization header");
    let client = reqwest::Client::new();
    let resp = client
        .post(url)
        .header("Authorization", auth)
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .expect("POST to MCP descriptor url");
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    resp.json::<Value>().await.expect("valid JSON-RPC response")
}

#[tokio::test]
async fn default_normal_session_receives_helix_wakeups_mcp_and_roundtrips_without_leaking_admin_tools()
{
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // Default config: app_control.enabled = false, workspace_actions_enabled = false
    let normal = service::create_session(&db, None, "Default Normal Session".into(), None)
        .await
        .expect("create normal session");

    let captain = service::create_session(&db, None, "Captain Thread".into(), None)
        .await
        .expect("create captain session");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain.id)
        .execute(&db)
        .await
        .unwrap();

    let child = service::create_session(&db, None, "Captain Child Workstream".into(), None)
        .await
        .expect("create child session");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // 1. Default normal session does NOT get helix-app, DOES get helix-wakeups
    let app_desc =
        service::resolve_app_control_mcp_descriptor(&db, &acp, &normal.id, Some(&sink_dyn), true)
            .await;
    assert!(
        app_desc.is_none(),
        "default normal session must not attach helix-app"
    );

    let desc =
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &normal.id, Some(&sink_dyn), true)
            .await
            .expect("default normal session must receive helix-wakeups descriptor");
    assert_eq!(desc["name"], "helix-wakeups");
    assert!(
        desc["url"]
            .as_str()
            .unwrap_or("")
            .contains(&format!("/mcp?session_id={}", normal.id)),
        "descriptor url must embed session_id: {:?}",
        desc["url"]
    );

    // Captain child workstream also receives helix-wakeups by default
    let child_desc =
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &child.id, Some(&sink_dyn), true)
            .await
            .expect("Captain child workstream must receive helix-wakeups descriptor");
    assert_eq!(child_desc["name"], "helix-wakeups");

    // 2. Initialize & tools/list on the normal-session MCP endpoint
    let init = post_mcp_descriptor(
        &desc,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-wakeups");

    let listed = post_mcp_descriptor(
        &desc,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let tools = listed["result"]["tools"]
        .as_array()
        .expect("tools array");
    let tool_names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        tool_names,
        vec![
            "app_schedule_wakeup",
            "app_list_wakeups",
            "app_cancel_wakeup"
        ],
        "helix-wakeups must expose exactly the 3 session wakeup tools"
    );
    assert!(!tool_names.contains(&"app_delete_sessions"));
    assert!(!tool_names.contains(&"app_update_backend_settings"));
    assert!(!tool_names.contains(&"captain_schedule_wakeup"));

    // 3. Attempting to invoke admin helix-app tools on helix-wakeups is rejected
    let admin_call = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "app_delete_sessions",
                "arguments": { "sessionIds": [normal.id] }
            }
        }),
    )
    .await;
    assert_eq!(admin_call["result"]["isError"], json!(true));
    assert_eq!(
        parse_tool_text(&admin_call)["error"]["code"],
        json!("UNKNOWN_TOOL")
    );

    // 4. wakeOn: "child_state_changed" remains rejected on non-Captain sessions
    let hb_call = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 30,
                    "reason": "illegal heartbeat on normal session",
                    "wakeOn": "child_state_changed"
                }
            }
        }),
    )
    .await;
    assert_eq!(hb_call["result"]["isError"], json!(true));

    // 5. Full round-trip: app_schedule_wakeup -> app_list_wakeups -> app_cancel_wakeup
    //    with sessionId inferred automatically from the MCP URL context
    let sched = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "app_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 45,
                    "reason": "Check PR CI status",
                    "dedupeKey": "normal-ci"
                }
            }
        }),
    )
    .await;
    let sched_data = parse_tool_data(&sched);
    let wakeup_id = sched_data["id"]
        .as_str()
        .expect("wakeup id")
        .to_string();
    assert!(!wakeup_id.is_empty());

    let list_resp = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "app_list_wakeups",
                "arguments": {}
            }
        }),
    )
    .await;
    let list_data = parse_tool_data(&list_resp);
    let wakeups = list_data["wakeups"].as_array().expect("wakeups array");
    assert_eq!(wakeups.len(), 1);
    assert_eq!(wakeups[0]["id"], json!(wakeup_id));
    assert_eq!(wakeups[0]["dedupeKey"], json!("normal-ci"));

    let db_wakeups = list_pending_captain_wakeups(&db, &normal.id)
        .await
        .expect("list pending wakeups from db");
    assert_eq!(db_wakeups.len(), 1);
    assert_eq!(db_wakeups[0].id, wakeup_id);
    assert_eq!(db_wakeups[0].session_id, normal.id);

    let cancel_resp = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "app_cancel_wakeup",
                "arguments": { "wakeupId": wakeup_id }
            }
        }),
    )
    .await;
    assert_eq!(parse_tool_data(&cancel_resp)["cancelledCount"], json!(1));

    let list_after = post_mcp_descriptor(
        &desc,
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "app_list_wakeups",
                "arguments": {}
            }
        }),
    )
    .await;
    assert_eq!(
        parse_tool_data(&list_after)["wakeups"]
            .as_array()
            .expect("wakeups array")
            .len(),
        0
    );
}

#[tokio::test]
async fn wakeups_mcp_descriptor_deduplication_and_session_kind_gating() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let normal = service::create_session(&db, None, "Normal".into(), None)
        .await
        .expect("create normal session");
    let captain = service::create_session(&db, None, "Captain".into(), None)
        .await
        .expect("create captain session");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain.id)
        .execute(&db)
        .await
        .unwrap();
    let planning = service::create_session(&db, None, "Planning".into(), None)
        .await
        .expect("create planning session");
    sqlx::query("UPDATE sessions SET session_kind = 'planning' WHERE id = ?")
        .bind(&planning.id)
        .execute(&db)
        .await
        .unwrap();

    // Captain sessions already expose app_*_wakeup + captain_*_wakeup on helix-app
    assert!(
        service::resolve_app_control_mcp_descriptor(&db, &acp, &captain.id, Some(&sink_dyn), true)
            .await
            .is_some()
    );
    assert!(
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &captain.id, Some(&sink_dyn), true)
            .await
            .is_none(),
        "Captain session must not receive duplicate helix-wakeups descriptor"
    );

    // Planning sessions only expose ask_user
    assert!(
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &planning.id, Some(&sink_dyn), true)
            .await
            .is_none(),
        "Planning session must not receive helix-wakeups descriptor"
    );

    // Normal session with App Control enabled (UI tools only, workspace_actions=false):
    // still needs helix-wakeups because helix-app does not expose workspace/wakeup tools yet.
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: false,
        },
    )
    .await
    .unwrap();
    assert!(
        service::resolve_app_control_mcp_descriptor(&db, &acp, &normal.id, Some(&sink_dyn), true)
            .await
            .is_some()
    );
    assert!(
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &normal.id, Some(&sink_dyn), true)
            .await
            .is_some(),
        "Normal session with UI-only App Control must still receive helix-wakeups"
    );

    // Normal session with App Control + Workspace Actions enabled:
    // helix-app already exposes app_*_wakeup, so helix-wakeups is omitted to avoid duplicates.
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();
    assert!(
        service::resolve_wakeups_mcp_descriptor(&db, &acp, &normal.id, Some(&sink_dyn), true)
            .await
            .is_none(),
        "Normal session with workspace_actions_enabled already gets wakeups on helix-app"
    );
}

#[test]
fn build_session_wakeups_guidance_gating_and_contents() {
    for kind in [SESSION_KIND_STANDARD, SESSION_KIND_HELPER] {
        let guidance = service::build_session_wakeups_guidance(kind, true);
        assert!(
            guidance.contains("[Helix 0-Token Wakeups]"),
            "expected wakeup guidance header for {kind}"
        );
        assert!(guidance.contains("app_schedule_wakeup"));
        assert!(guidance.contains("app_list_wakeups"));
        assert!(guidance.contains("app_cancel_wakeup"));
        assert!(guidance.contains("checkCommand"));
        assert!(guidance.contains("wakeOn"));
        assert!(guidance.contains("intervalSeconds"));
        assert!(guidance.contains("validate: true"));
        assert!(guidance.contains("0 LLM token cost"));
        assert!(guidance.contains("NEVER loop on built-in `schedule` timers or shell `sleep`"));
        #[cfg(target_os = "windows")]
        assert!(guidance.contains("Windows PowerShell"));
        #[cfg(not(target_os = "windows"))]
        assert!(guidance.contains("Unix `sh`"));

        assert!(
            service::build_session_wakeups_guidance(kind, false).is_empty(),
            "expected empty guidance when wakeups MCP is not attached for {kind}"
        );
    }

    assert!(
        service::build_session_wakeups_guidance(SESSION_KIND_CAPTAIN, true).is_empty(),
        "Captain sessions must not receive duplicate standard wakeups guidance"
    );
    assert!(
        service::build_session_wakeups_guidance(SESSION_KIND_PLANNING, true).is_empty(),
        "Planning sessions must not receive wakeups guidance"
    );
}

#[tokio::test]
async fn first_turn_context_injects_wakeup_guidance_once_for_standard_and_helper_only() {
    let db = init_memory_db().await.expect("init db");
    let agent = service::create_agent_connection(
        &db,
        "Mock Agent".into(),
        "stdio".into(),
        "{}".into(),
        None,
    )
    .await
    .expect("create agent");

    let acp = Arc::new(AcpSessionManager::default());
    let workdir = std::env::temp_dir().to_string_lossy().to_string();

    // Helper to seed a fresh session (`context_sent: false`) and send 2 turns
    async fn run_two_turns(
        db: &helix_core::db::Db,
        acp: &Arc<AcpSessionManager>,
        agent_id: &str,
        workdir: &str,
        kind: &str,
        wakeups_attached: bool,
    ) -> Vec<String> {
        let session = service::create_session_with_worker_and_kind(
            db,
            None,
            format!("Session {kind}"),
            Some(agent_id.to_string()),
            None,
            Some(kind.to_string()),
        )
        .await
        .expect("create session");

        let transport = MockSessionWakeupTransport::new();
        let mut cached = make_cached_session(transport.clone(), agent_id, workdir);
        cached.context_sent = false;
        acp.sessions.lock().await.insert(session.id.clone(), cached);
        acp.session_wakeups_mcp
            .lock()
            .unwrap()
            .insert(session.id.clone(), wakeups_attached);

        service::send_prompt(
            None,
            db,
            acp,
            session.id.clone(),
            "First turn message".to_string(),
            None,
        )
        .await
        .expect("first turn");
        service::send_prompt(
            None,
            db,
            acp,
            session.id.clone(),
            "Follow-up turn message".to_string(),
            None,
        )
        .await
        .expect("second turn");

        transport.prompts_received.lock().unwrap().clone()
    }

    // Standard session with wakeups attached: injected on turn 1 only
    let std_prompts =
        run_two_turns(&db, &acp, &agent.id, &workdir, SESSION_KIND_STANDARD, true).await;
    assert_eq!(std_prompts.len(), 2);
    assert!(
        std_prompts[0].contains("[Helix 0-Token Wakeups]"),
        "expected wakeup guidance on first turn of standard session"
    );
    assert!(
        !std_prompts[1].contains("[Helix 0-Token Wakeups]"),
        "wakeup guidance must not be repeated on follow-up turns"
    );

    // Helper session with wakeups attached: injected on turn 1 only
    let helper_prompts =
        run_two_turns(&db, &acp, &agent.id, &workdir, SESSION_KIND_HELPER, true).await;
    assert_eq!(helper_prompts.len(), 2);
    assert!(
        helper_prompts[0].contains("[Helix 0-Token Wakeups]"),
        "expected wakeup guidance on first turn of helper session"
    );
    assert!(
        !helper_prompts[1].contains("[Helix 0-Token Wakeups]"),
        "wakeup guidance must not be repeated on follow-up turns of helper session"
    );

    // Standard session without wakeups attached: omitted
    let no_mcp_prompts =
        run_two_turns(&db, &acp, &agent.id, &workdir, SESSION_KIND_STANDARD, false).await;
    assert_eq!(no_mcp_prompts.len(), 2);
    assert!(!no_mcp_prompts[0].contains("[Helix 0-Token Wakeups]"));

    // Captain session: omitted (uses captain_schedule_wakeup in <captain_mode>;
    // Captain may also receive an internal tool-only reminder turn when mock replies with plain text)
    let captain_prompts =
        run_two_turns(&db, &acp, &agent.id, &workdir, SESSION_KIND_CAPTAIN, true).await;
    assert!(captain_prompts.len() >= 2);
    assert!(
        captain_prompts
            .iter()
            .all(|p| !p.contains("[Helix 0-Token Wakeups]")),
        "Captain session must not receive duplicate standard wakeups guidance"
    );
    assert!(captain_prompts[0].contains("captain_schedule_wakeup"));

    // Planning session: omitted
    let planning_prompts =
        run_two_turns(&db, &acp, &agent.id, &workdir, SESSION_KIND_PLANNING, true).await;
    assert_eq!(planning_prompts.len(), 2);
    assert!(!planning_prompts[0].contains("[Helix 0-Token Wakeups]"));

    // Remote-transport agent (e.g. websocket): omitted just like terminal_context/skills_catalog_context
    let remote_agent = service::create_agent_connection(
        &db,
        "Mock Remote WS Agent".into(),
        "websocket".into(),
        json!({ "url": "ws://127.0.0.1:9999/acp" }).to_string(),
        None,
    )
    .await
    .expect("create remote agent");
    let remote_prompts = run_two_turns(
        &db,
        &acp,
        &remote_agent.id,
        &workdir,
        SESSION_KIND_STANDARD,
        true,
    )
    .await;
    assert_eq!(remote_prompts.len(), 2);
    assert!(
        !remote_prompts[0].contains("[Helix 0-Token Wakeups]"),
        "remote-transport agents must not receive local-host wakeup preamble"
    );
}
