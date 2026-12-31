use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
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
    list_interrupted_sessions_for_runtime, maybe_auto_resume_interrupted_sessions,
    reconcile_interrupted_sessions, resolve_interrupted_session_selection,
    resume_interrupted_sessions, CONTINUATION_NUDGE_PROMPT, DEFAULT_INTERRUPTED_ERROR,
    EVENT_INTERRUPTED_SESSIONS_UPDATED, MAX_AUTO_RESUME_INTERRUPTION_COUNT,
    SESSION_COMPLETION_STATE_INTERRUPTED, SESSION_COMPLETION_STATE_RUNNING,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, CachedAcpSession};
use helix_core::ui_preferences::UiSettings;
use helix_core::workstream_governor::{
    QueuedWorkstreamEntry, QueuedWorkstreamPayload, SubmitWorkstreamOutcome,
    WorkstreamLaunchRequest,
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

struct MockWakeupTransport {
    prompts_received: StdMutex<Vec<String>>,
    closed: AtomicBool,
    fail_next_prompts: AtomicUsize,
    fail_session_new: AtomicBool,
    prompt_gate: StdMutex<Option<Arc<tokio::sync::Notify>>>,
}

impl MockWakeupTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            fail_next_prompts: AtomicUsize::new(0),
            fail_session_new: AtomicBool::new(false),
            prompt_gate: StdMutex::new(None),
        })
    }

    fn fail_next_prompts(&self, count: usize) {
        self.fail_next_prompts.store(count, Ordering::SeqCst);
    }

    fn fail_session_new(&self) {
        self.fail_session_new.store(true, Ordering::SeqCst);
    }

    fn gate_prompts(&self) -> Arc<tokio::sync::Notify> {
        let gate = Arc::new(tokio::sync::Notify::new());
        *self.prompt_gate.lock().unwrap() = Some(Arc::clone(&gate));
        gate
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
        if method == "initialize" {
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": { "name": "mock", "version": "1" },
                    "agentCapabilities": {}
                }
            })
            .to_string());
        }
        if method == "session/new" {
            if self.fail_session_new.load(Ordering::SeqCst) {
                return Ok(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": "simulated session/new failure" }
                })
                .to_string());
            }
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "sessionId": "acp-wakeup", "configOptions": [] }
            })
            .to_string());
        }
        if method == "session/prompt" {
            let prompt = Self::extract_prompt_text(&request);
            self.prompts_received.lock().unwrap().push(prompt);
            if self
                .fail_next_prompts
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                    remaining.checked_sub(1)
                })
                .is_ok()
            {
                return Err(TransportError::Agent(
                    "simulated transient wakeup failure".to_string(),
                ));
            }
            let gate = self.prompt_gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.notified().await;
            }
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

struct HangingPromptTransport {
    closed: AtomicBool,
}

impl HangingPromptTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            closed: AtomicBool::new(false),
        })
    }
}

#[async_trait]
impl Transport for HangingPromptTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = MockWakeupTransport::extract_id(&request);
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
        let id = MockWakeupTransport::extract_id(&request);
        let method = MockWakeupTransport::extract_method(&request);
        if method == "session/prompt" {
            std::future::pending::<()>().await;
        }
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

