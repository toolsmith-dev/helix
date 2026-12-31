use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::captain::{
    count_active_captain_children, CaptainChildEventKind, CaptainPendingChildEvent, CaptainState,
    WakeupGateDecision,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{SESSION_KIND_CAPTAIN, SESSION_KIND_STANDARD};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, CachedAcpSession};
use helix_core::ui_preferences::UiSettings;

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-loop-guard".to_string(),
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

fn make_active_turn_entry() -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: 0,
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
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

    fn prompt_count(&self) -> usize {
        self.prompts_received.lock().unwrap().len()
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
                    "sessionId": "acp-loop-guard",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "RAW_INTERNAL_SCRATCHPAD" }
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

struct Fixture {
    captain_id: String,
    transport: Arc<MockWakeupTransport>,
    sink: Arc<RecordingSink>,
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

async fn setup_captain_fixture(
    db: &Db,
    acp: &Arc<AcpSessionManager>,
    title: &str,
) -> Fixture {
    let agent = service::create_agent_connection(
        db,
        format!("{title} Agent"),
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

    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        captain.id.clone(),
        make_cached_session(Arc::clone(&transport) as Arc<dyn Transport>, &agent.id, "/tmp"),
    );
    let (sink, events) = RecordingSink::new();
    Fixture {
        captain_id: captain.id,
        transport,
        sink,
        events,
    }
}

async fn enqueue_wave(
    db: &Db,
    acp: &Arc<AcpSessionManager>,
    fixture: &Fixture,
    wave: usize,
) {
    acp.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(acp),
        Some(Arc::clone(&fixture.sink) as Arc<dyn EventSink>),
        CaptainPendingChildEvent {
            captain_session_id: fixture.captain_id.clone(),
            child_session_id: format!("child-{wave}"),
            child_title: format!("Worker {wave}"),
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::TurnCompleted,
            summary: Some(format!("Wave {wave}")),
            timestamp: Utc::now().to_rfc3339(),
            requeue_on_loop_guard: false,
        },
    );
}

const WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(15);
/// Short grace after a settled negative condition (e.g. a dropped paused event)
/// to catch an erroneous follow-up wakeup without relying on a long fixed sleep.
const NEGATIVE_GRACE: Duration = Duration::from_millis(100);

