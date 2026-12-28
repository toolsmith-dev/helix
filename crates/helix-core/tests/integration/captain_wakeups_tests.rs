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
use helix_core::app_control::mcp::{
    captain_tool_definitions, validate_tool_params, AppControlMcpServer,
};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{
    build_captain_live_workspace_state, build_captain_system_prompt, CaptainState,
    CaptainTurnKind, CAPTAIN_TOOL_NAMES,
};
use helix_core::captain_wakeups::{
    cancel_captain_wakeup_by_id, claim_due_captain_wakeups, get_captain_wakeup,
    list_pending_captain_wakeups, process_due_captain_wakeups_tick, schedule_captain_wakeup_at,
    schedule_captain_wakeup_at_with_check, ConditionalWakeupOptions,
    DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS, DEFAULT_WAKEUP_MAX_CHECKS, MAX_CHECK_OUTPUT_BYTES,
    MAX_WAKEUP_CHECK_COMMAND_CHARS, MAX_WAKEUP_CHECK_CWD_CHARS,
    MAX_WAKEUP_CHECK_TIMEOUT_SECONDS, MAX_WAKEUP_DEDUPE_KEY_CHARS, MAX_WAKEUP_DELAY_SECONDS,
    MAX_WAKEUP_FIRES, MAX_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_MAX_CHECKS, MAX_WAKEUP_REASON_CHARS,
    MIN_WAKEUP_DELAY_SECONDS, MIN_WAKEUP_INTERVAL_SECONDS,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    CAPTAIN_WAKEUP_STATUS_CANCELLED, CAPTAIN_WAKEUP_STATUS_FIRED, CAPTAIN_WAKEUP_STATUS_PENDING,
    CAPTAIN_WAKEUP_WAKE_ON_EXIT_0, CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO,
    CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED, SESSION_KIND_CAPTAIN,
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
    assert_eq!(parsed["ok"], json!(true), "expected ok tool response, got: {}", parsed);
    parsed["data"].clone()
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-cap-wakeup".to_string(),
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

struct MockWakeupTransport {
    prompts_received: StdMutex<Vec<String>>,
    closed: AtomicBool,
}

impl MockWakeupTransport {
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

        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-cap-wakeup",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Checked PR status on wakeup." }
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

#[tokio::test]
async fn mcp_wakeup_schedule_list_dedupe_cancel_and_session_isolation() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;
    let srv = AppControlMcpServer::start(db.clone(), manager, Some(Arc::clone(&sink_dyn)))
        .await
        .expect("start mcp");

    // Verify wakeup tools are registered in Captain tool constants & schemas
    for name in [
        "captain_schedule_wakeup",
        "captain_list_wakeups",
        "captain_cancel_wakeup",
    ] {
        assert!(
            CAPTAIN_TOOL_NAMES.contains(&name),
            "{} must be in CAPTAIN_TOOL_NAMES",
            name
        );
    }
    let defs = captain_tool_definitions();
    let def_names: Vec<&str> = defs
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["name"].as_str())
        .collect();
    assert!(def_names.contains(&"captain_schedule_wakeup"));
    assert!(def_names.contains(&"captain_list_wakeups"));
    assert!(def_names.contains(&"captain_cancel_wakeup"));

    // Create two Captain sessions and one regular (non-Captain) session
    let captain_a = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain A".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let captain_b = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain B".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let regular = service::create_session(&db, None, "Regular Worker".to_string(), None)
        .await
        .unwrap();

    // Non-Captain session must NOT see wakeup tools in tools/list
    let reg_list = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&regular.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let reg_tool_names: Vec<&str> = reg_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(!reg_tool_names.contains(&"captain_schedule_wakeup"));
    assert!(!reg_tool_names.contains(&"captain_list_wakeups"));
    assert!(!reg_tool_names.contains(&"captain_cancel_wakeup"));

    // Non-Captain session must be rejected if it tries to call wakeup tools directly
    for (idx, (tool, args)) in [
        (
            "captain_schedule_wakeup",
            json!({ "delaySeconds": 30, "reason": "Check CI" }),
        ),
        ("captain_list_wakeups", json!({})),
        ("captain_cancel_wakeup", json!({ "dedupeKey": "ci-pr-1" })),
    ]
    .iter()
    .enumerate()
    {
        let resp = post_mcp(
            srv.port,
            srv.bearer_token(),
            Some(&regular.id),
            json!({
                "jsonrpc": "2.0",
                "id": 10 + idx,
                "method": "tools/call",
                "params": { "name": tool, "arguments": args }
            }),
        )
        .await;
        assert_eq!(
            resp["result"]["isError"],
            json!(true),
            "non-Captain call to {} must return MCP tool error, got: {}",
            tool,
            resp
        );
        let err_payload = parse_tool_text(&resp);
        assert_eq!(err_payload["ok"], json!(false));
        assert_eq!(err_payload["error"]["code"], json!("PERMISSION_DENIED"));
    }

    // Captain session sees all three wakeup tools in tools/list
    let cap_list = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let cap_tool_names: Vec<&str> = cap_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(cap_tool_names.contains(&"captain_schedule_wakeup"));
    assert!(cap_tool_names.contains(&"captain_list_wakeups"));
    assert!(cap_tool_names.contains(&"captain_cancel_wakeup"));

    // Schedule a wakeup for Captain A with dedupeKey
    let sched_1 = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 120,
                    "reason": "Check PR #96 CI status",
                    "dedupeKey": "pr-96-ci"
                }
            }
        }),
    )
    .await;
    let sched_1_data = parse_tool_data(&sched_1);
    let w1_id = sched_1_data["id"].as_str().expect("w1 id").to_string();
    assert_eq!(sched_1_data["sessionId"], json!(captain_a.id));
    assert_eq!(sched_1_data["status"], json!(CAPTAIN_WAKEUP_STATUS_PENDING));
    assert_eq!(sched_1_data["dedupeKey"], json!("pr-96-ci"));
    assert_eq!(sched_1_data["reason"], json!("Check PR #96 CI status"));
    assert!(sched_1_data["fireAt"].as_str().is_some());

    // Schedule another wakeup for Captain A with the SAME dedupeKey -> replaces w1 atomically
    let sched_2 = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Check PR #96 CI status (updated)",
                    "dedupeKey": "pr-96-ci",
                    "intervalSeconds": 60,
                    "maxFires": 5
                }
            }
        }),
    )
    .await;
    let sched_2_data = parse_tool_data(&sched_2);
    let w2_id = sched_2_data["id"].as_str().expect("w2 id").to_string();
    assert_ne!(w1_id, w2_id);
    assert_eq!(sched_2_data["intervalSeconds"], json!(60));
    assert_eq!(sched_2_data["maxFires"], json!(5));

    // Old w1 must now be cancelled in DB
    let old_w1 = get_captain_wakeup(&db, &w1_id)
        .await
        .unwrap()
        .expect("w1 row");
    assert_eq!(old_w1.status, CAPTAIN_WAKEUP_STATUS_CANCELLED);

    // Schedule a second distinct wakeup for Captain A (no dedupeKey)
    let sched_3 = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 300,
                    "reason": "Check staging deployment"
                }
            }
        }),
    )
    .await;
    let w3_id = parse_tool_data(&sched_3)["id"]
        .as_str()
        .expect("w3 id")
        .to_string();

    // Schedule a wakeup for Captain B with the SAME dedupeKey "pr-96-ci"
    let sched_b = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_b.id),
        json!({
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 90,
                    "reason": "Captain B independent timer",
                    "dedupeKey": "pr-96-ci"
                }
            }
        }),
    )
    .await;
    let wb_id = parse_tool_data(&sched_b)["id"]
        .as_str()
        .expect("wb id")
        .to_string();

    // Captain A list returns only Captain A's 2 pending wakeups (w2 and w3)
    let list_a = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 24,
            "method": "tools/call",
            "params": { "name": "captain_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    let list_a_data = parse_tool_data(&list_a);
    assert_eq!(list_a_data["count"], json!(2));
    let a_ids: Vec<&str> = list_a_data["wakeups"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|w| w["id"].as_str())
        .collect();
    assert_eq!(a_ids, vec![w2_id.as_str(), w3_id.as_str()]);

    // Captain A CANNOT cancel Captain B's wakeup by wakeupId
    let cross_cancel = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 25,
            "method": "tools/call",
            "params": {
                "name": "captain_cancel_wakeup",
                "arguments": { "wakeupId": wb_id }
            }
        }),
    )
    .await;
    let cross_cancel_data = parse_tool_data(&cross_cancel);
    assert_eq!(cross_cancel_data["cancelledCount"], json!(0));
    let wb_row = get_captain_wakeup(&db, &wb_id).await.unwrap().unwrap();
    assert_eq!(wb_row.status, CAPTAIN_WAKEUP_STATUS_PENDING);

    // Captain A cancels its own wakeup by dedupeKey ("pr-96-ci") -> does NOT affect Captain B
    let cancel_by_key = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 26,
            "method": "tools/call",
            "params": {
                "name": "captain_cancel_wakeup",
                "arguments": { "dedupeKey": "pr-96-ci" }
            }
        }),
    )
    .await;
    let cancel_by_key_data = parse_tool_data(&cancel_by_key);
    assert_eq!(cancel_by_key_data["cancelledCount"], json!(1));
    assert_eq!(cancel_by_key_data["cancelled"][0]["id"], json!(w2_id));
    assert_eq!(
        get_captain_wakeup(&db, &wb_id).await.unwrap().unwrap().status,
        CAPTAIN_WAKEUP_STATUS_PENDING
    );

    // Captain A cancels w3 by wakeupId
    let cancel_by_id = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 27,
            "method": "tools/call",
            "params": {
                "name": "captain_cancel_wakeup",
                "arguments": { "wakeupId": w3_id }
            }
        }),
    )
    .await;
    assert_eq!(parse_tool_data(&cancel_by_id)["cancelledCount"], json!(1));

    // Captain A now has 0 pending wakeups; Captain B still has 1
    assert!(list_pending_captain_wakeups(&db, &captain_a.id)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        list_pending_captain_wakeups(&db, &captain_b.id)
            .await
            .unwrap()
            .len(),
        1
    );

    // Cancel Captain B's wakeup via helper used by RPC endpoint
    let cancelled_b = cancel_captain_wakeup_by_id(&db, &wb_id)
        .await
        .unwrap()
        .expect("cancelled wb");
    assert_eq!(cancelled_b.status, CAPTAIN_WAKEUP_STATUS_CANCELLED);
    assert!(cancel_captain_wakeup_by_id(&db, &wb_id)
        .await
        .unwrap()
        .is_none());

    // Verify captain-wakeups-updated events were emitted
    let evs = events.lock().unwrap();
    assert!(
        evs.iter()
            .any(|(name, p)| name == "captain-wakeups-updated" && p["sessionId"] == json!(captain_a.id)),
        "expected captain-wakeups-updated event for captain A"
    );
}

