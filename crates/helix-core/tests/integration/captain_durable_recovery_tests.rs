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
    list_pending_captain_events, persist_pending_captain_event, replay_pending_captain_events,
    CaptainChildEventKind, CaptainPendingChildEvent, CAPTAIN_PENDING_EVENT_STATUS_ACKNOWLEDGED,
    CAPTAIN_PENDING_EVENT_STATUS_CLEARED, CAPTAIN_PENDING_EVENT_STATUS_DELIVERING,
    CAPTAIN_PENDING_EVENT_STATUS_PENDING,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::host_resources::HostResourceMetrics;
use helix_core::models::{SESSION_KIND_CAPTAIN, SESSION_KIND_STANDARD};
use helix_core::recovery::{
    dismiss_interrupted_sessions, list_interrupted_sessions,
    maybe_auto_resume_interrupted_sessions, reconcile_interrupted_sessions,
    resume_interrupted_sessions, CONTINUATION_NUDGE_PROMPT, DEFAULT_INTERRUPTED_ERROR,
    EVENT_INTERRUPTED_SESSIONS_UPDATED, MAX_AUTO_RESUME_INTERRUPTION_COUNT,
    SESSION_COMPLETION_STATE_INTERRUPTED, SESSION_COMPLETION_STATE_RUNNING,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, CachedAcpSession};
use helix_core::ui_preferences::UiSettings;
use helix_core::workstream_governor::{QueuedWorkstreamEntry, QueuedWorkstreamPayload};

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

    fn prompts(&self) -> Vec<String> {
        self.prompts_received.lock().unwrap().clone()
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
                    .map(|s| s.to_string())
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
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        let method = Self::extract_method(&request);
        if method == "session/prompt" {
            let prompt = Self::extract_prompt_text(&request);
            self.prompts_received.lock().unwrap().push(prompt);
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            })
            .to_string());
        }
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

async fn wait_for_wakeup_prompts(transport: &MockWakeupTransport, expected: usize) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if transport.prompts().len() >= expected {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for {} wakeup prompt(s); got {}",
                expected,
                transport.prompts().len()
            );
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_no_pending_captain_events(db: &Db, captain_session_id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let pending = list_pending_captain_events(db, Some(captain_session_id), false)
            .await
            .unwrap_or_default();
        if pending.is_empty() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for durable captain events to be acknowledged; still pending={}",
                pending.len()
            );
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-durable-recovery".to_string(),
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

