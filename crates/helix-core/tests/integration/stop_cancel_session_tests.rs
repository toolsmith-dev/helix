use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};
use helix_core::captain::{
    CaptainChildEventKind, CaptainPendingChildEvent, CaptainStatusEvent, CaptainTurnKind,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{
    cancel_prompt_for_session, create_agent_connection, create_session,
    create_session_with_worker_and_kind, get_session_live_state, send_captain_turn, send_prompt,
    AcpSessionManager, CachedAcpSession,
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

    fn prompt_errors(&self) -> Vec<String> {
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

    fn captain_statuses(&self) -> Vec<CaptainStatusEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == "captain-status")
            .filter_map(|(_, payload)| serde_json::from_value(payload.clone()).ok())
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
enum CancelBehavior {
    IgnoreCancelUntilClose,
    HonorCancelImmediately,
}

struct MockCancelTransport {
    behavior: CancelBehavior,
    prompt_count: AtomicUsize,
    cancel_count: AtomicUsize,
    close_count: AtomicUsize,
    closed: AtomicBool,
    prompt_started: Arc<Notify>,
    cancel_received: Arc<Notify>,
    close_received: Arc<Notify>,
    release_second_turn: Arc<Notify>,
}

impl MockCancelTransport {
    fn new(behavior: CancelBehavior) -> Arc<Self> {
        Arc::new(Self {
            behavior,
            prompt_count: AtomicUsize::new(0),
            cancel_count: AtomicUsize::new(0),
            close_count: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            prompt_started: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
            close_received: Arc::new(Notify::new()),
            release_second_turn: Arc::new(Notify::new()),
        })
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }
}

#[async_trait]
impl Transport for MockCancelTransport {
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
        self.request_response_with_handlers(request, Box::new(|_| {}), None, None)
            .await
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
        let turn_num = self.prompt_count.fetch_add(1, Ordering::SeqCst) + 1;
        self.prompt_started.notify_waiters();

        if turn_num == 1 {
            match self.behavior {
                CancelBehavior::IgnoreCancelUntilClose => {
                    while !self.closed.load(Ordering::SeqCst) {
                        self.close_received.notified().await;
                    }
                    return Err(TransportError::NoResponse);
                }
                CancelBehavior::HonorCancelImmediately => {
                    while self.cancel_count.load(Ordering::SeqCst) == 0 {
                        self.cancel_received.notified().await;
                    }
                    return Ok(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "cancelled" }
                    })
                    .to_string());
                }
            }
        }

        // Turn 2: wait until released (or closed if mistakenly force-killed).
        tokio::select! {
            _ = self.release_second_turn.notified() => {
                on_notification(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "acp-mock",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "Second turn succeeded" }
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
            _ = self.close_received.notified() => {
                Err(TransportError::NoResponse)
            }
        }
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
    transport: Arc<MockCancelTransport>,
) {
    let client = Arc::new(AcpClient::from_transport(transport));
    acp_manager.sessions.lock().await.insert(
        session_id.to_string(),
        CachedAcpSession {
            client,
            acp_session_id: format!("acp-{}", session_id),
            agent_id: agent_id.to_string(),
            config_options: Vec::new(),
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
            supports_session_list: false,
            supports_session_load: false,
            supports_session_resume: false,
            supports_session_fork: false,
            working_dir: String::new(),
            context_sent: true,
            needs_context_reinjection: false,
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );
}

#[tokio::test]
async fn stop_button_force_cancels_unresponsive_normal_session() {
    let db = init_memory_db().await.unwrap();
    let acp_manager =
        Arc::new(AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(80)));
    let sink = RecordingEventSink::new();
    let transport = MockCancelTransport::new(CancelBehavior::IgnoreCancelUntilClose);

    let agent = create_agent_connection(
        &db,
        "UnresponsiveAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "Stop Button Normal Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &session.id, &agent.id, transport.clone()).await;

    let started = transport.prompt_started.notified();
    let db_turn = db.clone();
    let mgr_turn = Arc::clone(&acp_manager);
    let sink_turn: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_turn = session.id.clone();
    let turn_handle = tokio::spawn(async move {
        send_prompt(
            sink_turn,
            &db_turn,
            &mgr_turn,
            sid_turn,
            "run long tool call".to_string(),
            None,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), started)
        .await
        .expect("turn should start");

    cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp_manager, session.id.clone())
        .await
        .unwrap();

    let res = tokio::time::timeout(Duration::from_secs(3), turn_handle)
        .await
        .expect("unresponsive turn must be aborted by cancel watchdog")
        .unwrap();
    assert!(res.is_ok(), "force-cancelled turn should return Ok(()), got: {:?}", res);

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert!(
        transport.close_count.load(Ordering::SeqCst) >= 1,
        "watchdog must close unresponsive transport after grace timeout"
    );
    assert!(
        sink.prompt_stop_reasons().iter().any(|r| r == "cancelled"),
        "prompt-update must emit stopReason=cancelled, got: {:?}",
        sink.prompt_stop_reasons()
    );
    assert!(
        sink.prompt_errors().is_empty(),
        "force-cancelled turn must not emit an error event, got: {:?}",
        sink.prompt_errors()
    );

    let live = get_session_live_state(&acp_manager, session.id.clone()).await;
    assert!(
        !live.as_ref().map(|s| s.is_running).unwrap_or(false),
        "session must no longer report is_running after Stop"
    );
}