#[tokio::test]
async fn mcp_wakeup_parameter_validation_rejects_invalid_bounds() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db.clone(), manager, None)
        .await
        .expect("start mcp");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain Validation".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Direct validator checks
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": MIN_WAKEUP_DELAY_SECONDS - 1, "reason": "too soon" })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": MAX_WAKEUP_DELAY_SECONDS + 1, "reason": "too far" })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": 30, "reason": "   " })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": 30, "reason": "x".repeat(MAX_WAKEUP_REASON_CHARS + 1) })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "valid",
            "dedupeKey": "k".repeat(MAX_WAKEUP_DEDUPE_KEY_CHARS + 1)
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "valid",
            "intervalSeconds": MIN_WAKEUP_INTERVAL_SECONDS - 1
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "valid",
            "intervalSeconds": MAX_WAKEUP_INTERVAL_SECONDS + 1
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": 30, "reason": "valid", "maxFires": 0 })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({ "delaySeconds": 30, "reason": "valid", "maxFires": MAX_WAKEUP_FIRES + 1 })
    )
    .is_err());
    assert!(validate_tool_params("captain_cancel_wakeup", &json!({})).is_err());

    // End-to-end MCP call with out-of-bounds delaySeconds returns JSON-RPC error
    let resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": { "delaySeconds": 1, "reason": "Too short" }
            }
        }),
    )
    .await;
    assert_eq!(
        resp["result"]["isError"],
        json!(true),
        "expected invalid params MCP error, got: {}",
        resp
    );
    let err_payload = parse_tool_text(&resp);
    assert_eq!(err_payload["ok"], json!(false));
    assert_eq!(err_payload["error"]["code"], json!("INVALID_PARAMS"));

    // End-to-end MCP cancel without wakeupId or dedupeKey returns MCP tool error
    let cancel_err = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": {
                "name": "captain_cancel_wakeup",
                "arguments": {}
            }
        }),
    )
    .await;
    assert_eq!(
        cancel_err["result"]["isError"],
        json!(true),
        "expected error when cancelling without wakeupId or dedupeKey, got: {}",
        cancel_err
    );
    let cancel_err_payload = parse_tool_text(&cancel_err);
    assert_eq!(cancel_err_payload["ok"], json!(false));
    assert_eq!(cancel_err_payload["error"]["code"], json!("INVALID_PARAMS"));
}