async fn wait_for_session_turn_cleared(db: &Db, session_id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let session = service::get_session(db, session_id.to_string())
            .await
            .expect("fetch session");
        if session.active_turn_started_at.is_none()
            && session.completion_state.as_deref() != Some(SESSION_COMPLETION_STATE_RUNNING)
        {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for in-flight state to clear; completion_state={:?} active_turn_started_at={:?}",
                session.completion_state, session.active_turn_started_at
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

    service::cancel_prompt_for_session(None, Some(&db), &acp, "cap-1".to_string())
        .await
        .expect("cancel captain session");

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

    // A prior terminal in-memory outcome must be cleared when a new turn starts so
    // mid-turn snapshots/fingerprints do not read stale `completed` state.
    acp.record_completion_state("sess-running", "completed", None, None);
    assert!(acp.get_completion_state("sess-running").is_some());

    // Mark turns started for all three, then cleanly complete/cancel two of them.
    service::mark_session_turn_started(&acp, &db, "sess-running").await;
    service::mark_session_turn_started(&acp, &db, "sess-cancelled").await;
    service::mark_session_turn_started(&acp, &db, "sess-completed").await;

    // In-memory completion state stores terminal outcomes only; active turns derive
    // `running` from `active_turns`/SQLite so an aborted turn cannot leave `running` cached,
    // and any stale terminal record from the previous turn is cleared.
    assert!(acp.get_completion_state("sess-running").is_none());
    assert!(acp.get_completion_state("sess-completed").is_none());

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

    // Dismissing the interrupted session clears its pending `interrupted` Captain
    // notification (both durable row and status) so Captain is not woken about it.
    let dismissed = dismiss_interrupted_sessions(None, &db, Some(&acp), Some(vec!["sess-running".into()]))
        .await
        .expect("dismiss sess-running");
    assert_eq!(dismissed, 1);
    let pending_after_dismiss = list_pending_captain_events(&db, Some("cap-parent"), false)
        .await
        .expect("list captain events after dismiss");
    assert!(
        pending_after_dismiss.is_empty(),
        "dismissing an interrupted session must clear its pending captain notification"
    );
    let all_after_dismiss = list_pending_captain_events(&db, Some("cap-parent"), true)
        .await
        .expect("list all captain events after dismiss");
    assert!(all_after_dismiss
        .iter()
        .any(|r| r.event_kind == "interrupted" && r.status == CAPTAIN_PENDING_EVENT_STATUS_CLEARED));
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

    // A queued resume keeps its persisted `interrupted` state (so a crash while queued is
    // still recoverable). The test launcher override persists in-flight turn metadata
    // before spawning; real resume keeps `interrupted` until `send_prompt` records turn start.
    let queued_item = auto_result
        .items
        .iter()
        .find(|i| i.status == "queued")
        .expect("queued item");
    let queued_session = service::get_session(&db, queued_item.session_id.clone())
        .await
        .expect("fetch queued session");
    assert_eq!(
        queued_session.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_INTERRUPTED),
        "queued resume must preserve interrupted state until the turn starts"
    );
    let admitted_item = auto_result
        .items
        .iter()
        .find(|i| i.status == "resumed")
        .expect("resumed item");
    let admitted_session = service::get_session(&db, admitted_item.session_id.clone())
        .await
        .expect("fetch admitted session");
    assert_eq!(
        admitted_session.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_RUNNING)
    );
    assert!(admitted_session.active_turn_started_at.is_some());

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

#[tokio::test]
async fn user_stop_clears_durable_captain_events_even_when_session_is_queued() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-stop",
        "Captain Stop",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;
    seed_session(
        &db,
        "busy-other",
        "Busy Other",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("set concurrency");

    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    acp.captain_manager.set_wakeup_debounce_ms(5_000);

    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: "cap-stop".to_string(),
                child_session_id: "child-stop".to_string(),
                child_title: "Stopped Child".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                worktree_branch: None,
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Should be cleared by queued stop".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        )
        .await;
    assert_eq!(
        list_pending_captain_events(&db, Some("cap-stop"), false)
            .await
            .unwrap()
            .len(),
        1
    );

    // Occupy the single local workstream slot so the Captain prompt is queued in memory.
    acp.workstream_governor.mark_in_flight("busy-other");
    let queued = acp
        .workstream_governor
        .submit_or_enqueue(
            None,
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: "cap-stop".to_string(),
                title: "Captain Stop".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                parent_session_id: None,
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "queued captain prompt".to_string(),
                },
            },
        )
        .await
        .expect("submit captain prompt");
    assert!(matches!(queued, SubmitWorkstreamOutcome::Queued(_)));
    assert!(acp.workstream_governor.is_session_queued("cap-stop"));

    // User Stop must clear durable Captain rows even though `cancel_if_queued` returns
    // early for a queued session.
    service::cancel_prompt_for_session(None, Some(&db), &acp, "cap-stop".to_string())
        .await
        .expect("cancel queued captain session");

    assert!(!acp.workstream_governor.is_session_queued("cap-stop"));
    assert!(!acp.captain_manager.has_pending_wakeups("cap-stop"));
    assert!(list_pending_captain_events(&db, Some("cap-stop"), false)
        .await
        .expect("list pending after stop")
        .is_empty());
    let all_rows = list_pending_captain_events(&db, Some("cap-stop"), true)
        .await
        .expect("list all after stop");
    assert!(all_rows
        .iter()
        .any(|r| r.status == CAPTAIN_PENDING_EVENT_STATUS_CLEARED));

    // A fresh restart replay must not re-enqueue the stopped event.
    let restarted = Arc::new(AcpSessionManager::default());
    let replayed = replay_pending_captain_events(&db, &restarted, None)
        .await
        .expect("replay after stop");
    assert_eq!(replayed, 0);
    assert!(!restarted.captain_manager.has_pending_wakeups("cap-stop"));
    acp.workstream_governor.unmark_in_flight("busy-other");
}

