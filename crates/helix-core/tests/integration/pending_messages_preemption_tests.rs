use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};
use helix_core::captain::{
    build_captain_system_prompt, CaptainChildEventKind, CaptainPendingChildEvent, CaptainTurnKind,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::pending_messages::{
    PendingMessageInput, PendingMessageStore, PendingMessagesUpdatedEvent,
    PENDING_MESSAGES_UPDATED_EVENT,
};
use helix_core::service::{
    create_agent_connection, create_session, create_session_with_worker_and_kind,
    enqueue_pending_message, get_pending_messages, list_messages_for_session, send_captain_turn,
    send_pending_message_now, send_prompt, AcpSessionManager, CachedAcpSession,
};
use serde_json::{json, Value};
use tokio::sync::Notify;

#[derive(Default)]
struct RecordingEventSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn pending_events(&self) -> Vec<PendingMessagesUpdatedEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == PENDING_MESSAGES_UPDATED_EVENT)
            .filter_map(|(_, payload)| serde_json::from_value(payload.clone()).ok())
            .collect()
    }

    fn prompt_error_events(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == "prompt-update")
            .filter_map(|(_, payload)| {
                if payload.get("type").and_then(|v| v.as_str()) == Some("error") {
                    payload
                        .get("message")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect()
    }

    fn prompt_stop_reasons(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == "prompt-update")
            .filter_map(|(_, payload)| {
                if payload.get("type").and_then(|v| v.as_str()) == Some("stop") {
                    payload
                        .get("stopReason")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect()
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut list) = self.events.lock() {
            list.push((event.to_string(), payload));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FirstTurnBehavior {
    WaitForCancel,
    WaitForRelease,
    IgnoreCancelUntilClose,
    IgnoreCancelAndCloseUntilRelease,
}

struct MockPreemptionTransport {
    prompts_seen: StdMutex<Vec<String>>,
    cancel_count: AtomicUsize,
    close_count: AtomicUsize,
    prompt_count: AtomicUsize,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
    cancel_received: Arc<Notify>,
    close_received: Arc<Notify>,
    behavior: FirstTurnBehavior,
    closed: AtomicBool,
}

impl MockPreemptionTransport {
    fn new(behavior: FirstTurnBehavior) -> Arc<Self> {
        Arc::new(Self {
            prompts_seen: StdMutex::new(Vec::new()),
            cancel_count: AtomicUsize::new(0),
            close_count: AtomicUsize::new(0),
            prompt_count: AtomicUsize::new(0),
            first_started: Arc::new(Notify::new()),
            release_first: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
            close_received: Arc::new(Notify::new()),
            behavior,
            closed: AtomicBool::new(false),
        })
    }

    fn prompts(&self) -> Vec<String> {
        self.prompts_seen.lock().unwrap().clone()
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
}

#[async_trait]
impl Transport for MockPreemptionTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
                self.cancel_count.fetch_add(1, Ordering::SeqCst);
                self.cancel_received.notify_waiters();
            }
        }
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
        let req_id = Self::extract_id(&request);
        let prompt_text = Self::extract_prompt_text(&request);
        let turn_num = self.prompt_count.fetch_add(1, Ordering::SeqCst);

        if let Ok(mut seen) = self.prompts_seen.lock() {
            seen.push(prompt_text.clone());
        }

        let mut stop_reason = "end_turn";
        if turn_num == 0 {
            self.first_started.notify_waiters();
            match self.behavior {
                FirstTurnBehavior::WaitForCancel => {
                    self.cancel_received.notified().await;
                    stop_reason = "cancelled";
                }
                FirstTurnBehavior::WaitForRelease => {
                    self.release_first.notified().await;
                }
                FirstTurnBehavior::IgnoreCancelUntilClose => {
                    if !self.closed.load(Ordering::SeqCst) {
                        self.close_received.notified().await;
                    }
                    return Err(TransportError::NoResponse);
                }
                FirstTurnBehavior::IgnoreCancelAndCloseUntilRelease => {
                    self.release_first.notified().await;
                    stop_reason = "cancelled";
                }
            }
        }

        let delta_notif = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "acp-preempt-session",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": format!("reply:{}", prompt_text)
                    }
                }
            }
        })
        .to_string();
        on_notification(delta_notif);

        Ok(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "stopReason": stop_reason
            }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        self.close_count.fetch_add(1, Ordering::SeqCst);
        self.close_received.notify_waiters();
        Ok(())
    }
}