#[tokio::test]
async fn due_wakeup_delivers_captain_event_batch_to_idle_and_queues_during_busy_turn() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);

    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let agent = service::create_agent_connection(
        &db,
        "Captain Wakeup Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Wakeup Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");

    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    // --- Part 1: Idle Captain receives [Captain Event Batch] when wakeup is due ---
    let t0 = Utc::now();
    let w1 = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Check PR #96 CI green".to_string(),
        Some("pr-96".to_string()),
        None,
        None,
    )
    .await
    .expect("schedule w1");

    // Before fire_at -> nothing claimed
    let early = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(5),
    )
    .await
    .unwrap();
    assert!(early.is_empty());

    // At fire_at -> claimed, marked fired, delivered via [Captain Event Batch]
    let due = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].wakeup.id, w1.id);
    assert_eq!(due[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert!(!due[0].rescheduled);

    // Wait for debounce + wakeup turn to complete (poll up to 5s to avoid CI timing flakes).
    // Note: `prompts_received` is populated at the start of `send_prompt`, before `end_turn` runs;
    // wait until `is_in_turn` is false so Part 1's `end_turn` cannot race with Part 2's `begin_turn`.
    for _ in 0..100 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        !acp.captain_manager.is_in_turn(&captain.id),
        "Part 1 wakeup turn must finish before Part 2 begins"
    );

    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert_eq!(
            prompts.len(),
            1,
            "idle Captain must receive exactly 1 wakeup prompt, got: {:?}; events: {:?}",
            *prompts,
            *events.lock().unwrap()
        );
        assert!(prompts[0].contains("[Workspace Update] Captain Event Batch"));
        assert!(prompts[0].contains("[scheduled_wakeup]"));
        assert!(prompts[0].contains(&format!("wakeupId={}", w1.id)));
        assert!(prompts[0].contains("Check PR #96 CI green"));
        assert!(prompts[0].contains("dedupeKey=pr-96"));
    }

    // Verify captain-wakeups-updated emitted on fire
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|(name, p)| name == "captain-wakeups-updated" && p["sessionId"] == json!(captain.id)));

    // --- Part 2: Busy Captain (user turn in progress) defers wakeup without colliding ---
    acp.captain_manager.begin_turn(
        &captain.id,
        "user-turn-1".to_string(),
        CaptainTurnKind::UserInitiated,
        0,
    );
    assert!(acp.captain_manager.is_in_turn(&captain.id));

    let t1 = t0 + ChronoDuration::seconds(20);
    let w2 = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        t1,
        t1 + ChronoDuration::seconds(10),
        "Verify auto-merge completed".to_string(),
        Some("auto-merge".to_string()),
        None,
        None,
    )
    .await
    .expect("schedule w2");

    let due_busy = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t1 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    assert_eq!(due_busy.len(), 1);
    assert_eq!(due_busy[0].wakeup.id, w2.id);

    // Wait past debounce — prompt must NOT fire while user turn is in progress
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert_eq!(
        transport.prompts_received.lock().unwrap().len(),
        1,
        "due wakeup must NOT collide with active user turn"
    );

    // Finish user turn and flush deferred wakeups -> queued wakeup fires immediately
    acp.captain_manager.end_turn(
        &captain.id,
        CaptainState::Idle,
        "Idle".to_string(),
        0,
    );
    acp.captain_manager.flush_deferred_wakeups_if_any(
        db.clone(),
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
        &captain.id,
    );

    for _ in 0..40 {
        if transport.prompts_received.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert_eq!(
            prompts.len(),
            2,
            "deferred wakeup must flush once user turn ends, got: {:?}; events: {:?}",
            *prompts,
            *events.lock().unwrap()
        );
        assert!(prompts[1].contains("[Workspace Update] Captain Event Batch"));
        assert!(prompts[1].contains(&format!("wakeupId={}", w2.id)));
        assert!(prompts[1].contains("Verify auto-merge completed"));
    }
}

#[tokio::test]
async fn recurring_wakeup_respects_max_fires_and_stops_cleanly() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Recurring Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(30),
        "Poll CI checks".to_string(),
        Some("ci-poll".to_string()),
        Some(30),
        Some(3),
    )
    .await
    .expect("schedule recurring");

    // Fire 1 at t0 + 30s -> rescheduled for t0 + 60s
    let c1 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(30))
        .await
        .unwrap();
    assert_eq!(c1.len(), 1);
    assert_eq!(c1[0].wakeup.id, w.id);
    assert_eq!(c1[0].wakeup.fire_count, 1);
    assert!(c1[0].rescheduled);
    assert_eq!(c1[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert_eq!(c1[0].wakeup.fire_at, t0 + ChronoDuration::seconds(60));
    assert_eq!(c1[0].wakeup.last_fired_at, Some(t0 + ChronoDuration::seconds(30)));

    // Before t0 + 60s -> not due yet
    let between = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(59))
        .await
        .unwrap();
    assert!(between.is_empty());

    // Fire 2 at t0 + 60s -> rescheduled for t0 + 90s
    let c2 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(60))
        .await
        .unwrap();
    assert_eq!(c2.len(), 1);
    assert_eq!(c2[0].wakeup.fire_count, 2);
    assert!(c2[0].rescheduled);
    assert_eq!(c2[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert_eq!(c2[0].wakeup.fire_at, t0 + ChronoDuration::seconds(90));

    // Fire 3 at t0 + 90s -> reaches max_fires (3), marked fired and NOT rescheduled
    let c3 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(90))
        .await
        .unwrap();
    assert_eq!(c3.len(), 1);
    assert_eq!(c3[0].wakeup.fire_count, 3);
    assert!(!c3[0].rescheduled);
    assert_eq!(c3[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);

    // Subsequent ticks must never fire it again
    let c4 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(180))
        .await
        .unwrap();
    assert!(c4.is_empty());

    assert!(list_pending_captain_wakeups(&db, &captain.id)
        .await
        .unwrap()
        .is_empty());
    let persisted = get_captain_wakeup(&db, &w.id).await.unwrap().unwrap();
    assert_eq!(persisted.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert_eq!(persisted.fire_count, 3);
}

#[tokio::test]
async fn workspace_state_renders_pending_wakeups_and_system_prompt_guides_usage() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "State Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // System prompt must instruct Captains to use captain_schedule_wakeup
    let prompt = build_captain_system_prompt(&captain, None);
    assert!(
        prompt.contains("captain_schedule_wakeup"),
        "Captain system prompt must document captain_schedule_wakeup"
    );
    assert!(
        prompt.contains("captain_list_wakeups") && prompt.contains("captain_cancel_wakeup"),
        "Captain system prompt must document list/cancel wakeup tools"
    );

    // When no pending wakeups exist, <workspace_state> omits "Pending wakeups:"
    let state_empty = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(
        !state_empty.contains("Pending wakeups:"),
        "workspace_state should omit Pending wakeups when none exist: {}",
        state_empty
    );

    // Schedule a recurring wakeup and verify it is rendered in <workspace_state>
    let now = Utc::now();
    let w = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        now,
        now + ChronoDuration::seconds(125),
        "Check PR #96\nCI and auto-merge".to_string(),
        Some("pr-96-ci".to_string()),
        Some(60),
        Some(4),
    )
    .await
    .unwrap();

    let state_with_wakeup = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(
        state_with_wakeup.contains("Pending wakeups:"),
        "workspace_state must include Pending wakeups section: {}",
        state_with_wakeup
    );
    assert!(state_with_wakeup.contains(&format!("id={}", w.id)));
    assert!(state_with_wakeup.contains("dedupeKey=pr-96-ci"));
    assert!(state_with_wakeup.contains("every=60s (fires=0/4)"));
    assert!(state_with_wakeup.contains("Check PR #96 CI and auto-merge"));

    // After cancelling, Pending wakeups section disappears again
    cancel_captain_wakeup_by_id(&db, &w.id).await.unwrap();
    let state_after_cancel = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(
        !state_after_cancel.contains("Pending wakeups:"),
        "workspace_state must omit Pending wakeups after cancellation: {}",
        state_after_cancel
    );
}

#[tokio::test]
async fn deleting_session_cascades_and_cleans_up_pending_wakeups() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Ephemeral Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let now = Utc::now();
    let w1 = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        now,
        now + ChronoDuration::seconds(60),
        "Timer 1".to_string(),
        Some("t1".to_string()),
        None,
        None,
    )
    .await
    .unwrap();
    let w2 = schedule_captain_wakeup_at(
        &db,
        &captain.id,
        now,
        now + ChronoDuration::seconds(120),
        "Timer 2".to_string(),
        None,
        Some(60),
        Some(2),
    )
    .await
    .unwrap();

    assert_eq!(
        list_pending_captain_wakeups(&db, &captain.id)
            .await
            .unwrap()
            .len(),
        2
    );

    // Delete the Captain session
    service::delete_session(&db, &acp, captain.id.clone())
        .await
        .expect("delete captain session");

    // Both wakeup rows must be deleted via ON DELETE CASCADE
    assert!(get_captain_wakeup(&db, &w1.id).await.unwrap().is_none());
    assert!(get_captain_wakeup(&db, &w2.id).await.unwrap().is_none());
    assert!(list_pending_captain_wakeups(&db, &captain.id)
        .await
        .unwrap()
        .is_empty());
}