#[tokio::test]
async fn aborted_timeout_turn_does_not_leave_stale_running_completion_state() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "hang-sess",
        "Hanging Turn",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;

    let acp = Arc::new(AcpSessionManager::default());
    let transport = HangingPromptTransport::new();
    acp.sessions.lock().await.insert(
        "hang-sess".to_string(),
        make_cached_session(
            transport,
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );

    let res = service::send_managed_headless_prompt(
        None,
        &db,
        &acp,
        "hang-sess".to_string(),
        "do work that hangs".to_string(),
        service::HeadlessPermissionPolicy::AllowAll,
        None,
        std::collections::HashMap::new(),
        Duration::from_millis(600),
    )
    .await;
    assert!(res.is_err(), "timed-out managed prompt must return an error");
    let err = res.expect_err("timeout error");
    assert!(err.contains("timed out"), "unexpected error: {}", err);

    // Dropping the timed-out prompt future must remove the active turn and must not
    // leave `running` cached in the in-memory completion-state map.
    assert!(!acp.active_turns.lock().unwrap().contains_key("hang-sess"));
    assert!(
        acp.get_completion_state("hang-sess").is_none(),
        "in-memory completion state stuck after timeout: {:?}",
        acp.get_completion_state("hang-sess")
    );
    if let Some(live) = service::get_session_live_state(&acp, "hang-sess".to_string()).await {
        assert!(
            !(!live.is_running && live.completion_state.as_deref() == Some("running")),
            "live state reported idle with completion_state=running after timeout"
        );
    }

    // ActiveTurnGuard::Drop clears SQLite in-flight metadata asynchronously.
    wait_for_session_turn_cleared(&db, "hang-sess").await;
    let session = service::get_session(&db, "hang-sess".to_string())
        .await
        .expect("fetch hang session");
    assert!(session.active_turn_started_at.is_none());
    assert_ne!(
        session.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_RUNNING)
    );
}