#[tokio::test]
async fn stop_button_force_cancels_unresponsive_captain_and_suppresses_deferred_wakeups() {
    let db = init_memory_db().await.unwrap();
    let acp_manager =
        Arc::new(AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(80)));
    acp_manager.captain_manager.set_wakeup_debounce_ms(30);
    let sink = RecordingEventSink::new();
    let transport = MockCancelTransport::new(CancelBehavior::IgnoreCancelUntilClose);

    let agent = create_agent_connection(
        &db,
        "UnresponsiveCaptainAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let captain = create_session_with_worker_and_kind(
        &db,
        None,
        "Captain Stop Test".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &captain.id, &agent.id, transport.clone()).await;

    let started = transport.prompt_started.notified();
    let db_turn = db.clone();
    let mgr_turn = Arc::clone(&acp_manager);
    let sink_turn: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let cid_turn = captain.id.clone();
    let turn_handle = tokio::spawn(async move {
        send_captain_turn(
            sink_turn,
            &db_turn,
            &mgr_turn,
            cid_turn,
            "Coordinate workstreams".to_string(),
            None,
            CaptainTurnKind::UserInitiated,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(3), started)
        .await
        .expect("captain turn should start");

    // Buffer a deferred child wakeup while Captain is busy.
    acp_manager.captain_manager.enqueue_child_event(
        db.clone(),
        Arc::downgrade(&acp_manager),
        Some(sink.clone()),
        CaptainPendingChildEvent {
            captain_session_id: captain.id.clone(),
            child_session_id: "child-1".to_string(),
            child_title: "Child Workstream".to_string(),
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::TurnCompleted,
            summary: Some("Child finished".to_string()),
            timestamp: chrono::Utc::now().to_rfc3339(),
            requeue_on_loop_guard: false,
        },
    );
    assert!(acp_manager.captain_manager.has_pending_wakeups(&captain.id));

    // User clicks Stop on Captain.
    cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp_manager, captain.id.clone())
        .await
        .unwrap();

    let res = tokio::time::timeout(Duration::from_secs(3), turn_handle)
        .await
        .expect("captain turn must be aborted by cancel watchdog")
        .unwrap();
    assert!(res.is_ok(), "force-cancelled captain turn should return Ok(()), got: {:?}", res);

    // Wait past wakeup debounce to verify no autonomous wakeup restarts Captain.
    tokio::time::sleep(Duration::from_millis(120)).await;

    assert_eq!(
        transport.prompt_count.load(Ordering::SeqCst),
        1,
        "Captain must not restart with a deferred wakeup or auto-nudge after Stop"
    );
    assert!(
        !acp_manager.captain_manager.has_pending_wakeups(&captain.id),
        "buffered wakeups should be cleared when Captain is stopped"
    );
    assert!(
        !acp_manager.captain_manager.is_in_turn(&captain.id),
        "Captain must not remain in_turn after Stop"
    );
    let statuses = sink.captain_statuses();
    let last_status = statuses.last().expect("captain-status event should be emitted");
    assert!(
        last_status.active_turn_kind.is_none(),
        "final captain-status must clear active_turn_kind, got: {:?}",
        last_status
    );
    let live = get_session_live_state(&acp_manager, captain.id.clone()).await;
    assert!(
        !live.as_ref().map(|s| s.is_running).unwrap_or(false),
        "Captain session must not report is_running after Stop"
    );
}

