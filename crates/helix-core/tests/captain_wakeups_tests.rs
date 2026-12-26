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
    MAX_WAKEUP_DEDUPE_KEY_CHARS, MAX_WAKEUP_DELAY_SECONDS, MAX_WAKEUP_FIRES,
    MAX_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_REASON_CHARS, MIN_WAKEUP_DELAY_SECONDS,
    MIN_WAKEUP_INTERVAL_SECONDS,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    CAPTAIN_WAKEUP_STATUS_CANCELLED, CAPTAIN_WAKEUP_STATUS_FIRED, CAPTAIN_WAKEUP_STATUS_PENDING,
    SESSION_KIND_CAPTAIN,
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