async fn wait_for_prompts(transport: &MockWakeupTransport, expected: usize) {
    let deadline = tokio::time::Instant::now() + WAIT_TIMEOUT;
    loop {
        if transport.prompt_count() >= expected {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
    panic!(
        "timed out waiting for {expected} wakeup prompt(s); got {}",
        transport.prompt_count()
    );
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

async fn wait_for_live_state(
    db: &Db,
    acp: &Arc<AcpSessionManager>,
    captain_id: &str,
    label: &str,
    mut predicate: impl FnMut(&helix_core::captain::CaptainLiveState) -> bool,
) -> helix_core::captain::CaptainLiveState {
    let deadline = tokio::time::Instant::now() + WAIT_TIMEOUT;
    loop {
        let live = service::get_captain_live_state(db, acp, captain_id.to_string())
            .await
            .expect("captain live state");
        if predicate(&live) {
            return live;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {label}; last live state: {live:?}");
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

async fn wait_for_loop_guard_paused_event(fixture: &Fixture) {
    wait_until("captain-status loopGuardPaused=true event", || {
        fixture.events.lock().unwrap().iter().any(|(name, payload)| {
            name == "captain-status" && payload["loopGuardPaused"] == json!(true)
        })
    })
    .await;
}

#[tokio::test]
async fn loop_guard_settings_persist_clamp_and_apply_to_manager() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = AcpSessionManager::default();
    assert_eq!(
        acp.captain_manager.max_consecutive_autonomous_wakeups(),
        10
    );
    assert_eq!(UiSettings::default().max_consecutive_autonomous_wakeups, 10);

    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // Out-of-range high values clamp to the backend max and apply live.
    let oversized = UiSettings {
        max_consecutive_autonomous_wakeups: 5000,
        ..Default::default()
    };
    let saved = service::update_ui_settings_with_captain(&db, &acp, oversized, Some(&sink_dyn))
        .await
        .expect("save oversized settings");
    assert_eq!(saved.max_consecutive_autonomous_wakeups, 1000);
    assert_eq!(
        service::get_ui_settings(&db)
            .await
            .max_consecutive_autonomous_wakeups,
        1000
    );
    assert_eq!(
        acp.captain_manager.max_consecutive_autonomous_wakeups(),
        1000
    );

    let emitted = events.lock().unwrap();
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0].0, "ui-preferences-updated");
    assert_eq!(
        emitted[0].1["settings"]["maxConsecutiveAutonomousWakeups"],
        json!(1000)
    );
    drop(emitted);

    // Valid value persists and applies live.
    let mut settings = service::get_ui_settings(&db).await;
    settings.max_consecutive_autonomous_wakeups = 25;
    let saved = service::update_ui_settings_with_captain(&db, &acp, settings, None)
        .await
        .expect("save valid settings");
    assert_eq!(saved.max_consecutive_autonomous_wakeups, 25);
    assert_eq!(
        acp.captain_manager.max_consecutive_autonomous_wakeups(),
        25
    );

    // A fresh manager loads the persisted value on startup.
    let fresh = AcpSessionManager::default();
    assert_eq!(
        fresh.captain_manager.max_consecutive_autonomous_wakeups(),
        10
    );
    service::load_captain_loop_guard_settings(&db, &fresh).await;
    assert_eq!(
        fresh.captain_manager.max_consecutive_autonomous_wakeups(),
        25
    );

    // 0 persists, applies, and disables the loop guard (unlimited).
    let mut settings = service::get_ui_settings(&db).await;
    settings.max_consecutive_autonomous_wakeups = 0;
    service::update_ui_settings_with_captain(&db, &acp, settings, None)
        .await
        .expect("save unlimited settings");
    assert_eq!(
        service::get_ui_settings(&db)
            .await
            .max_consecutive_autonomous_wakeups,
        0
    );
    assert_eq!(
        acp.captain_manager.max_consecutive_autonomous_wakeups(),
        0
    );
    for i in 0..50 {
        let decision = acp
            .captain_manager
            .try_begin_autonomous_wakeup("cap-unlimited", false);
        assert!(
            matches!(decision, WakeupGateDecision::Allowed { .. }),
            "unlimited wakeup {i} should be allowed, got {decision:?}"
        );
    }
    let live = acp.captain_manager.get_live_state("cap-unlimited", 0);
    assert!(!live.loop_guard_paused);
    assert_eq!(live.consecutive_wakeups, 50);
}

#[tokio::test]
async fn loop_guard_cap_trips_when_idle() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(2);

    let fixture = setup_captain_fixture(&db, &acp, "Captain Loop Guard Idle").await;

    // First two wakeups run normally and reach the cap.
    for wave in 1..=2 {
        enqueue_wave(&db, &acp, &fixture, wave).await;
        wait_for_prompts(&fixture.transport, wave).await;
    }

    // Third wave trips the idle loop guard; the guard alert/status are emitted
    // asynchronously by the wakeup flush task.
    enqueue_wave(&db, &acp, &fixture, 3).await;
    wait_for_live_state(&db, &acp, &fixture.captain_id, "loop guard trip", |live| {
        live.loop_guard_paused && live.state == CaptainState::AwaitingUser
    })
    .await;
    wait_for_loop_guard_paused_event(&fixture).await;
    assert_eq!(
        fixture.transport.prompt_count(),
        2,
        "idle runaway must stop at the configured cap"
    );

    // A fourth wave arrives while paused and is dropped without a wakeup turn.
    enqueue_wave(&db, &acp, &fixture, 4).await;
    wait_until("paused wakeup batch dropped", || {
        !acp.captain_manager.has_pending_wakeups(&fixture.captain_id)
    })
    .await;
    tokio::time::sleep(NEGATIVE_GRACE).await;
    assert_eq!(
        fixture.transport.prompt_count(),
        2,
        "dropped paused event must not run another wakeup turn"
    );

    let live = service::get_captain_live_state(&db, &acp, fixture.captain_id.clone())
        .await
        .expect("live state");
    assert!(live.loop_guard_paused);
    assert_eq!(live.state, CaptainState::AwaitingUser);
    assert_eq!(live.consecutive_wakeups, 2);

    let visible = service::list_messages_for_session_with_options(
        &db,
        fixture.captain_id.clone(),
        false,
    )
    .await
    .expect("visible messages");
    assert_eq!(visible.len(), 1);
    assert!(visible[0]
        .content
        .contains("paused after 2 consecutive wakeups"));
    let metadata: Value =
        serde_json::from_str(visible[0].metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(metadata["captainMessageKind"], json!("loop_guard"));
}

#[tokio::test]
async fn loop_guard_does_not_trip_with_active_child_workstream() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(2);

    let fixture = setup_captain_fixture(&db, &acp, "Captain Loop Guard Active Child").await;

    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Active Child".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(fixture.captain_id.clone()),
    )
    .await
    .expect("create child");
    acp.active_turns
        .lock()
        .unwrap()
        .insert(child.id.clone(), make_active_turn_entry());
    assert_eq!(
        count_active_captain_children(&db, &acp, &fixture.captain_id).await,
        1
    );

    for wave in 1..=4 {
        enqueue_wave(&db, &acp, &fixture, wave).await;
        wait_for_prompts(&fixture.transport, wave).await;
    }

    let live = wait_for_live_state(
        &db,
        &acp,
        &fixture.captain_id,
        "final active-child wakeup turn to settle",
        |live| {
            live.state == CaptainState::WaitingOnChildren
                && live.active_turn_kind.is_none()
                && live.active_child_count == 1
        },
    )
    .await;
    assert_eq!(
        fixture.transport.prompt_count(),
        4,
        "wakeups must continue while child work is active"
    );
    assert!(!live.loop_guard_paused);
    assert_eq!(live.state, CaptainState::WaitingOnChildren);
    assert_eq!(live.active_child_count, 1);
    assert_eq!(live.consecutive_wakeups, 0);

    let visible = service::list_messages_for_session_with_options(
        &db,
        fixture.captain_id.clone(),
        false,
    )
    .await
    .expect("visible messages");
    assert!(visible.is_empty());
}

#[tokio::test]
async fn loop_guard_does_not_trip_with_pending_child_wakeup_events() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(1);
    let (sink, _events) = RecordingSink::new();

    // Buffer an event without scheduling a flush (no ACP handle) so it stays pending.
    acp.captain_manager.enqueue_child_event_opt_flush(
        db.clone(),
        None,
        Some(sink as Arc<dyn EventSink>),
        CaptainPendingChildEvent {
            captain_session_id: "cap-pending".to_string(),
            child_session_id: "child-pending".to_string(),
            child_title: "Pending Worker".to_string(),
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::TurnCompleted,
            summary: Some("Pending event".to_string()),
            timestamp: Utc::now().to_rfc3339(),
            requeue_on_loop_guard: false,
        },
    );
    assert!(acp.captain_manager.has_pending_wakeups("cap-pending"));

    for _ in 0..5 {
        let decision = acp
            .captain_manager
            .try_begin_autonomous_wakeup("cap-pending", false);
        assert!(
            matches!(
                decision,
                WakeupGateDecision::Allowed {
                    consecutive_wakeups: 0
                }
            ),
            "pending events must reset/freeze the idle counter, got {decision:?}"
        );
    }
    let live = acp.captain_manager.get_live_state("cap-pending", 0);
    assert!(!live.loop_guard_paused);
    assert_eq!(live.consecutive_wakeups, 0);

    // Once events are cleared, the idle guard enforces the cap again.
    acp.captain_manager.clear_pending_wakeups("cap-pending");
    let first = acp
        .captain_manager
        .try_begin_autonomous_wakeup("cap-pending", false);
    assert!(matches!(
        first,
        WakeupGateDecision::Allowed {
            consecutive_wakeups: 1
        }
    ));
    let second = acp
        .captain_manager
        .try_begin_autonomous_wakeup("cap-pending", false);
    assert!(matches!(
        second,
        WakeupGateDecision::LoopGuardTripped { cap: 1 }
    ));
}