fn cmd_exit_with_output(code: i32, stdout_msg: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("Write-Output '{}'; exit {}", stdout_msg, code)
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("printf '%s\\n' '{}'; exit {}", stdout_msg, code)
    }
}

fn cmd_read_file(path: &std::path::Path) -> String {
    let p = path.to_string_lossy();
    #[cfg(target_os = "windows")]
    {
        format!("Get-Content -Raw '{}'", p.replace('\'', "''"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("cat '{}'", p.replace('\'', "'\\''"))
    }
}

fn cmd_sleep_seconds(secs: u64) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("Start-Sleep -Seconds {}", secs)
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("sleep {}", secs)
    }
}

#[tokio::test]
async fn conditional_exit_0_and_exit_nonzero_silent_reschedule_and_match_delivery() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let agent = service::create_agent_connection(
        &db,
        "Conditional Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Conditional Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let t0 = Utc::now();

    // 1. Unmatched exit_0 -> silently reschedules with ZERO ACP calls
    let w_unmatched = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Wait for PR #106 merge".to_string(),
        Some("pr-106-unmatched".to_string()),
        Some(30),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(1, "still-open")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(5),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let tick1 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    assert!(tick1.is_empty(), "unmatched exit_0 must not fire wakeup");
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        transport.prompts_received.lock().unwrap().len(),
        0,
        "unmatched pre-check must deliver ZERO ACP prompts"
    );

    let persisted = get_captain_wakeup(&db, &w_unmatched.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert_eq!(persisted.check_count, 1);
    assert_eq!(persisted.fire_count, 0);
    assert_eq!(persisted.fire_at, t0 + ChronoDuration::seconds(40));

    // Cancel unmatched so it doesn't interfere with next checks
    cancel_captain_wakeup_by_id(&db, &w_unmatched.id).await.unwrap();

    // 2. Matched exit_0 -> fires ONCE and includes stdout + exitCode=0 in [Captain Event Batch]
    let w_matched_0 = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "PR #106 merged".to_string(),
        Some("pr-106-merged".to_string()),
        Some(30),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(0, "PR_MERGED_OK")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(10),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let tick2 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    assert_eq!(tick2.len(), 1);
    assert_eq!(tick2[0].wakeup.id, w_matched_0.id);
    assert_eq!(tick2[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert!(!tick2[0].rescheduled);
    let pre = tick2[0].pre_check.as_ref().expect("pre_check result");
    assert_eq!(pre.status, "matched");
    assert_eq!(pre.exit_code, Some(0));
    assert_eq!(pre.check_count, 1);
    assert!(pre.stdout.contains("PR_MERGED_OK"));

    for _ in 0..80 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].contains("[Workspace Update] Captain Event Batch"));
        assert!(prompts[0].contains("preCheck=matched"));
        assert!(prompts[0].contains("wakeOn=exit_0"));
        assert!(prompts[0].contains("checks=1/10"));
        assert!(prompts[0].contains("exitCode=0"));
        assert!(prompts[0].contains("PR_MERGED_OK"));
    }

    // 3. exit_nonzero: exit 0 stays silent, exit 2 fires once with exitCode=2
    let w_nz_silent = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(15),
        "Alert on health check failure".to_string(),
        Some("health-silent".to_string()),
        Some(20),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(0, "healthy")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO.to_string()),
            max_checks: Some(5),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();
    let tick3 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(15),
    )
    .await
    .unwrap();
    assert!(tick3.is_empty());
    assert_eq!(
        get_captain_wakeup(&db, &w_nz_silent.id)
            .await
            .unwrap()
            .unwrap()
            .check_count,
        1
    );
    cancel_captain_wakeup_by_id(&db, &w_nz_silent.id).await.unwrap();

    let w_nz_fail = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(20),
        "Alert on deploy failure".to_string(),
        Some("deploy-fail".to_string()),
        Some(20),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(2, "DEPLOY_BROKEN")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO.to_string()),
            max_checks: Some(5),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();
    let tick4 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(20),
    )
    .await
    .unwrap();
    assert_eq!(tick4.len(), 1);
    assert_eq!(tick4[0].wakeup.id, w_nz_fail.id);
    assert_eq!(tick4[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert_eq!(tick4[0].pre_check.as_ref().unwrap().exit_code, Some(2));

    for _ in 0..80 {
        if transport.prompts_received.lock().unwrap().len() >= 2
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    {
        let prompts = transport.prompts_received.lock().unwrap();
        assert_eq!(prompts.len(), 2);
        assert!(prompts[1].contains("preCheck=matched"));
        assert!(prompts[1].contains("wakeOn=exit_nonzero"));
        assert!(prompts[1].contains("exitCode=2"));
        assert!(prompts[1].contains("DEPLOY_BROKEN"));
    }
}

#[tokio::test]
async fn conditional_output_changed_records_baseline_then_fires_on_change() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "OutputChanged Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let tmp_path = std::env::temp_dir().join(format!(
        "helix-wakeup-output-changed-{}.txt",
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp_path, "state=pending").expect("write baseline");

    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Watch deploy status file".to_string(),
        Some("watch-status".to_string()),
        Some(15),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_read_file(&tmp_path)),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED.to_string()),
            max_checks: Some(10),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    // Check 1 (baseline): records last_check_output_hash and stays silent
    let c1 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    assert!(c1.is_empty(), "baseline check must remain silent");
    let row1 = get_captain_wakeup(&db, &w.id).await.unwrap().unwrap();
    assert_eq!(row1.check_count, 1);
    assert_eq!(row1.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert!(row1.last_check_output_hash.is_some());
    let baseline_hash = row1.last_check_output_hash.clone().unwrap();

    // Check 2 (unchanged): hash matches baseline -> stays silent
    let c2 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(25))
        .await
        .unwrap();
    assert!(c2.is_empty(), "unchanged output must remain silent");
    let row2 = get_captain_wakeup(&db, &w.id).await.unwrap().unwrap();
    assert_eq!(row2.check_count, 2);
    assert_eq!(row2.last_check_output_hash.as_deref(), Some(baseline_hash.as_str()));

    // Mutate file -> Check 3 detects change and fires once
    std::fs::write(&tmp_path, "state=deployed_v2").expect("write updated");
    let c3 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(40))
        .await
        .unwrap();
    let _ = std::fs::remove_file(&tmp_path);

    assert_eq!(c3.len(), 1);
    assert_eq!(c3[0].wakeup.id, w.id);
    assert_eq!(c3[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert_eq!(c3[0].wakeup.check_count, 3);
    let pre = c3[0].pre_check.as_ref().expect("pre_check");
    assert_eq!(pre.status, "matched");
    assert_eq!(pre.wake_on, CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED);
    assert_ne!(pre.output_hash, baseline_hash);
    assert!(pre.stdout.contains("state=deployed_v2"));
}

#[tokio::test]
async fn conditional_max_checks_exhausted_wakes_captain_cleanly() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);
    let agent = service::create_agent_connection(
        &db,
        "Exhaust Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Exhaust Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    // Omit intervalSeconds -> should infer delaySeconds (10s) for silent reschedule
    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Wait for flaky CI".to_string(),
        Some("flaky-ci".to_string()),
        None,
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(1, "ci-still-running")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(2),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    // Check 1 at t0 + 10s -> silent reschedule to t0 + 20s
    let tick1 = process_due_captain_wakeups_tick(&db, &acp, None, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    assert!(tick1.is_empty());
    let row1 = get_captain_wakeup(&db, &w.id).await.unwrap().unwrap();
    assert_eq!(row1.check_count, 1);
    assert_eq!(row1.fire_at, t0 + ChronoDuration::seconds(20));
    assert_eq!(transport.prompts_received.lock().unwrap().len(), 0);

    // Check 2 at t0 + 20s -> maxChecks (2) reached -> exhausted wakeup delivered
    let tick2 = process_due_captain_wakeups_tick(&db, &acp, None, t0 + ChronoDuration::seconds(20))
        .await
        .unwrap();
    assert_eq!(tick2.len(), 1);
    assert_eq!(tick2[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);
    assert!(!tick2[0].rescheduled);
    let pre = tick2[0].pre_check.as_ref().expect("pre_check");
    assert_eq!(pre.status, "exhausted");
    assert_eq!(pre.check_count, 2);
    assert_eq!(pre.max_checks, 2);

    for _ in 0..80 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let prompts = transport.prompts_received.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("preCheck=exhausted"));
    assert!(prompts[0].contains("checks=2/2"));
    assert!(prompts[0].contains("exitCode=1"));
    assert!(prompts[0].contains("ci-still-running"));
}

#[tokio::test]
async fn conditional_timeout_enforced_and_does_not_hang_scheduler() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Timeout Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let t0 = Utc::now();
    let _w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Bounded timeout test".to_string(),
        Some("timeout-test".to_string()),
        None,
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_sleep_seconds(15)),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(1),
            check_timeout_seconds: Some(1),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let started = std::time::Instant::now();
    let claimed = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    let elapsed = started.elapsed();

    assert!(
        elapsed < Duration::from_secs(6),
        "1s pre-check timeout must bound execution well below 15s sleep, took {:?}",
        elapsed
    );
    assert_eq!(claimed.len(), 1);
    let pre = claimed[0].pre_check.as_ref().expect("pre_check");
    assert!(pre.timed_out, "pre_check must record timed_out=true");
    assert_eq!(pre.status, "exhausted");
    assert!(pre
        .spawn_error
        .as_deref()
        .unwrap_or("")
        .contains("timed out"));
}