#[tokio::test]
async fn failed_wakeup_turn_rebuffers_and_retries_in_process() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-retry",
        "Captain Retry",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;
    seed_session(
        &db,
        "child-retry",
        "Retry Child",
        Some(&project_id),
        &agent_id,
        Some("cap-retry"),
        SESSION_KIND_STANDARD,
    )
    .await;

    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(20);
    let transport = MockWakeupTransport::new();
    transport.fail_next_prompts(1);
    acp.sessions.lock().await.insert(
        "cap-retry".to_string(),
        make_cached_session(
            transport.clone(),
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );

    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: "cap-retry".to_string(),
                child_session_id: "child-retry".to_string(),
                child_title: "Retry Child".to_string(),
                project_id: Some(project_id.clone()),
                project_name: Some("Helix Recovery".to_string()),
                worktree_branch: None,
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Retry delivered payload".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        )
        .await;

    // First wakeup attempt fails.
    wait_for_wakeup_prompts(&transport, 1).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let pending = list_pending_captain_events(&db, Some("cap-retry"), false)
            .await
            .expect("list pending after failed attempt");
        if pending.len() == 1 && acp.captain_manager.has_pending_wakeups("cap-retry") {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "failed delivery was not reverted/re-buffered; pending={} in_memory={}",
                pending.len(),
                acp.captain_manager.has_pending_wakeups("cap-retry")
            );
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // The failed turn evicted the cached ACP session; re-seed it so the retry can talk
    // to the (now healthy) mock transport again instead of attempting a real spawn.
    acp.sessions.lock().await.insert(
        "cap-retry".to_string(),
        make_cached_session(
            transport.clone(),
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );

    // The bounded in-process retry (after backoff) delivers and acknowledges without restart.
    wait_for_wakeup_prompts(&transport, 2).await;
    wait_for_no_pending_captain_events(&db, "cap-retry").await;
    let prompts = transport.prompts();
    assert_eq!(prompts.len(), 2);
    assert!(prompts[0].contains("Retry delivered payload"));
    assert!(prompts[1].contains("Retry delivered payload"));
    let all_rows = list_pending_captain_events(&db, Some("cap-retry"), true)
        .await
        .expect("list all rows after retry");
    assert!(all_rows
        .iter()
        .any(|r| r.status == CAPTAIN_PENDING_EVENT_STATUS_ACKNOWLEDGED));
}

#[tokio::test]
async fn concurrent_resume_calls_do_not_double_nudge() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "s-race",
        "Race Session",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions
         SET completion_state = 'interrupted',
             completion_error = ?,
             failure_category = 'interrupted',
             interrupted_turn_count = 1,
             last_interrupted_at = ?,
             updated_at = ?
         WHERE id = 's-race'",
    )
    .bind(DEFAULT_INTERRUPTED_ERROR)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("seed interrupted");

    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    let launched: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor.set_launch_override(Some(Arc::new(
        move |entry: QueuedWorkstreamEntry| {
            let launched = Arc::clone(&launched_clone);
            Box::pin(async move {
                let prompt = match entry.payload {
                    QueuedWorkstreamPayload::SessionPrompt { prompt } => prompt,
                    _ => String::new(),
                };
                launched.lock().unwrap().push((entry.session_id, prompt));
            })
        },
    )));

    let (first, second) = tokio::join!(
        resume_interrupted_sessions(None, &db, &acp, Some(vec!["s-race".to_string()]), false),
        resume_interrupted_sessions(None, &db, &acp, Some(vec!["s-race".to_string()]), false),
    );
    let first = first.expect("first resume");
    let second = second.expect("second resume");
    assert_eq!(
        first.resumed_count + second.resumed_count,
        1,
        "exactly one concurrent resume call may admit the session"
    );
    assert_eq!(
        first.resumed_count + first.skipped_count + second.resumed_count + second.skipped_count,
        2
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while launched.lock().unwrap().is_empty() {
        if tokio::time::Instant::now() >= deadline {
            panic!("resumed session never launched");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let launched = launched.lock().unwrap().clone();
    assert_eq!(
        launched.len(),
        1,
        "concurrent resume calls must not enqueue duplicate nudges"
    );
    assert_eq!(launched[0].0, "s-race");
    assert_eq!(launched[0].1, CONTINUATION_NUDGE_PROMPT);
}

#[tokio::test]
async fn coalesced_payload_changed_before_delivering_is_not_acked_as_delivered() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "cap-ack",
        "Captain Ack",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_CAPTAIN,
    )
    .await;
    seed_session(
        &db,
        "child-ack",
        "Ack Child",
        Some(&project_id),
        &agent_id,
        Some("cap-ack"),
        SESSION_KIND_STANDARD,
    )
    .await;

    let acp = Arc::new(AcpSessionManager::default());
    // Long debounce so the flush only runs when explicitly triggered below.
    acp.captain_manager.set_wakeup_debounce_ms(30_000);
    let transport = MockWakeupTransport::new();
    acp.sessions.lock().await.insert(
        "cap-ack".to_string(),
        make_cached_session(
            transport.clone(),
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );

    let e1 = CaptainPendingChildEvent {
        captain_session_id: "cap-ack".to_string(),
        child_session_id: "child-ack".to_string(),
        child_title: "Ack Child".to_string(),
        project_id: Some(project_id.clone()),
        project_name: Some("Helix Recovery".to_string()),
        worktree_branch: None,
        event_kind: CaptainChildEventKind::TurnCompleted,
        summary: Some("Delivered payload E1".to_string()),
        timestamp: "2026-12-30T10:00:00Z".to_string(),
        requeue_on_loop_guard: false,
    };
    acp.captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            e1.clone(),
        )
        .await;

    // Simulate a newer event coalescing into the same pending row after the in-memory
    // batch was drained (E1) but before `mark_captain_events_delivering` runs.
    let e2 = CaptainPendingChildEvent {
        summary: Some("Coalesced payload E2".to_string()),
        timestamp: "2026-12-30T10:00:01Z".to_string(),
        ..e1
    };
    persist_pending_captain_event(&db, &e2)
        .await
        .expect("upsert newer payload");

    acp.captain_manager.flush_wakeups_immediately(
        db.clone(),
        Arc::downgrade(&acp),
        None,
        "cap-ack",
    );

    wait_for_wakeup_prompts(&transport, 1).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while acp.captain_manager.is_in_turn("cap-ack") {
        assert!(tokio::time::Instant::now() < deadline, "wakeup turn did not finish");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // The delivered prompt carried E1; the row now holds E2 and must remain pending
    // (old behavior marked/acked the E2 row as if E2 had been delivered).
    let prompts = transport.prompts();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Delivered payload E1"));
    let pending = list_pending_captain_events(&db, Some("cap-ack"), false)
        .await
        .expect("list pending after first flush");
    assert_eq!(
        pending.len(),
        1,
        "coalesced newer payload must stay pending instead of being acked"
    );
    assert_eq!(pending[0].status, CAPTAIN_PENDING_EVENT_STATUS_PENDING);
    assert!(pending[0].payload_json.contains("Coalesced payload E2"));

    // A restart replay delivers the still-pending E2 payload and acknowledges it.
    let restarted = Arc::new(AcpSessionManager::default());
    restarted.captain_manager.set_wakeup_debounce_ms(20);
    let transport2 = MockWakeupTransport::new();
    restarted.sessions.lock().await.insert(
        "cap-ack".to_string(),
        make_cached_session(
            transport2.clone(),
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );
    let replayed = replay_pending_captain_events(&db, &restarted, None)
        .await
        .expect("replay pending E2");
    assert_eq!(replayed, 1);
    wait_for_wakeup_prompts(&transport2, 1).await;
    wait_for_no_pending_captain_events(&db, "cap-ack").await;
    assert!(transport2.prompts()[0].contains("Coalesced payload E2"));
    let all_rows = list_pending_captain_events(&db, Some("cap-ack"), true)
        .await
        .expect("list rows after replay");
    assert!(all_rows
        .iter()
        .any(|r| r.status == CAPTAIN_PENDING_EVENT_STATUS_ACKNOWLEDGED));
}

#[tokio::test]
async fn dismissing_queued_resumed_session_cancels_queued_nudge() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "busy-session",
        "Busy Session",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;
    seed_session(
        &db,
        "queued-session",
        "Queued Resume",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions
         SET completion_state = 'interrupted',
             completion_error = ?,
             failure_category = 'interrupted',
             interrupted_turn_count = 1,
             last_interrupted_at = ?,
             updated_at = ?
         WHERE id = 'queued-session'",
    )
    .bind(DEFAULT_INTERRUPTED_ERROR)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("seed interrupted");

    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("set concurrency");

    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    let launched: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
    let launched_clone = Arc::clone(&launched);
    acp.workstream_governor.set_launch_override(Some(Arc::new(
        move |entry: QueuedWorkstreamEntry| {
            let launched = Arc::clone(&launched_clone);
            Box::pin(async move {
                launched.lock().unwrap().push(entry.session_id);
            })
        },
    )));

    // Occupy the only local workstream slot so the resume is queued in memory.
    acp.workstream_governor.mark_in_flight("busy-session");

    let resume_res = resume_interrupted_sessions(
        None,
        &db,
        &acp,
        Some(vec!["queued-session".to_string()]),
        false,
    )
    .await
    .expect("resume queued");
    assert_eq!(resume_res.queued_count, 1);
    assert_eq!(resume_res.resumed_count, 0);
    assert!(acp.workstream_governor.is_session_queued("queued-session"));

    // Queued-for-resume sessions stay persisted as interrupted (crash recoverable) but
    // are hidden from the runtime list that feeds the recovery banner.
    let runtime_list = list_interrupted_sessions_for_runtime(&db, Some(&acp))
        .await
        .expect("list runtime interrupted");
    assert!(
        runtime_list.is_empty(),
        "queued resume must not show as pending-interrupted in the banner list"
    );
    let raw_list = list_interrupted_sessions(&db)
        .await
        .expect("list raw interrupted");
    assert_eq!(raw_list.len(), 1);

    // Dismissing the queued session cancels the queued continuation nudge.
    let dismissed = dismiss_interrupted_sessions(
        None,
        &db,
        Some(&acp),
        Some(vec!["queued-session".to_string()]),
    )
    .await
    .expect("dismiss queued session");
    assert_eq!(dismissed, 1);
    assert!(!acp.workstream_governor.is_session_queued("queued-session"));
    assert_eq!(acp.workstream_governor.queued_count(), 0);
    let after_dismiss = service::get_session(&db, "queued-session".to_string())
        .await
        .expect("fetch after dismiss");
    assert!(after_dismiss.completion_state.is_none());
    assert_eq!(after_dismiss.interrupted_turn_count, 0);

    // Release the busy slot and drain: the dismissed session must never launch.
    acp.workstream_governor.unmark_in_flight("busy-session");
    let drained = acp
        .workstream_governor
        .drain_ready(None, db.clone(), Arc::clone(&acp))
        .await;
    assert_eq!(drained, 0, "dismissed queued resume must not drain/launch");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        launched.lock().unwrap().is_empty(),
        "dismissed session launched a continuation prompt: {:?}",
        launched.lock().unwrap()
    );
}