#[tokio::test]
async fn resume_captain_monitoring_resets_guard_and_rearms_child_wakeups() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    acp.captain_manager.set_max_consecutive_autonomous_wakeups(2);

    let fixture = setup_captain_fixture(&db, &acp, "Captain Loop Guard Resume").await;

    for wave in 1..=2 {
        enqueue_wave(&db, &acp, &fixture, wave).await;
        wait_for_prompts(&fixture.transport, wave).await;
    }
    enqueue_wave(&db, &acp, &fixture, 3).await;
    let paused = wait_for_live_state(&db, &acp, &fixture.captain_id, "loop guard trip", |live| {
        live.loop_guard_paused
    })
    .await;
    wait_for_loop_guard_paused_event(&fixture).await;
    assert_eq!(fixture.transport.prompt_count(), 2);
    assert!(paused.loop_guard_paused);

    // Events arriving while paused are dropped and must not run a wakeup turn.
    enqueue_wave(&db, &acp, &fixture, 4).await;
    wait_until("paused wakeup batch dropped", || {
        !acp.captain_manager.has_pending_wakeups(&fixture.captain_id)
    })
    .await;
    tokio::time::sleep(NEGATIVE_GRACE).await;
    assert_eq!(
        fixture.transport.prompt_count(),
        2,
        "dropped paused event must not run another wakeup turn"
    );

    let event_count_before_resume = fixture.events.lock().unwrap().len();
    let sink_dyn: Arc<dyn EventSink> = Arc::clone(&fixture.sink) as Arc<dyn EventSink>;
    let resumed = service::resume_captain_monitoring(
        Some(sink_dyn),
        &db,
        &acp,
        fixture.captain_id.clone(),
    )
    .await
    .expect("resume monitoring");
    assert!(!resumed.loop_guard_paused);
    assert_eq!(resumed.consecutive_wakeups, 0);
    assert_eq!(resumed.state, CaptainState::Idle);
    assert_eq!(resumed.summary, "");

    {
        let events = fixture.events.lock().unwrap();
        let resumed_status = events[event_count_before_resume..]
            .iter()
            .find(|(name, _)| name == "captain-status")
            .expect("resume must emit captain-status");
        assert_eq!(resumed_status.1["loopGuardPaused"], json!(false));
        assert_eq!(resumed_status.1["consecutiveWakeups"], json!(0));
        assert_eq!(resumed_status.1["state"], json!("idle"));
    }

    // Subsequent child events can immediately wake Captain again after resume.
    enqueue_wave(&db, &acp, &fixture, 5).await;
    wait_for_prompts(&fixture.transport, 3).await;
    let live_after = wait_for_live_state(
        &db,
        &acp,
        &fixture.captain_id,
        "post-resume wakeup turn to settle",
        |live| {
            live.state == CaptainState::Idle
                && !live.loop_guard_paused
                && live.consecutive_wakeups == 1
                && live.active_turn_kind.is_none()
        },
    )
    .await;
    assert!(!live_after.loop_guard_paused);
    assert_eq!(live_after.consecutive_wakeups, 1);

    // Resuming while child work is active restores WaitingOnChildren.
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Active Child".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(fixture.captain_id.clone()),
    )
    .await
    .expect("create active child");
    acp.active_turns
        .lock()
        .unwrap()
        .insert(child.id.clone(), make_active_turn_entry());
    for _ in 0..4 {
        let _ = acp
            .captain_manager
            .try_begin_autonomous_wakeup(&fixture.captain_id, false);
    }
    assert!(
        acp.captain_manager
            .get_live_state(&fixture.captain_id, 0)
            .loop_guard_paused
    );

    let resumed_with_child =
        service::resume_captain_monitoring(None, &db, &acp, fixture.captain_id.clone())
            .await
            .expect("resume with active child");
    assert!(!resumed_with_child.loop_guard_paused);
    assert_eq!(resumed_with_child.consecutive_wakeups, 0);
    assert_eq!(resumed_with_child.state, CaptainState::WaitingOnChildren);
    assert_eq!(
        resumed_with_child.summary,
        "Monitoring 1 active workstream"
    );
    assert_eq!(resumed_with_child.active_child_count, 1);
}