#[tokio::test]
async fn conditional_mcp_validation_workspace_state_and_prompt_guidance() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db.clone(), manager, None)
        .await
        .expect("start mcp");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Conditional MCP Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Validation rejects out-of-bounds or invalid conditional params
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Too long cmd",
            "checkCommand": "x".repeat(MAX_WAKEUP_CHECK_COMMAND_CHARS + 1)
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Bad wakeOn",
            "checkCommand": "echo hi",
            "wakeOn": "invalid_mode"
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "wakeOn without checkCommand",
            "wakeOn": "exit_0"
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "maxChecks too high",
            "checkCommand": "echo hi",
            "maxChecks": MAX_WAKEUP_MAX_CHECKS + 1
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "timeout too high",
            "checkCommand": "echo hi",
            "checkTimeoutSeconds": MAX_WAKEUP_CHECK_TIMEOUT_SECONDS + 1
        })
    )
    .is_err());

    // Schedule via MCP with checkCommand -> applies sensible defaults and returns new fields
    let sched = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 201,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 30,
                    "intervalSeconds": 30,
                    "reason": "Wait for PR #106 merge",
                    "dedupeKey": "pr-106",
                    "checkCommand": "gh pr view 106 --json state",
                    "validate": false
                }
            }
        }),
    )
    .await;
    let sched_data = parse_tool_data(&sched);
    assert_eq!(sched_data["checkCommand"], json!("gh pr view 106 --json state"));
    assert_eq!(sched_data["wakeOn"], json!(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0));
    assert_eq!(sched_data["checkCount"], json!(0));
    assert_eq!(sched_data["maxChecks"], json!(DEFAULT_WAKEUP_MAX_CHECKS));
    assert_eq!(
        sched_data["checkTimeoutSeconds"],
        json!(DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS)
    );

    // captain_list_wakeups returns the conditional fields in camelCase
    let list = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 202,
            "method": "tools/call",
            "params": { "name": "captain_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    let list_data = parse_tool_data(&list);
    assert_eq!(list_data["count"], json!(1));
    let item = &list_data["wakeups"][0];
    assert_eq!(item["checkCommand"], json!("gh pr view 106 --json state"));
    assert_eq!(item["wakeOn"], json!("exit_0"));
    assert_eq!(item["checkCount"], json!(0));
    assert_eq!(item["maxChecks"], json!(DEFAULT_WAKEUP_MAX_CHECKS));
    assert_eq!(
        item["checkTimeoutSeconds"],
        json!(DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS)
    );

    // <workspace_state> renders conditional status + checkCount/maxChecks
    let state = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(
        state.contains("conditional(wakeOn=exit_0, checks=0/60, cmd=\"gh pr view 106 --json state\")"),
        "workspace_state must render conditional wakeup details, got:\n{}",
        state
    );

    // Captain system prompt recommends checkCommand + wakeOn for zero-token polling
    let prompt = build_captain_system_prompt(&captain, None);
    assert!(prompt.contains("checkCommand"));
    assert!(prompt.contains("wakeOn"));
    assert!(prompt.contains("gh pr view"));
}

fn cmd_read_relative_marker_large_stdout_and_stderr(marker_filename: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!(
            "$m = (Get-Content -Raw '{}').Trim(); Write-Output ($m + ':' + ('A' * 3000)); [Console]::Error.WriteLine('STDERR_DIAGNOSTIC_LINE'); exit 0",
            marker_filename.replace('\'', "''")
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!(
            "m=$(cat '{}'); pad=$(awk 'BEGIN{{for(i=0;i<3000;i++)printf \"A\"}}'); printf '%s:%s\\n' \"$m\" \"$pad\"; printf 'STDERR_DIAGNOSTIC_LINE\\n' >&2; exit 0",
            marker_filename.replace('\'', "'\\''")
        )
    }
}

#[tokio::test]
async fn conditional_captures_stderr_truncates_large_output_and_respects_check_cwd() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-wakeup-cwd-test-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&tmp_dir).expect("create tmp dir");
    std::fs::write(tmp_dir.join("marker.txt"), "CWD_MARKER_OK").expect("write marker");

    let agent = service::create_agent_connection(
        &db,
        "Cwd Captain Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Cwd Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Verify checkCwd, stderr, and output truncation".to_string(),
        Some("cwd-trunc".to_string()),
        Some(30),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_read_relative_marker_large_stdout_and_stderr("marker.txt")),
            check_cwd: Some(tmp_dir.to_string_lossy().to_string()),
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(5),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let claimed = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    let _ = std::fs::remove_dir_all(&tmp_dir);

    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].wakeup.id, w.id);
    let pre = claimed[0].pre_check.as_ref().expect("pre_check");
    assert_eq!(pre.status, "matched");
    assert_eq!(pre.exit_code, Some(0));
    assert!(
        pre.stdout.contains("CWD_MARKER_OK"),
        "check_cwd must be used for relative file access, got stdout: {}",
        pre.stdout
    );
    assert!(
        pre.stdout.contains("… (truncated)"),
        "stdout exceeding 2 KB must be truncated, got len={}",
        pre.stdout.len()
    );
    assert!(
        pre.stdout.len() + pre.stderr.len() <= MAX_CHECK_OUTPUT_BYTES + 64,
        "combined stdout+stderr must stay bounded near MAX_CHECK_OUTPUT_BYTES, got {}",
        pre.stdout.len() + pre.stderr.len()
    );
    assert!(
        pre.stderr.contains("STDERR_DIAGNOSTIC_LINE"),
        "stderr must be captured, got: {:?}",
        pre.stderr
    );

    for _ in 0..80 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let prompts = transport.prompts_received.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Pre-check stdout:"));
    assert!(prompts[0].contains("CWD_MARKER_OK"));
    assert!(prompts[0].contains("Pre-check stderr:"));
    assert!(prompts[0].contains("STDERR_DIAGNOSTIC_LINE"));
}