async fn seed_agent_and_project(db: &Db) -> (String, String) {
    let agent = service::create_agent_connection(
        db,
        "Mock Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("seed agent");

    let project = service::create_project(
        db,
        "Helix Recovery".to_string(),
        String::new(),
        String::new(),
        "/nonexistent-durable-recovery-test-cwd".to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("seed project");

    (agent.id, project.id)
}

async fn seed_session(
    db: &Db,
    id: &str,
    title: &str,
    project_id: Option<&str>,
    agent_id: &str,
    parent_session_id: Option<&str>,
    session_kind: &str,
) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, parent_session_id, session_kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(project_id)
    .bind(title)
    .bind(agent_id)
    .bind(parent_session_id)
    .bind(session_kind)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .expect("seed session");
}

fn calm_metrics() -> HostResourceMetrics {
    const GIB: u64 = 1024 * 1024 * 1024;
    HostResourceMetrics::from_raw(15.0, 8, 32 * GIB, 8 * GIB, 24 * GIB)
}

#[tokio::test]
async fn durable_captain_events_persist_acknowledge_and_clear_on_stop() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-1",
        "Captain Main",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;
    seed_session(
        &db,
        "child-1",
        "Build API",
        Some(&project_id),
        &agent_id,
        Some("cap-1"),
        SESSION_KIND_STANDARD,
    )
    .await;

    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        "cap-1".to_string(),
        make_cached_session(transport.clone(), &agent_id, "/nonexistent-durable-recovery-test-cwd"),
    );

    // 1. Write-ahead enqueue persists row in SQLite immediately before debounce fires.
    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: "cap-1".to_string(),
                child_session_id: "child-1".to_string(),
                child_title: "Build API".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                worktree_branch: Some("feat/api".to_string()),
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Initial summary".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        )
        .await;

    // Coalescing a second pending event for the same (captain, child, kind) updates in place.
    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: "cap-1".to_string(),
                child_session_id: "child-1".to_string(),
                child_title: "Build API".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                worktree_branch: Some("feat/api".to_string()),
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Updated summary".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        )
        .await;

    let before_flush = list_pending_captain_events(&db, Some("cap-1"), false)
        .await
        .expect("list pending");
    assert_eq!(before_flush.len(), 1);
    assert_eq!(before_flush[0].status, CAPTAIN_PENDING_EVENT_STATUS_PENDING);
    assert!(before_flush[0].payload_json.contains("Updated summary"));

    // Wait for debounce + wakeup turn delivery and acknowledgement.
    wait_for_wakeup_prompts(&transport, 1).await;
    wait_for_no_pending_captain_events(&db, "cap-1").await;

    let prompts = transport.prompts();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("[Workspace Update]"));
    assert!(prompts[0].contains("Updated summary"));

    let pending_after = list_pending_captain_events(&db, Some("cap-1"), false)
        .await
        .expect("list pending after delivery");
    assert!(pending_after.is_empty());

    let all_rows = list_pending_captain_events(&db, Some("cap-1"), true)
        .await
        .expect("list all rows");
    assert_eq!(all_rows.len(), 1);
    assert_eq!(all_rows[0].status, CAPTAIN_PENDING_EVENT_STATUS_ACKNOWLEDGED);
    assert!(all_rows[0].acknowledged_at.is_some());

    // 2. Explicit user stop clears both in-memory and SQLite pending rows.
    acp.captain_manager.set_wakeup_debounce_ms(5_000);
    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: "cap-1".to_string(),
                child_session_id: "child-1".to_string(),
                child_title: "Build API".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                worktree_branch: None,
                event_kind: CaptainChildEventKind::Error,
                summary: Some("Should be cleared by stop".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        )
        .await;

    assert_eq!(
        list_pending_captain_events(&db, Some("cap-1"), false)
            .await
            .unwrap()
            .len(),
        1
    );

    acp.captain_manager
        .clear_pending_wakeups_durable(&db, "cap-1")
        .await;

    assert!(!acp.captain_manager.has_pending_wakeups("cap-1"));
    assert!(list_pending_captain_events(&db, Some("cap-1"), false)
        .await
        .unwrap()
        .is_empty());
    let all_after_clear = list_pending_captain_events(&db, Some("cap-1"), true)
        .await
        .unwrap();
    assert!(all_after_clear
        .iter()
        .any(|r| r.event_kind == "error" && r.status == CAPTAIN_PENDING_EVENT_STATUS_CLEARED));
}