#[test]
fn interrupted_selection_requires_explicit_ids_or_all() {
    assert!(resolve_interrupted_session_selection(None, false).is_err());
    assert!(resolve_interrupted_session_selection(Some(vec!["  ".to_string()]), false).is_err());
    assert!(resolve_interrupted_session_selection(Some(vec!["s-1".to_string()]), true).is_err());
    assert_eq!(
        resolve_interrupted_session_selection(None, true).expect("all explicit"),
        None
    );
    assert_eq!(
        resolve_interrupted_session_selection(Some(vec!["s-1".to_string()]), false)
            .expect("explicit ids"),
        Some(vec!["s-1".to_string()])
    );
}

#[tokio::test]
async fn resume_interrupted_dispatch_failure_restores_interrupted_state_and_reports_error() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "s-dispatch-fail",
        "Dispatch Failure",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions
         SET completion_state = 'interrupted',
             completion_error = ?,
             failure_category = 'interrupted',
             interrupted_turn_count = 1,
             last_interrupted_at = ?,
             updated_at = ?
         WHERE id = 's-dispatch-fail'",
    )
    .bind(DEFAULT_INTERRUPTED_ERROR)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("seed interrupted");

    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    let transport = MockWakeupTransport::new();
    transport.fail_session_new();
    acp.session_test_transports
        .lock()
        .await
        .insert(agent_id.clone(), transport.clone());

    let res = resume_interrupted_sessions(
        None,
        &db,
        &acp,
        Some(vec!["s-dispatch-fail".to_string()]),
        false,
    )
    .await
    .expect("resume call");

    assert_eq!(res.resumed_count, 0, "dispatch failure must not report resumed");
    assert_eq!(res.skipped_count, 1);
    assert_eq!(res.queued_count, 0);
    assert_eq!(res.items.len(), 1);
    let item = &res.items[0];
    assert_eq!(item.status, "error");
    let detail = item.detail.as_deref().expect("dispatch error detail");
    assert!(
        detail.contains("simulated session/new failure"),
        "unexpected dispatch error detail: {detail}"
    );

    let s = service::get_session(&db, "s-dispatch-fail".to_string())
        .await
        .expect("session");
    assert_eq!(
        s.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_INTERRUPTED),
        "dispatch failure must restore interrupted state"
    );
    assert_eq!(s.failure_category.as_deref(), Some("interrupted"));
    assert_eq!(
        s.completion_error.as_deref(),
        Some(DEFAULT_INTERRUPTED_ERROR)
    );
    assert!(s.active_turn_started_at.is_none());
    assert_eq!(
        s.interrupted_turn_count, 1,
        "dispatch failure must not bump the crash-loop counter"
    );
    let listed = list_interrupted_sessions(&db).await.expect("list interrupted");
    assert!(
        listed.iter().any(|i| i.session_id == "s-dispatch-fail"),
        "session must remain recoverable after dispatch failure: {listed:?}"
    );
    assert!(transport.prompts().is_empty());

    // Let the spawned dispatch task finish releasing its in-flight slot.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while acp.workstream_governor.is_in_flight("s-dispatch-fail") {
        assert!(
            tokio::time::Instant::now() < deadline,
            "resume dispatch task never released its in-flight slot"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn resume_interrupted_keeps_interrupted_state_until_turn_starts_then_clears() {
    let db = init_memory_db().await.expect("init db");
    let (agent_id, project_id) = seed_agent_and_project(&db).await;
    seed_session(
        &db,
        "s-gap",
        "Crash Gap",
        Some(&project_id),
        &agent_id,
        None,
        SESSION_KIND_STANDARD,
    )
    .await;
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions
         SET completion_state = 'interrupted',
             completion_error = ?,
             failure_category = 'interrupted',
             interrupted_turn_count = 1,
             last_interrupted_at = ?,
             updated_at = ?
         WHERE id = 's-gap'",
    )
    .bind(DEFAULT_INTERRUPTED_ERROR)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("seed interrupted");

    let acp = Arc::new(AcpSessionManager::default());
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    let transport = MockWakeupTransport::new();
    let prompt_gate = transport.gate_prompts();
    acp.sessions.lock().await.insert(
        "s-gap".to_string(),
        make_cached_session(
            transport.clone(),
            &agent_id,
            "/nonexistent-durable-recovery-test-cwd",
        ),
    );

    // Hold the session prompt lock so the spawned resume turn cannot record turn
    // start yet (this is the crash gap that must still read as `interrupted`).
    let prompt_lock = Arc::new(tokio::sync::Mutex::new(()));
    acp.session_prompt_locks
        .lock()
        .await
        .insert("s-gap".to_string(), Arc::clone(&prompt_lock));
    let held_guard = prompt_lock.lock().await;

    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp);
    let resume_task = tokio::spawn(async move {
        resume_interrupted_sessions(
            None,
            &db_bg,
            &acp_bg,
            Some(vec!["s-gap".to_string()]),
            false,
        )
        .await
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !acp.workstream_governor.is_in_flight("s-gap") {
        assert!(
            tokio::time::Instant::now() < deadline,
            "resume task never became in-flight"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Crash-gap state: persisted as interrupted and still recoverable.
    let gap_session = service::get_session(&db, "s-gap".to_string())
        .await
        .expect("gap session");
    assert_eq!(
        gap_session.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_INTERRUPTED),
        "resume must not clear interrupted before the turn starts"
    );
    assert!(gap_session.active_turn_started_at.is_none());
    let listed = list_interrupted_sessions(&db).await.expect("list interrupted");
    assert!(
        listed.iter().any(|i| i.session_id == "s-gap"),
        "crash-gap session must still be recognized as interrupted: {listed:?}"
    );

    drop(held_guard);
    let res = resume_task
        .await
        .expect("resume task join")
        .expect("resume result");
    assert_eq!(res.resumed_count, 1, "result: {res:?}");
    assert_eq!(res.items[0].status, "resumed");

    // Turn start is recorded before the resume call returns: the session is now
    // `running` with an active turn while the gated prompt is still in flight.
    let running = service::get_session(&db, "s-gap".to_string())
        .await
        .expect("running session");
    assert_eq!(
        running.completion_state.as_deref(),
        Some(SESSION_COMPLETION_STATE_RUNNING),
        "turn start must replace interrupted once the turn begins"
    );
    assert!(running.active_turn_started_at.is_some());
    assert!(acp.has_active_turn("s-gap"));
    let prompts = transport.prompts();
    assert_eq!(prompts.len(), 1);
    assert!(
        prompts[0].ends_with(CONTINUATION_NUDGE_PROMPT),
        "prompt: {}",
        prompts[0]
    );

    prompt_gate.notify_one();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let current = service::get_session(&db, "s-gap".to_string())
            .await
            .expect("session");
        if current.completion_state.as_deref() == Some("completed")
            && current.active_turn_started_at.is_none()
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for resumed turn completion: state={:?} active={:?}",
            current.completion_state,
            current.active_turn_started_at
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