#[tokio::test]
async fn conditional_output_changed_end_to_end_zero_acp_until_flip() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let agent = service::create_agent_connection(
        &db,
        "OutputChanged E2E Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "OutputChanged E2E Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let tmp_path = std::env::temp_dir().join(format!(
        "helix-wakeup-e2e-changed-{}.txt",
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp_path, "build=queued").expect("write initial");

    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Watch build status".to_string(),
        Some("build-status".to_string()),
        Some(15),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_read_file(&tmp_path)),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED.to_string()),
            max_checks: Some(10),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    // Tick 1 (baseline): silent, 0 ACP prompts, UI event emitted
    let t1 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(10),
    )
    .await
    .unwrap();
    assert!(t1.is_empty());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(transport.prompts_received.lock().unwrap().len(), 0);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|(name, p)| name == "captain-wakeups-updated" && p["sessionId"] == json!(captain.id)));

    // Tick 2 (unchanged): still silent, 0 ACP prompts
    let t2 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(25),
    )
    .await
    .unwrap();
    assert!(t2.is_empty());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(transport.prompts_received.lock().unwrap().len(), 0);
    assert_eq!(
        get_captain_wakeup(&db, &w.id).await.unwrap().unwrap().check_count,
        2
    );

    // Tick 3 (changed): fires once and wakes Captain via [Captain Event Batch]
    std::fs::write(&tmp_path, "build=passed_v42").expect("write changed");
    let t3 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        t0 + ChronoDuration::seconds(40),
    )
    .await
    .unwrap();
    let _ = std::fs::remove_file(&tmp_path);

    assert_eq!(t3.len(), 1);
    assert_eq!(t3[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);

    for _ in 0..80 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let prompts = transport.prompts_received.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("preCheck=matched"));
    assert!(prompts[0].contains("wakeOn=output_changed"));
    assert!(prompts[0].contains("checks=3/10"));
    assert!(prompts[0].contains("build=passed_v42"));
}

#[tokio::test]
async fn conditional_timeout_reschedules_for_exit_0_and_matches_for_exit_nonzero() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(40);

    let agent = service::create_agent_connection(
        &db,
        "Timeout Mode Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Timeout Mode Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );

    let t0 = Utc::now();

    // Case A: exit_0 + maxChecks=3 -> timeout silently reschedules with ZERO ACP calls
    let w_resched = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Timeout silent reschedule".to_string(),
        Some("timeout-resched".to_string()),
        Some(20),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_sleep_seconds(15)),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(3),
            check_timeout_seconds: Some(1),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let started_a = std::time::Instant::now();
    let tick_a = process_due_captain_wakeups_tick(&db, &acp, None, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    assert!(
        started_a.elapsed() < Duration::from_secs(6),
        "timeout must bound exit_0 check"
    );
    assert!(tick_a.is_empty(), "timed-out exit_0 with remaining checks must reschedule silently");
    let row_a = get_captain_wakeup(&db, &w_resched.id).await.unwrap().unwrap();
    assert_eq!(row_a.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert_eq!(row_a.check_count, 1);
    assert_eq!(row_a.fire_at, t0 + ChronoDuration::seconds(30));
    assert_eq!(transport.prompts_received.lock().unwrap().len(), 0);
    cancel_captain_wakeup_by_id(&db, &w_resched.id).await.unwrap();

    // Case B: exit_nonzero -> timeout matches immediately and wakes Captain with exit=timeout
    let w_match = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(15),
        "Alert when endpoint hangs".to_string(),
        Some("timeout-nonzero".to_string()),
        Some(20),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_sleep_seconds(15)),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO.to_string()),
            max_checks: Some(3),
            check_timeout_seconds: Some(1),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    let started_b = std::time::Instant::now();
    let tick_b = process_due_captain_wakeups_tick(&db, &acp, None, t0 + ChronoDuration::seconds(15))
        .await
        .unwrap();
    assert!(
        started_b.elapsed() < Duration::from_secs(6),
        "timeout must bound exit_nonzero check"
    );
    assert_eq!(tick_b.len(), 1);
    assert_eq!(tick_b[0].wakeup.id, w_match.id);
    let pre = tick_b[0].pre_check.as_ref().expect("pre_check");
    assert_eq!(pre.status, "matched");
    assert!(pre.timed_out);

    for _ in 0..80 {
        if !transport.prompts_received.lock().unwrap().is_empty()
            && !acp.captain_manager.is_in_turn(&captain.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let prompts = transport.prompts_received.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("preCheck=matched"));
    assert!(prompts[0].contains("wakeOn=exit_nonzero"));
    assert!(prompts[0].contains("exit=timeout"));
    assert!(prompts[0].contains("timed out after 1s"));
}

#[tokio::test]
async fn conditional_recurring_wakeup_reschedules_until_max_fires_reached() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Recurring Conditional Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let t0 = Utc::now();
    let w = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Recurring health signal".to_string(),
        Some("recur-cond".to_string()),
        Some(20),
        Some(2),
        ConditionalWakeupOptions {
            check_command: Some(cmd_exit_with_output(0, "SIGNAL_OK")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(10),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();

    // Fire 1 -> matched & rescheduled because max_fires=2 and check_count < max_checks
    let c1 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    assert_eq!(c1.len(), 1);
    assert_eq!(c1[0].wakeup.id, w.id);
    assert_eq!(c1[0].wakeup.fire_count, 1);
    assert_eq!(c1[0].wakeup.check_count, 1);
    assert!(c1[0].rescheduled);
    assert_eq!(c1[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_PENDING);
    assert_eq!(c1[0].wakeup.fire_at, t0 + ChronoDuration::seconds(30));

    // Fire 2 -> reaches max_fires=2, marked fired and NOT rescheduled
    let c2 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(30))
        .await
        .unwrap();
    assert_eq!(c2.len(), 1);
    assert_eq!(c2[0].wakeup.fire_count, 2);
    assert_eq!(c2[0].wakeup.check_count, 2);
    assert!(!c2[0].rescheduled);
    assert_eq!(c2[0].wakeup.status, CAPTAIN_WAKEUP_STATUS_FIRED);

    // Subsequent ticks do not fire again
    let c3 = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(60))
        .await
        .unwrap();
    assert!(c3.is_empty());
}