async fn insert_cached_session(
    acp_manager: &AcpSessionManager,
    session_id: &str,
    agent_id: &str,
    transport: Arc<dyn Transport>,
) {
    let client = Arc::new(AcpClient::from_transport(transport));
    acp_manager.sessions.lock().await.insert(
        session_id.to_string(),
        CachedAcpSession {
            agent_id: agent_id.to_string(),
            client,
            acp_session_id: "acp-preempt-session".to_string(),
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
            working_dir: std::env::temp_dir()
                .join(format!("helix-preempt-test-{}", session_id))
                .to_string_lossy()
                .to_string(),
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );
}

async fn wait_until<F>(timeout: Duration, mut cond: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cond() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for condition"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[test]
fn pending_store_priority_and_pending_unpaused_helpers() {
    let store = PendingMessageStore::new();
    let sid = "s-helper";

    assert!(!store.has_pending_unpaused_or_priority(sid));
    assert!(!store.has_priority_id(sid, "missing"));

    let (m1, _) = store.enqueue(
        sid,
        PendingMessageInput {
            text: "first".to_string(),
            ..Default::default()
        },
    );
    let (m2, _) = store.enqueue(
        sid,
        PendingMessageInput {
            text: "second".to_string(),
            ..Default::default()
        },
    );

    assert!(store.has_pending_unpaused_or_priority(sid));

    // Paused queue with no priority should not block wakeups.
    store.set_paused(sid, true);
    assert!(!store.has_pending_unpaused_or_priority(sid));

    // Setting priority unpauses and matches only that exact message ID.
    store.set_priority(sid, Some(&m1.id));
    assert!(store.has_priority_id(sid, &m1.id));
    assert!(!store.has_priority_id(sid, &m2.id));
    assert!(store.has_pending_unpaused_or_priority(sid));

    // clear_priority_if_matches must not clear a different priority_id.
    let (cleared_wrong, _) = store.clear_priority_if_matches(sid, &m2.id);
    assert!(!cleared_wrong);
    assert!(store.has_priority_id(sid, &m1.id));

    // clear_priority_if_matches clears when it matches.
    let (cleared_right, state) = store.clear_priority_if_matches(sid, &m1.id);
    assert!(cleared_right);
    assert!(state.priority_id.is_none());
    assert_eq!(state.items.len(), 2);
}

#[tokio::test]
async fn send_now_preempts_captain_autonomous_wakeup_and_drains_queued_user_message() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPreemptionTransport::new(FirstTurnBehavior::WaitForCancel);

    let agent = create_agent_connection(
        &db,
        "CaptainMockAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let captain = create_session_with_worker_and_kind(
        &db,
        None,
        "Captain · Workspace".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &captain.id, &agent.id, transport.clone()).await;

    // Start a Captain autonomous wakeup turn (uses `send_captain_turn`).
    let first_started = transport.first_started.notified();
    let db_w = db.clone();
    let mgr_w = Arc::clone(&acp_manager);
    let sink_w: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_w = captain.id.clone();
    let wakeup_handle = tokio::spawn(async move {
        send_captain_turn(
            sink_w,
            &db_w,
            &mgr_w,
            sid_w,
            "[Captain Event Batch]\nChild finished".to_string(),
            None,
            CaptainTurnKind::AutonomousWakeup,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("Captain wakeup turn should start");

    // User queues a direct message while the wakeup turn is running, then clicks "Send now".
    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        captain.id.clone(),
        PendingMessageInput {
            text: "Hey Captain, stop and focus on PR #90".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let msg_id = queued.items[0].id.clone();

    send_pending_message_now(
        Some(sink.clone()),
        &db,
        &acp_manager,
        captain.id.clone(),
        msg_id.clone(),
    )
    .await
    .unwrap();

    wakeup_handle
        .await
        .unwrap()
        .expect("cancelled wakeup turn should unwind cleanly");

    // The queued user message MUST be drained and dispatched automatically after send_captain_turn.
    wait_until(Duration::from_secs(3), || {
        transport.prompts().len() >= 2
            && !acp_manager.pending_messages.is_dispatching(&captain.id)
            && get_pending_messages(&acp_manager, captain.id.clone())
                .items
                .is_empty()
    })
    .await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    let prompts = transport.prompts();
    assert!(
        prompts[1].contains("Hey Captain, stop and focus on PR #90"),
        "expected queued user message to be dispatched immediately after wakeup cancel, got: {:?}",
        prompts
    );

    let final_state = get_pending_messages(&acp_manager, captain.id.clone());
    assert!(final_state.items.is_empty());
    assert!(final_state.priority_id.is_none());

    let dispatched_events: Vec<_> = sink
        .pending_events()
        .into_iter()
        .filter(|e| e.dispatched && e.dispatched_message_id.as_deref() == Some(msg_id.as_str()))
        .collect();
    assert_eq!(
        dispatched_events.len(),
        1,
        "expected pending-messages-updated with dispatched=true for user message"
    );

    let messages = list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "user" && m.content == "Hey Captain, stop and focus on PR #90"),
        "queued user message should be persisted"
    );
}

#[tokio::test]
async fn send_now_force_cancels_unresponsive_turn_ignoring_cancel_and_unwinds_cleanly() {
    let db = init_memory_db().await.unwrap();
    let acp_manager =
        Arc::new(AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(80)));
    let sink = RecordingEventSink::new();
    let transport = MockPreemptionTransport::new(FirstTurnBehavior::IgnoreCancelUntilClose);

    let agent = create_agent_connection(
        &db,
        "HungAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "Hung Schedule Turn Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &session.id, &agent.id, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session.id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(
            sink_t1,
            &db_t1,
            &mgr_t1,
            sid_t1,
            "hung-schedule-turn".to_string(),
            None,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("hung turn should start");

    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        PendingMessageInput {
            text: "urgent-after-force-cancel".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let msg_id = queued.items[0].id.clone();

    send_pending_message_now(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        msg_id.clone(),
    )
    .await
    .unwrap();

    // Even though the agent ignores `session/cancel`, the backend watchdog must force-close
    // the stuck transport after `cancel_grace_timeout` so the turn unwinds cleanly as cancelled.
    let t1_res = tokio::time::timeout(Duration::from_secs(3), t1)
        .await
        .expect("hung turn must unblock via force-cancel watchdog")
        .unwrap();
    assert!(
        t1_res.is_ok(),
        "force-cancelled turn should return Ok(()), got: {:?}",
        t1_res
    );

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert!(
        transport.close_count.load(Ordering::SeqCst) >= 1,
        "watchdog must close the unresponsive transport"
    );

    // Wait for drain loop to finish its attempt (and verify priority_id is never left wedged).
    wait_until(Duration::from_secs(3), || {
        !acp_manager.pending_messages.is_dispatching(&session.id)
            && get_pending_messages(&acp_manager, session.id.clone())
                .priority_id
                .is_none()
    })
    .await;

    // Force-cancelled turn must emit Stop(cancelled) and MUST NOT persist an error message
    // for the force-cancelled turn itself.
    let stop_reasons = sink.prompt_stop_reasons();
    assert!(
        stop_reasons.iter().any(|r| r == "cancelled"),
        "expected PromptUpdate::Stop with stopReason=cancelled, got: {:?}",
        stop_reasons
    );

    assert!(
        !sink
            .prompt_error_events()
            .iter()
            .any(|m| m.contains("No response")),
        "force-cancelled turn must not emit a NoResponse PromptUpdate::Error, got: {:?}",
        sink.prompt_error_events()
    );

    let messages = list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "user" && m.content == "urgent-after-force-cancel"),
        "queued priority message should have been dequeued and persisted for dispatch"
    );
    assert!(
        !messages
            .iter()
            .any(|m| m.role == "error" && m.content.contains("No response")),
        "force-cancelled turn must not persist a NoResponse error message, messages: {:?}",
        messages
            .iter()
            .map(|m| (&m.role, &m.content))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn send_now_safety_net_clears_priority_when_turn_remains_wedged() {
    let db = init_memory_db().await.unwrap();
    let acp_manager =
        Arc::new(AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(60)));
    let sink = RecordingEventSink::new();
    let transport =
        MockPreemptionTransport::new(FirstTurnBehavior::IgnoreCancelAndCloseUntilRelease);

    let agent = create_agent_connection(
        &db,
        "WedgedAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "Wedged Turn Safety Net".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &session.id, &agent.id, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session.id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(
            sink_t1,
            &db_t1,
            &mgr_t1,
            sid_t1,
            "completely-wedged-turn".to_string(),
            None,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("wedged turn should start");

    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        PendingMessageInput {
            text: "retryable-user-msg".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let msg_id = queued.items[0].id.clone();

    let after_send_now = send_pending_message_now(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        msg_id.clone(),
    )
    .await
    .unwrap();
    assert_eq!(after_send_now.priority_id.as_deref(), Some(msg_id.as_str()));

    // Wait for the watchdog safety net (2 * grace) to clear `priority_id` while preserving the item.
    wait_until(Duration::from_secs(3), || {
        get_pending_messages(&acp_manager, session.id.clone())
            .priority_id
            .is_none()
    })
    .await;

    let recovered = get_pending_messages(&acp_manager, session.id.clone());
    assert!(recovered.priority_id.is_none());
    assert_eq!(recovered.items.len(), 1);
    assert_eq!(recovered.items[0].id, msg_id);

    // Must have emitted `pending-messages-updated` with priorityId = null.
    let pending_events = sink.pending_events();
    let last_event = pending_events.last().expect("should emit pending events");
    assert!(last_event.priority_id.is_none());
    assert!(!last_event.dispatched);

    // Release the wedged turn so the test task exits cleanly.
    transport.release_first.notify_waiters();
    let _ = tokio::time::timeout(Duration::from_secs(3), t1).await;
}

#[tokio::test]
async fn deferred_captain_wakeup_does_not_preempt_queued_user_message() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    acp_manager.captain_manager.set_wakeup_debounce_ms(20);
    let sink = RecordingEventSink::new();
    let transport = MockPreemptionTransport::new(FirstTurnBehavior::WaitForRelease);

    let agent = create_agent_connection(
        &db,
        "CaptainPriorityAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let captain = create_session_with_worker_and_kind(
        &db,
        None,
        "Captain · Priority Test".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &captain.id, &agent.id, transport.clone()).await;

    // Start Captain turn 1.
    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = captain.id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(
            sink_t1,
            &db_t1,
            &mgr_t1,
            sid_t1,
            "initial-captain-turn".to_string(),
            None,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("Captain turn 1 should start");

    // While turn 1 is active, enqueue BOTH a deferred child wakeup event AND a queued user message.
    acp_manager.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(&acp_manager),
        Some(sink.clone()),
        CaptainPendingChildEvent {
            captain_session_id: captain.id.clone(),
            child_session_id: "child-1".to_string(),
            child_title: "Background Worker".to_string(),
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::TurnCompleted,
            summary: Some("Child finished its work".to_string()),
            timestamp: chrono::Utc::now().to_rfc3339(),
            requeue_on_loop_guard: false,
        },
    );

    // Let the wakeup debounce timer fire while turn 1 is still active so it becomes a deferred wakeup.
    tokio::time::sleep(Duration::from_millis(60)).await;

    enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        captain.id.clone(),
        PendingMessageInput {
            text: "DIRECT USER MESSAGE MUST RUN FIRST".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Release turn 1.
    transport.release_first.notify_waiters();
    t1.await.unwrap().unwrap();

    // Wait for both the queued user message AND the deferred wakeup to run.
    wait_until(Duration::from_secs(5), || {
        let prompts = transport.prompts();
        prompts
            .iter()
            .any(|p| p.contains("DIRECT USER MESSAGE MUST RUN FIRST"))
            && prompts.iter().any(|p| p.contains("Captain Event Batch"))
            && !acp_manager.pending_messages.is_dispatching(&captain.id)
    })
    .await;

    let prompts = transport.prompts();
    let user_idx = prompts
        .iter()
        .position(|p| p.contains("DIRECT USER MESSAGE MUST RUN FIRST"))
        .expect("queued user message must run");
    let wakeup_idx = prompts
        .iter()
        .position(|p| p.contains("Captain Event Batch"))
        .expect("deferred Captain wakeup must eventually run after user message");

    assert!(
        user_idx < wakeup_idx,
        "queued user message (idx {}) must run BEFORE deferred Captain wakeup (idx {}); prompts: {:?}",
        user_idx,
        wakeup_idx,
        prompts
    );
}

#[tokio::test]
async fn captain_system_prompt_prohibits_schedule_polling_and_prioritizes_user_messages() {
    let db = init_memory_db().await.unwrap();
    let captain = create_session_with_worker_and_kind(
        &db,
        None,
        "Captain · Prompt Check".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let prompt = build_captain_system_prompt(&captain, None);
    assert!(
        prompt.contains("schedule") && prompt.contains("polling"),
        "Captain system prompt should explicitly warn against schedule/polling waits"
    );
    assert!(
        prompt.contains("Direct messages from the user always preempt"),
        "Captain system prompt should state that direct user messages preempt autonomous monitoring"
    );
}

#[tokio::test]
async fn send_now_without_active_turn_does_not_arm_stale_pre_prompt_cancel() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(
        AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(200)),
    );
    let sink = RecordingEventSink::new();
    let transport = MockPreemptionTransport::new(FirstTurnBehavior::WaitForRelease);

    let agent = create_agent_connection(
        &db,
        "PrePromptRaceAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "PrePrompt Cancel Race".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &session.id, &agent.id, transport.clone()).await;

    // Simulate a turn that is between active-turn registration and prompt release
    // while holding the session prompt lock, with no active turn id registered.
    let prompt_lock = {
        let mut locks = acp_manager.session_prompt_locks.lock().await;
        locks
            .entry(session.id.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let prompt_guard = prompt_lock.lock().await;

    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        PendingMessageInput {
            text: "promoted-after-idle-cancel-window".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let msg_id = queued.items[0].id.clone();

    let db_w = db.clone();
    let mgr_w = Arc::clone(&acp_manager);
    let sink_w: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_w = session.id.clone();
    let msg_w = msg_id.clone();
    let send_now_task = tokio::spawn(async move {
        send_pending_message_now(sink_w, &db_w, &mgr_w, sid_w, msg_w).await
    });

    wait_until(Duration::from_secs(3), || {
        get_pending_messages(&acp_manager, session.id.clone())
            .priority_id
            .as_deref()
            == Some(msg_id.as_str())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(30)).await;

    assert!(
        acp_manager.pre_prompt_cancels.lock().unwrap().is_empty(),
        "send_now must not arm a session-wide pre-prompt cancel when no active turn was captured"
    );
    assert!(
        acp_manager
            .pre_prompt_cancel_targets
            .lock()
            .unwrap()
            .is_empty(),
        "send_now must not target a prompt attempt when the prompt lock is held outside a tracked turn"
    );
    assert_eq!(
        transport.cancel_count.load(Ordering::SeqCst),
        0,
        "send_now must not send session/cancel without an active turn"
    );

    // Release the simulated prompt lock so the watchdog can claim and dispatch the priority item.
    drop(prompt_guard);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if transport
            .prompts()
            .iter()
            .any(|p| p.contains("promoted-after-idle-cancel-window"))
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for promoted pending prompt"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    transport.release_first.notify_one();

    let state = tokio::time::timeout(Duration::from_secs(3), send_now_task)
        .await
        .expect("send_pending_message_now should complete")
        .unwrap()
        .expect("send_pending_message_now should succeed");
    assert_eq!(state.priority_id.as_deref(), Some(msg_id.as_str()));

    wait_until(Duration::from_secs(3), || {
        !acp_manager.pending_messages.is_dispatching(&session.id)
            && get_pending_messages(&acp_manager, session.id.clone())
                .items
                .is_empty()
    })
    .await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 0);
    assert_eq!(
        transport.prompts(),
        vec!["promoted-after-idle-cancel-window"]
    );
    let final_state = get_pending_messages(&acp_manager, session.id.clone());
    assert!(final_state.items.is_empty());
    assert!(final_state.priority_id.is_none());
    assert!(!final_state.paused);

    let messages = list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let user_rows: Vec<_> = messages
        .iter()
        .filter(|m| m.role == "user" && m.content == "promoted-after-idle-cancel-window")
        .collect();
    assert_eq!(
        user_rows.len(),
        1,
        "promoted pending message should be persisted once and delivered"
    );
}