#[tokio::test]
async fn stop_button_watchdog_does_not_kill_subsequent_new_turn() {
    let db = init_memory_db().await.unwrap();
    let acp_manager =
        Arc::new(AcpSessionManager::default().with_cancel_grace_timeout(Duration::from_millis(120)));
    let sink = RecordingEventSink::new();
    let transport = MockCancelTransport::new(CancelBehavior::HonorCancelImmediately);

    let agent = create_agent_connection(
        &db,
        "ResponsiveAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "Watchdog Scoped To Turn".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(&acp_manager, &session.id, &agent.id, transport.clone()).await;

    // Turn 1 starts and is cancelled gracefully.
    let t1_started = transport.prompt_started.notified();
    let db1 = db.clone();
    let mgr1 = Arc::clone(&acp_manager);
    let sink1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid1 = session.id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink1, &db1, &mgr1, sid1, "turn-1".to_string(), None).await
    });
    tokio::time::timeout(Duration::from_secs(3), t1_started)
        .await
        .expect("turn 1 should start");

    let turn_1_id = acp_manager
        .active_turns
        .lock()
        .unwrap()
        .get(&session.id)
        .map(|e| e.turn_id)
        .expect("turn 1 should have an active turn entry");

    cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp_manager, session.id.clone())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), t1)
        .await
        .expect("turn 1 should finish promptly")
        .unwrap()
        .unwrap();

    // Immediately start Turn 2 BEFORE turn 1's grace timeout expires.
    let t2_started = transport.prompt_started.notified();
    let db2 = db.clone();
    let mgr2 = Arc::clone(&acp_manager);
    let sink2: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid2 = session.id.clone();
    let t2 = tokio::spawn(async move {
        send_prompt(sink2, &db2, &mgr2, sid2, "turn-2".to_string(), None).await
    });
    tokio::time::timeout(Duration::from_secs(3), t2_started)
        .await
        .expect("turn 2 should start");

    let turn_2_id = acp_manager
        .active_turns
        .lock()
        .unwrap()
        .get(&session.id)
        .map(|e| e.turn_id)
        .expect("turn 2 should have an active turn entry");
    assert_ne!(
        turn_1_id, turn_2_id,
        "consecutive turns must have distinct turn identities"
    );

    // Sleep past turn 1's 120ms cancel_grace_timeout — turn 1's watchdog must NOT
    // mistake turn 2 for turn 1 and close the transport or cancel the new turn.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        transport.close_count.load(Ordering::SeqCst),
        0,
        "turn 1 watchdog must not close transport during turn 2"
    );
    assert!(
        !acp_manager
            .force_cancelled_turns
            .lock()
            .unwrap()
            .contains(&session.id),
        "turn 1 watchdog must not mark turn 2 as force-cancelled"
    );
    assert_eq!(
        acp_manager
            .active_turns
            .lock()
            .unwrap()
            .get(&session.id)
            .map(|e| e.turn_id),
        Some(turn_2_id),
        "turn 2 must remain the active turn after turn 1's grace window"
    );

    transport.release_second_turn.notify_waiters();
    let t2_res = tokio::time::timeout(Duration::from_secs(3), t2)
        .await
        .expect("turn 2 should complete normally")
        .unwrap();
    assert!(t2_res.is_ok(), "turn 2 should succeed, got: {:?}", t2_res);
    assert_eq!(transport.close_count.load(Ordering::SeqCst), 0);
    assert!(
        !acp_manager
            .active_turns
            .lock()
            .unwrap()
            .contains_key(&session.id),
        "turn 2 guard should remove its own active turn entry on completion"
    );
}