#[tokio::test]
async fn conditional_mcp_round_trip_all_fields_and_invalid_param_errors() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db.clone(), manager, None)
        .await
        .expect("start mcp");

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "MCP Conditional RoundTrip Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Direct validator lower/upper bounds & dependency checks
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "maxChecks zero",
            "checkCommand": "echo ok",
            "maxChecks": 0
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "timeout zero",
            "checkCommand": "echo ok",
            "checkTimeoutSeconds": 0
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "checkCwd too long",
            "checkCommand": "echo ok",
            "checkCwd": "d".repeat(MAX_WAKEUP_CHECK_CWD_CHARS + 1)
        })
    )
    .is_err());
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "checkCwd without checkCommand",
            "checkCwd": "/tmp"
        })
    )
    .is_err());

    // End-to-end MCP tools/call rejects invalid wakeOn with INVALID_PARAMS
    let bad_wake_on = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 301,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 30,
                    "reason": "Invalid wakeOn",
                    "checkCommand": "echo hi",
                    "wakeOn": "always"
                }
            }
        }),
    )
    .await;
    assert_eq!(bad_wake_on["result"]["isError"], json!(true));
    assert_eq!(
        parse_tool_text(&bad_wake_on)["error"]["code"],
        json!("INVALID_PARAMS")
    );

    // End-to-end MCP tools/call rejects maxChecks=0 with INVALID_PARAMS
    let bad_max_checks = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 302,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 30,
                    "reason": "Zero maxChecks",
                    "checkCommand": "echo hi",
                    "maxChecks": 0
                }
            }
        }),
    )
    .await;
    assert_eq!(bad_max_checks["result"]["isError"], json!(true));
    assert_eq!(
        parse_tool_text(&bad_max_checks)["error"]["code"],
        json!("INVALID_PARAMS")
    );

    // End-to-end round-trip with ALL explicit conditional fields
    let sched = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 303,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 45,
                    "intervalSeconds": 20,
                    "reason": "Watch release tag",
                    "dedupeKey": "release-tag",
                    "checkCommand": "git tag --list",
                    "checkCwd": "/tmp/repo",
                    "wakeOn": "output_changed",
                    "maxChecks": 12,
                    "checkTimeoutSeconds": 8,
                    "validate": false
                }
            }
        }),
    )
    .await;
    let sched_data = parse_tool_data(&sched);
    assert_eq!(sched_data["checkCommand"], json!("git tag --list"));
    assert_eq!(sched_data["checkCwd"], json!("/tmp/repo"));
    assert_eq!(
        sched_data["wakeOn"],
        json!(CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED)
    );
    assert_eq!(sched_data["checkCount"], json!(0));
    assert_eq!(sched_data["maxChecks"], json!(12));
    assert_eq!(sched_data["checkTimeoutSeconds"], json!(8));

    let list = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 304,
            "method": "tools/call",
            "params": { "name": "captain_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    let list_data = parse_tool_data(&list);
    assert_eq!(list_data["count"], json!(1));
    let item = &list_data["wakeups"][0];
    assert_eq!(item["checkCommand"], json!("git tag --list"));
    assert_eq!(item["checkCwd"], json!("/tmp/repo"));
    assert_eq!(item["wakeOn"], json!("output_changed"));
    assert_eq!(item["checkCount"], json!(0));
    assert_eq!(item["maxChecks"], json!(12));
    assert_eq!(item["checkTimeoutSeconds"], json!(8));
}

fn cmd_stderr_and_exit(exit_code: i32, stderr_text: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!(
            "[Console]::Error.WriteLine('{}'); exit {}",
            stderr_text.replace('\'', "''"),
            exit_code
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!(
            "printf '%s\\n' '{}' >&2; exit {}",
            stderr_text.replace('\'', "'\\''"),
            exit_code
        )
    }
}

#[tokio::test]
async fn conditional_mcp_dry_run_validation_persists_diagnostics_and_surfaces_in_workspace_state() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db.clone(), manager, None)
        .await
        .expect("start mcp");

    // Verify host-shell hint and validate property in captain_schedule_wakeup schema
    let defs = captain_tool_definitions();
    let sched_def = defs
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["name"] == "captain_schedule_wakeup")
        .expect("captain_schedule_wakeup schema");
    let check_cmd_desc = sched_def["inputSchema"]["properties"]["checkCommand"]["description"]
        .as_str()
        .expect("checkCommand description");
    if cfg!(windows) {
        assert!(
            check_cmd_desc.contains("powershell.exe"),
            "Windows schema must mention powershell.exe, got: {}",
            check_cmd_desc
        );
    } else {
        assert!(
            check_cmd_desc.contains("sh -c"),
            "Unix schema must mention sh -c, got: {}",
            check_cmd_desc
        );
    }
    assert_eq!(
        sched_def["inputSchema"]["properties"]["validate"]["type"],
        json!("boolean")
    );

    // Non-boolean validate is rejected by param validator
    assert!(validate_tool_params(
        "captain_schedule_wakeup",
        &json!({
            "delaySeconds": 30,
            "reason": "Bad validate type",
            "checkCommand": "echo ok",
            "validate": "yes"
        })
    )
    .is_err());

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "DryRun Validation Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // Case 1: Default validate=true with failing command & long stderr (>200 chars)
    let long_err = format!("SYNTAX_BOOM: {}", "E".repeat(240));
    let sched_fail = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 401,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "intervalSeconds": 30,
                    "reason": "Detect failing pre-check",
                    "dedupeKey": "dry-run-fail",
                    "checkCommand": cmd_stderr_and_exit(2, &long_err)
                }
            }
        }),
    )
    .await;
    let fail_data = parse_tool_data(&sched_fail);
    assert_eq!(fail_data["checkCount"], json!(0));
    assert_eq!(fail_data["lastCheckExitCode"], json!(2));
    let stored_stderr = fail_data["lastCheckStderr"]
        .as_str()
        .expect("lastCheckStderr must be populated");
    assert!(stored_stderr.starts_with("SYNTAX_BOOM:"));
    assert!(
        stored_stderr.chars().count() <= helix_core::captain_wakeups::MAX_WAKEUP_LAST_STDERR_CHARS,
        "lastCheckStderr must be truncated to <= {} chars, got {}",
        helix_core::captain_wakeups::MAX_WAKEUP_LAST_STDERR_CHARS,
        stored_stderr.chars().count()
    );
    assert!(stored_stderr.ends_with('…'));
    assert!(!stored_stderr.contains('\n') && !stored_stderr.contains('\r'));

    let initial_fail = &fail_data["initialCheck"];
    assert_eq!(initial_fail["exitCode"], json!(2));
    assert_eq!(initial_fail["timedOut"], json!(false));
    assert_eq!(initial_fail["matched"], json!(false));
    assert!(initial_fail["stderrPreview"]
        .as_str()
        .unwrap_or("")
        .contains("SYNTAX_BOOM:"));

    // <workspace_state> exposes lastExit and lastStderr
    let ws_state = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(
        ws_state.contains("lastExit=2"),
        "workspace_state must show lastExit=2, got:\n{}",
        ws_state
    );
    assert!(
        ws_state.contains("lastStderr=\"SYNTAX_BOOM:"),
        "workspace_state must show lastStderr, got:\n{}",
        ws_state
    );

    // captain_list_wakeups exposes lastCheckExitCode and lastCheckStderr
    let list_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 402,
            "method": "tools/call",
            "params": { "name": "captain_list_wakeups", "arguments": {} }
        }),
    )
    .await;
    let list_data = parse_tool_data(&list_resp);
    assert_eq!(list_data["wakeups"][0]["lastCheckExitCode"], json!(2));
    assert_eq!(list_data["wakeups"][0]["lastCheckStderr"], json!(stored_stderr));

    // Case 2: Default validate=true with passing exit_0 command -> matched=true, lastExit=0, no lastStderr
    let sched_ok = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 403,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Passing dry-run",
                    "dedupeKey": "dry-run-fail",
                    "checkCommand": cmd_exit_with_output(0, "DRY_RUN_OK")
                }
            }
        }),
    )
    .await;
    let ok_data = parse_tool_data(&sched_ok);
    assert_eq!(ok_data["checkCount"], json!(0));
    assert_eq!(ok_data["lastCheckExitCode"], json!(0));
    assert!(ok_data["lastCheckStderr"].is_null());
    assert_eq!(ok_data["initialCheck"]["exitCode"], json!(0));
    assert_eq!(ok_data["initialCheck"]["timedOut"], json!(false));
    assert_eq!(ok_data["initialCheck"]["matched"], json!(true));
    assert_eq!(ok_data["initialCheck"]["stdoutPreview"], json!("DRY_RUN_OK"));
    assert_eq!(ok_data["initialCheck"]["stderrPreview"], json!(""));

    let ws_ok = build_captain_live_workspace_state(&db, &captain, None).await;
    assert!(ws_ok.contains("lastExit=0"));
    assert!(!ws_ok.contains("lastStderr="));

    // Case 3: validate=false skips dry-run completely
    let sched_skip = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 404,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 60,
                    "reason": "Skip dry-run",
                    "dedupeKey": "dry-run-fail",
                    "checkCommand": cmd_stderr_and_exit(9, "SHOULD_NOT_RUN"),
                    "validate": false
                }
            }
        }),
    )
    .await;
    let skip_data = parse_tool_data(&sched_skip);
    assert!(skip_data.get("initialCheck").is_none());
    assert!(skip_data["lastCheckExitCode"].is_null());
    assert!(skip_data["lastCheckStderr"].is_null());
    cancel_captain_wakeup_by_id(&db, skip_data["id"].as_str().unwrap())
        .await
        .unwrap();

    // Case 4: output_changed seeds lastCheckOutputHash on dry-run so first due tick detects change
    let tmp_path = std::env::temp_dir().join(format!(
        "helix-wakeup-dryrun-hash-{}.txt",
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp_path, "state=v1").expect("write v1");

    let sched_oc = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 405,
            "method": "tools/call",
            "params": {
                "name": "captain_schedule_wakeup",
                "arguments": {
                    "delaySeconds": 10,
                    "intervalSeconds": 15,
                    "reason": "Watch file change after dry-run seed",
                    "dedupeKey": "dry-run-oc",
                    "checkCommand": cmd_read_file(&tmp_path),
                    "wakeOn": "output_changed",
                    "maxChecks": 5
                }
            }
        }),
    )
    .await;
    let oc_data = parse_tool_data(&sched_oc);
    assert_eq!(oc_data["initialCheck"]["matched"], json!(false));
    assert_eq!(oc_data["initialCheck"]["exitCode"], json!(0));
    assert!(
        oc_data["lastCheckOutputHash"].as_str().is_some(),
        "output_changed dry-run must seed lastCheckOutputHash"
    );
    let oc_id = oc_data["id"].as_str().unwrap().to_string();

    // Mutate file before first scheduled tick -> check 1 immediately matches!
    std::fs::write(&tmp_path, "state=v2").expect("write v2");
    let claimed = claim_due_captain_wakeups(&db, Utc::now() + ChronoDuration::seconds(30))
        .await
        .unwrap();
    let _ = std::fs::remove_file(&tmp_path);

    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].wakeup.id, oc_id);
    assert_eq!(claimed[0].wakeup.check_count, 1);
    assert_eq!(claimed[0].wakeup.last_check_exit_code, Some(0));
    assert_eq!(
        claimed[0].pre_check.as_ref().unwrap().status,
        "matched"
    );

    // Case 5: Subsequent silent pre-check tick updates last_check_exit_code & last_check_stderr
    let t0 = Utc::now();
    let w_sub = schedule_captain_wakeup_at_with_check(
        &db,
        &captain.id,
        t0,
        t0 + ChronoDuration::seconds(10),
        "Subsequent poll failure".to_string(),
        Some("subsequent-fail".to_string()),
        Some(20),
        None,
        ConditionalWakeupOptions {
            check_command: Some(cmd_stderr_and_exit(3, "POLL_STDERR_MSG")),
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
            max_checks: Some(3),
            check_timeout_seconds: Some(10),
            stale_after_seconds: None,
            cooldown_seconds: None,
        },
    )
    .await
    .unwrap();
    let sub_claimed = claim_due_captain_wakeups(&db, t0 + ChronoDuration::seconds(10))
        .await
        .unwrap();
    assert!(sub_claimed.is_empty(), "should silently reschedule");
    let updated_row = get_captain_wakeup(&db, &w_sub.id).await.unwrap().unwrap();
    assert_eq!(updated_row.check_count, 1);
    assert_eq!(updated_row.last_check_exit_code, Some(3));
    assert_eq!(
        updated_row.last_check_stderr.as_deref(),
        Some("POLL_STDERR_MSG")
    );
}