#[tokio::test]
async fn startup_replay_recovers_pending_and_stuck_delivering_captain_events() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-replay",
        "Captain Replay",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;

    // Seed one event left `pending` (crashed during 3s debounce) and one stuck `delivering`
    // (crashed mid-wakeup-turn before acknowledgement).
    let pending_ev = CaptainPendingChildEvent {
        captain_session_id: "cap-replay".to_string(),
        child_session_id: "child-a".to_string(),
        child_title: "Workstream A".to_string(),
        project_id: Some(project_id.clone()),
        project_name: Some("Helix Recovery".to_string()),
        worktree_branch: Some("feat/a".to_string()),
        event_kind: CaptainChildEventKind::TurnCompleted,
        summary: Some("Finished Workstream A".to_string()),
        timestamp: Utc::now().to_rfc3339(),
        requeue_on_loop_guard: false,
    };
    let delivering_ev = CaptainPendingChildEvent {
        captain_session_id: "cap-replay".to_string(),
        child_session_id: "child-b".to_string(),
        child_title: "Workstream B".to_string(),
        project_id: Some(project_id.clone()),
        project_name: Some("Helix Recovery".to_string()),
        worktree_branch: Some("feat/b".to_string()),
        event_kind: CaptainChildEventKind::Error,
        summary: Some("Workstream B hit test failure".to_string()),
        timestamp: Utc::now().to_rfc3339(),
        requeue_on_loop_guard: false,
    };

    persist_pending_captain_event(&db, &pending_ev)
        .await
        .expect("persist pending");
    let delivering_id = persist_pending_captain_event(&db, &delivering_ev)
        .await
        .expect("persist delivering");
    sqlx::query("UPDATE captain_pending_events SET status = ?, delivered_at = ? WHERE id = ?")
        .bind(CAPTAIN_PENDING_EVENT_STATUS_DELIVERING)
        .bind(Utc::now())
        .bind(&delivering_id)
        .execute(&db)
        .await
        .expect("mark delivering");

    // Simulate fresh process startup with a brand-new AcpSessionManager.
    let restarted_acp = Arc::new(AcpSessionManager::default());
    restarted_acp.captain_manager.set_wakeup_debounce_ms(20);
    let transport = MockWakeupTransport::new();
    restarted_acp.sessions.lock().await.insert(
        "cap-replay".to_string(),
        make_cached_session(transport.clone(), &agent_id, "/nonexistent-durable-recovery-test-cwd"),
    );

    let replayed = replay_pending_captain_events(&db, &restarted_acp, None)
        .await
        .expect("replay");
    assert_eq!(replayed, 2);

    wait_for_wakeup_prompts(&transport, 1).await;
    wait_for_no_pending_captain_events(&db, "cap-replay").await;

    let prompts = transport.prompts();
    assert_eq!(prompts.len(), 1, "replayed events should coalesce into 1 batch");
    assert!(prompts[0].contains("Finished Workstream A"));
    assert!(prompts[0].contains("Workstream B hit test failure"));

    let remaining_unacked = list_pending_captain_events(&db, Some("cap-replay"), false)
        .await
        .expect("list remaining");
    assert!(remaining_unacked.is_empty());
}

#[tokio::test]
async fn in_flight_turn_persistence_and_startup_reconciliation_notifies_parent_captain() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-parent",
        "Parent Captain",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;
    seed_session(
        &db,
        "sess-running",
        "Mid-Turn Child",
        Some(&project_id),
        &agent_id,
        Some("cap-parent"),
        SESSION_KIND_STANDARD,
    )
    .await;
    seed_session(
        &db,
        "sess-cancelled",
        "Cancelled Session",
        Some(&project_id),
        &agent_id,
        Some("cap-parent"),
        SESSION_KIND_STANDARD,
    )
    .await;
    seed_session(
        &db,
        "sess-completed",
        "Completed Session",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;

    let acp = Arc::new(AcpSessionManager::default());

    // Mark turns started for all three, then cleanly complete/cancel two of them.
    service::mark_session_turn_started(&acp, &db, "sess-running").await;
    service::mark_session_turn_started(&acp, &db, "sess-cancelled").await;
    service::mark_session_turn_started(&acp, &db, "sess-completed").await;

    let running_before = service::get_session(&db, "sess-running".to_string())
        .await
        .expect("get running");
    assert_eq!(
        running_before.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_RUNNING)
    );
    assert!(running_before.active_turn_started_at.is_some());

    service::record_session_completion(
        &acp,
        &db,
        "sess-cancelled",
        "cancelled",
        None,
        Some("user_cancel"),
    )
    .await;
    service::record_session_completion(&acp, &db, "sess-completed", "completed", None, None).await;

    let completed = service::get_session(&db, "sess-completed".to_string())
        .await
        .expect("get completed");
    assert_eq!(completed.completion_state.as_deref(), Some("completed"));
    assert!(completed.active_turn_started_at.is_none());

    // Simulate process restart: reconcile interrupted sessions.
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let reconciled = reconcile_interrupted_sessions(&db, Some(&sink_dyn))
        .await
        .expect("reconcile");

    assert_eq!(reconciled.reconciled_count, 1);
    assert_eq!(reconciled.interrupted_session_ids, vec!["sess-running"]);
    assert_eq!(reconciled.captain_events_enqueued, 1);

    let after = service::get_session(&db, "sess-running".to_string())
        .await
        .expect("get interrupted");
    assert_eq!(
        after.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_INTERRUPTED)
    );
    assert_eq!(
        after.completion_error.as_deref(),
        Some(DEFAULT_INTERRUPTED_ERROR)
    );
    assert!(after.active_turn_started_at.is_none());
    assert_eq!(after.interrupted_turn_count, 1);
    assert!(after.last_interrupted_at.is_some());

    // Cancelled & completed sessions must NOT be marked interrupted.
    let cancelled_after = service::get_session(&db, "sess-cancelled".to_string())
        .await
        .expect("get cancelled");
    assert_eq!(cancelled_after.completion_state.as_deref(), Some("cancelled"));
    assert_eq!(cancelled_after.interrupted_turn_count, 0);

    // Parent Captain received a durable `interrupted` child event in SQLite.
    let cap_events = list_pending_captain_events(&db, Some("cap-parent"), false)
        .await
        .expect("list captain events");
    assert_eq!(cap_events.len(), 1);
    assert_eq!(cap_events[0].child_session_id, "sess-running");
    assert_eq!(cap_events[0].event_kind, "interrupted");

    // Verify startup event emitted for UI subscribers.
    let recorded = events.lock().unwrap().clone();
    assert!(recorded
        .iter()
        .any(|(name, _)| name == EVENT_INTERRUPTED_SESSIONS_UPDATED));

    // And list_interrupted_sessions surfaces the interrupted session with project metadata.
    let listed = list_interrupted_sessions(&db).await.expect("list interrupted");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].session_id, "sess-running");
    assert_eq!(listed[0].project_name.as_deref(), Some("Helix Recovery"));
    assert_eq!(listed[0].interrupted_turn_count, 1);
    assert!(!listed[0].crash_loop_blocked);
}