#[tokio::test]
async fn pr_watcher_ci_failure_guidance_present_in_prompt_and_tool_schema() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain PR Watcher Guidance".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain session");

    // 1. Captain system prompt includes concise PR-watching guidance & both host templates
    let prompt = build_captain_system_prompt(&captain, None);
    for needle in [
        "--json state",
        "--json state,mergeable,mergeStateStatus",
        "statusCheckRollup",
        "output_changed",
        "validate: true",
        "FAILURE",
        "CANCELLED",
        "TIMED_OUT",
        "ConvertFrom-Json",
        "failed=$f",
        "--jq '{state,mergeable,mergeStateStatus,failed:[.statusCheckRollup[]|select(.conclusion==\"FAILURE\" or .conclusion==\"CANCELLED\" or .conclusion==\"TIMED_OUT\")|.name]|sort}'",
    ] {
        assert!(
            prompt.contains(needle),
            "Captain system prompt must include `{}` for PR-watching CI failure guidance",
            needle
        );
    }

    // 2. captain_schedule_wakeup tool description and checkCommand description include PR guidance
    let defs = captain_tool_definitions();
    let sched_def = defs
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["name"] == "captain_schedule_wakeup")
        .expect("captain_schedule_wakeup schema");

    let tool_desc = sched_def["description"]
        .as_str()
        .expect("captain_schedule_wakeup description");
    for needle in [
        "--json state",
        "--json state,mergeable,mergeStateStatus",
        "statusCheckRollup",
        "FAILURE",
        "CANCELLED",
        "TIMED_OUT",
        "output_changed",
        "validate: true",
    ] {
        assert!(
            tool_desc.contains(needle),
            "captain_schedule_wakeup description must include `{}`, got: {}",
            needle,
            tool_desc
        );
    }

    let check_cmd_desc = sched_def["inputSchema"]["properties"]["checkCommand"]["description"]
        .as_str()
        .expect("checkCommand description");
    for needle in [
        "--json state",
        "--json state,mergeable,mergeStateStatus",
        "statusCheckRollup",
        "output_changed",
        "validate: true",
        "FAILURE",
        "CANCELLED",
        "TIMED_OUT",
    ] {
        assert!(
            check_cmd_desc.contains(needle),
            "checkCommand description must include `{}`, got: {}",
            needle,
            check_cmd_desc
        );
    }
    if cfg!(windows) {
        assert!(
            check_cmd_desc.contains("ConvertFrom-Json")
                && check_cmd_desc.contains("failed=$f")
                && check_cmd_desc.contains("double-quote stripping"),
            "Windows checkCommand description must include PowerShell PR-watching template and --jq warning, got: {}",
            check_cmd_desc
        );
    } else {
        assert!(
            check_cmd_desc.contains(
                "--jq '{state,mergeable,mergeStateStatus,failed:[.statusCheckRollup[]|select(.conclusion==\"FAILURE\" or .conclusion==\"CANCELLED\" or .conclusion==\"TIMED_OUT\")|.name]|sort}'"
            ),
            "Unix checkCommand description must include sh/bash --jq PR-watching template, got: {}",
            check_cmd_desc
        );
    }
}