#[tokio::test]
async fn resume_dismiss_auto_resume_crash_loop_guardrail_and_governor_throttling() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;

    for (id, title) in [
        ("s-1", "Interrupted One"),
        ("s-2", "Interrupted Two"),
        ("s-3", "Crash Loop Session"),
        ("s-4", "Dismiss Target"),
    ] {
        seed_session(
            &db,
            id,
            title,
            Some(&project_id),
            &agent_id,
            None,
            SESSION_KIND_STANDARD,
        )
        .await;
    }

    let now = Utc::now();
    // Seed s-1 (count 1), s-2 (count 2, at guardrail edge), s-3 (count 3, over guardrail), s-4 (count 1).
    for (id, count) in [("s-1", 1i64), ("s-2", 2i64), ("s-3", 3i64), ("s-4", 1i64)] {
        sqlx::query(
            "UPDATE sessions
             SET completion_state = 'interrupted',
                 completion_error = ?,
                 failure_category = 'interrupted',
                 interrupted_turn_count = ?,
                 last_interrupted_at = ?,
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(DEFAULT_INTERRUPTED_ERROR)
        .bind(count)
        .bind(now)
        .bind(now)
        .bind(id)
        .execute(&db)
        .await
        .expect("seed interrupted");
    }

    // 1. Verify default `auto_resume_interrupted_sessions = false` does nothing on startup.
    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor
        .set_metrics_override(Some(calm_metrics()));
    let auto_disabled = maybe_auto_resume_interrupted_sessions(db.clone(), Arc::clone(&acp), None)
        .await
        .expect("auto resume check");
    assert!(auto_disabled.is_none());

    // 2. Selective dismiss removes only s-4 and resets its interrupted_turn_count.
    let dismissed = dismiss_interrupted_sessions(None, &db, Some(&acp), Some(vec!["s-4".into()]))
        .await
        .expect("dismiss s-4");
    assert_eq!(dismissed, 1);
    let s4 = service::get_session(&db, "s-4".to_string()).await.unwrap();
    assert!(s4.completion_state.is_none());
    assert_eq!(s4.interrupted_turn_count, 0);

    // 3. Verify `crash_loop_blocked` flag on s-3 (`3 > MAX_AUTO_RESUME_INTERRUPTION_COUNT`).
    let remaining = list_interrupted_sessions(&db).await.unwrap();
    assert_eq!(remaining.len(), 3);
    let s3_info = remaining.iter().find(|s| s.session_id == "s-3").unwrap();
    assert!(s3_info.crash_loop_blocked);
    assert!(s3_info.interrupted_turn_count > MAX_AUTO_RESUME_INTERRUPTION_COUNT);

    // 4. Enable opt-in auto-resume with max_concurrent_local_workstreams = 1 to verify BOTH
    //    crash-loop guardrails AND LocalWorkstreamGovernor throttling!
    service::update_ui_settings(
        &db,
        UiSettings {
            auto_resume_interrupted_sessions: true,
            max_concurrent_local_workstreams: 1,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("enable auto resume");

    let launched_prompts: Arc<StdMutex<Vec<(String, String)>>> =
        Arc::new(StdMutex::new(Vec::new()));
    let gate = Arc::new(tokio::sync::Notify::new());
    let launched_clone = Arc::clone(&launched_prompts);
    let gate_clone = Arc::clone(&gate);
    acp.workstream_governor.set_launch_override(Some(Arc::new(
        move |entry: QueuedWorkstreamEntry| {
            let launched = Arc::clone(&launched_clone);
            let gate = Arc::clone(&gate_clone);
            Box::pin(async move {
                let prompt = match entry.payload {
                    QueuedWorkstreamPayload::SessionPrompt { prompt } => prompt,
                    _ => String::new(),
                };
                launched.lock().unwrap().push((entry.session_id, prompt));
                // Hold the slot briefly so concurrency throttling queues the second session.
                let _ = tokio::time::timeout(Duration::from_millis(250), gate.notified()).await;
            })
        },
    )));

    let auto_result = maybe_auto_resume_interrupted_sessions(db.clone(), Arc::clone(&acp), None)
        .await
        .expect("auto resume")
        .expect("should return result when enabled");

    // Out of s-1 (count 1), s-2 (count 2), s-3 (count 3):
    // - 1 is admitted immediately (`resumed`)
    // - 1 is queued by LocalWorkstreamGovernor (`queued`) because concurrency cap is 1
    // - s-3 is blocked by crash-loop guardrail (`skipped_crash_loop`)!
    assert_eq!(auto_result.resumed_count, 1);
    assert_eq!(auto_result.queued_count, 1);
    assert_eq!(auto_result.skipped_count, 1);

    let s3_item = auto_result
        .items
        .iter()
        .find(|i| i.session_id == "s-3")
        .expect("s-3 item");
    assert_eq!(s3_item.status, "skipped_crash_loop");

    // Release the first slot so the queued second session drains.
    gate.notify_waiters();
    tokio::time::sleep(Duration::from_millis(120)).await;
    gate.notify_waiters();
    tokio::time::sleep(Duration::from_millis(120)).await;

    let launched = launched_prompts.lock().unwrap().clone();
    assert_eq!(launched.len(), 2);
    for (_, prompt) in &launched {
        assert_eq!(prompt, CONTINUATION_NUDGE_PROMPT);
    }
    assert!(launched.iter().all(|(sid, _)| sid != "s-3"));

    // 5. Verify duplicate-work protection: if a session is already in `active_turns`,
    //    resuming it is safely skipped as `skipped_active`.
    acp.active_turns.lock().unwrap().insert(
        "s-3".to_string(),
        ActiveTurnEntry {
            turn_id: 99,
            started_at_ms: 0,
            streaming_text: Arc::new(StdMutex::new(String::new())),
            streaming_thought: Arc::new(StdMutex::new(String::new())),
            tool_calls: Arc::new(StdMutex::new(Vec::new())),
            plan: Arc::new(StdMutex::new(Vec::new())),
            subagents: Arc::new(StdMutex::new(Vec::new())),
            compactions: Arc::new(StdMutex::new(Vec::new())),
        },
    );
    let dup_res = resume_interrupted_sessions(None, &db, &acp, Some(vec!["s-3".into()]), false)
        .await
        .expect("resume active");
    assert_eq!(dup_res.resumed_count, 0);
    assert_eq!(dup_res.skipped_count, 1);
    assert_eq!(dup_res.items[0].status, "skipped_active");

    // 6. Manual user resume of a crash-loop-blocked session (once not active) IS allowed.
    acp.active_turns.lock().unwrap().remove("s-3");
    let manual_res =
        resume_interrupted_sessions(None, &db, &acp, Some(vec!["s-3".into()]), false)
            .await
            .expect("manual resume");
    assert_eq!(manual_res.resumed_count, 1);
    assert_eq!(manual_res.items[0].status, "resumed");
}
