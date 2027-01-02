use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::pending_messages::{
    PendingMessageInput, PendingMessagesUpdatedEvent, PendingQueueState,
    PENDING_MESSAGES_UPDATED_EVENT,
};
use helix_core::service::{
    cancel_prompt_for_session, create_agent_connection, create_session, enqueue_pending_message,
    get_pending_messages, list_messages_for_session, remove_pending_message,
    send_pending_message_now, send_prompt, set_pending_queue_paused, AcpSessionManager,
    CachedAcpSession, PromptAttachment,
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
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut list) = self.events.lock() {
            list.push((event.to_string(), payload));
        }
    }
}

struct MockPendingTransport {
    prompts_seen: StdMutex<Vec<String>>,
    cancel_count: AtomicUsize,
    prompt_count: AtomicUsize,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
    cancel_received: Arc<Notify>,
    turn_finished: Arc<Notify>,
    block_first: bool,
    wait_for_cancel_on_first: bool,
    fail_first_prompt: bool,
    fail_cancel: AtomicBool,
    skip_first_delta: AtomicBool,
}

impl MockPendingTransport {
    fn new(
        block_first: bool,
        wait_for_cancel_on_first: bool,
        fail_first_prompt: bool,
        fail_cancel: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_seen: StdMutex::new(Vec::new()),
            cancel_count: AtomicUsize::new(0),
            prompt_count: AtomicUsize::new(0),
            first_started: Arc::new(Notify::new()),
            release_first: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
            turn_finished: Arc::new(Notify::new()),
            block_first,
            wait_for_cancel_on_first,
            fail_first_prompt,
            fail_cancel: AtomicBool::new(fail_cancel),
            skip_first_delta: AtomicBool::new(false),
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
impl Transport for MockPendingTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
                if self.fail_cancel.load(Ordering::SeqCst) {
                    return Err(TransportError::Agent(
                        "mock cancel failure".to_string(),
                    ));
                }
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
        if turn_num == 0 && self.block_first {
            self.first_started.notify_waiters();
            if self.wait_for_cancel_on_first {
                self.cancel_received.notified().await;
                stop_reason = "cancelled";
            } else {
                self.release_first.notified().await;
            }
        }

        if turn_num == 0 && self.fail_first_prompt {
            self.turn_finished.notify_waiters();
            return Err(TransportError::Agent(
                "mock turn failure".to_string(),
            ));
        }

        if !(turn_num == 0 && self.skip_first_delta.load(Ordering::SeqCst)) {
            let delta_notif = json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-mock-session",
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
        }

        self.turn_finished.notify_waiters();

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
        Ok(())
    }
}

async fn setup_session_with_transport(
    db: &helix_core::db::Db,
    acp_manager: &AcpSessionManager,
    transport: Arc<dyn Transport>,
) -> (String, String) {
    let agent = create_agent_connection(
        db,
        "MockPendingAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        db,
        None,
        "Pending Queue Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    insert_cached_session(acp_manager, &session.id, &agent.id, transport).await;
    (session.id, agent.id)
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
            acp_session_id: "acp-mock-session".to_string(),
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
                .join(format!("helix-pending-test-{}", session_id))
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
fn pending_queue_json_uses_camel_case_matching_frontend_types() {
    let input = PendingMessageInput {
        text: "hello".to_string(),
        persisted_user_content: Some("<!--META-->\nhello".to_string()),
        prompt_text: Some("Context\n\nhello".to_string()),
        attachments: vec![PromptAttachment {
            id: Some("att-1".to_string()),
            kind: "image".to_string(),
            data: String::new(),
            mime_type: "image/png".to_string(),
            name: Some("shot.png".to_string()),
            size: Some(123),
            has_thumbnail: Some(true),
        }],
        quoted_snippets: vec!["snippet".to_string()],
        browser_comments: vec![json!({ "id": "bc-1", "comment": "check button" })],
        diff_comments: vec![json!({ "id": "dc-1", "filePath": "src/a.ts" })],
        internal: false,
        already_persisted: false,
    };

    let store = helix_core::pending_messages::PendingMessageStore::new();
    let (msg, state) = store.enqueue("s-json", input);
    let val = serde_json::to_value(&state).unwrap();

    assert_eq!(val["paused"], json!(false));
    assert_eq!(val["priorityId"], Value::Null);
    let item = &val["items"][0];
    assert_eq!(item["id"], json!(msg.id));
    assert_eq!(item["text"], json!("hello"));
    assert_eq!(item["persistedUserContent"], json!("<!--META-->\nhello"));
    assert_eq!(item["promptText"], json!("Context\n\nhello"));
    assert_eq!(item["quotedSnippets"], json!(["snippet"]));
    assert_eq!(item["browserComments"][0]["id"], json!("bc-1"));
    assert_eq!(item["diffComments"][0]["filePath"], json!("src/a.ts"));
    assert!(item["createdAt"].as_i64().is_some());

    let roundtrip: PendingQueueState = serde_json::from_value(val).unwrap();
    assert_eq!(roundtrip.items.len(), 1);
    assert_eq!(roundtrip.items[0].id, msg.id);
}

#[tokio::test]
async fn fifo_auto_drain_runs_queued_messages_after_turn_finishes() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, false, false, false);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "turn-1".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("turn 1 should start");

    let state_a = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "queued-1".to_string(),
            persisted_user_content: Some("persisted:queued-1".to_string()),
            prompt_text: Some("prompt:queued-1".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(state_a.items.len(), 1);

    let state_b = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "queued-2".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(state_b.items.len(), 2);

    // Release turn 1; queued-1 and queued-2 should auto-drain in FIFO order.
    transport.release_first.notify_waiters();
    t1.await.unwrap().unwrap();

    wait_until(Duration::from_secs(5), || {
        transport.prompts().len() == 3 && get_pending_messages(&acp_manager, session_id.clone()).items.is_empty()
    })
    .await;

    assert_eq!(
        transport.prompts(),
        vec!["turn-1", "prompt:queued-1", "queued-2"]
    );

    // Wait briefly for assistant message persistence of the final turn.
    wait_until(Duration::from_secs(3), || {
        !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    let messages = list_messages_for_session(&db, session_id.clone())
        .await
        .unwrap();
    let user_contents: Vec<String> = messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.clone())
        .collect();
    assert_eq!(user_contents, vec!["persisted:queued-1", "queued-2"]);

    let assistant_contents: Vec<String> = messages
        .iter()
        .filter(|m| m.role == "assistant")
        .map(|m| m.content.clone())
        .collect();
    assert_eq!(
        assistant_contents,
        vec!["reply:turn-1", "reply:prompt:queued-1", "reply:queued-2"]
    );

    let dispatched_events: Vec<_> = sink
        .pending_events()
        .into_iter()
        .filter(|e| e.dispatched)
        .collect();
    assert_eq!(dispatched_events.len(), 2);
}

#[tokio::test]
async fn turn_error_pauses_queue_and_unpausing_drains_when_idle() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, false, true, false);
    let (session_id, agent_id) =
        setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "failing-turn".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("failing turn should start");

    enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "after-error".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    transport.release_first.notify_waiters();
    let err = t1.await.unwrap().expect_err("turn 1 should fail");
    assert!(err.contains("mock turn failure"));

    let state = get_pending_messages(&acp_manager, session_id.clone());
    assert!(state.paused, "queue must pause after turn error");
    assert_eq!(state.items.len(), 1);
    assert_eq!(transport.prompts(), vec!["failing-turn"]);
    assert!(
        sink.pending_events().iter().any(|e| e.paused && e.items.len() == 1),
        "expected pending-messages-updated with paused=true"
    );

    // Re-attach a healthy mock transport (since error evicted the stale cached session)
    // and unpause; the queued message should immediately drain on the idle session.
    let recovery_transport = MockPendingTransport::new(false, false, false, false);
    insert_cached_session(&acp_manager, &session_id, &agent_id, recovery_transport.clone()).await;

    set_pending_queue_paused(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        false,
    )
    .await
    .unwrap();

    wait_until(Duration::from_secs(3), || {
        recovery_transport.prompts() == vec!["after-error"]
            && !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    assert!(get_pending_messages(&acp_manager, session_id).items.is_empty());
}

#[tokio::test]
async fn cancel_without_priority_pauses_queue() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, true, false, false);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "cancellable".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("turn 1 should start");

    enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "do-not-auto-send".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp_manager, session_id.clone())
        .await
        .unwrap();

    t1.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let state = get_pending_messages(&acp_manager, session_id.clone());
    assert!(state.paused);
    assert_eq!(state.items.len(), 1);
    assert_eq!(transport.prompts(), vec!["cancellable"]);
}

#[tokio::test]
async fn send_now_sets_priority_cancels_active_turn_and_dispatches_priority_first() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, true, false, false);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "turn-1".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("turn 1 should start");

    enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "first-queued".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let state_2 = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "urgent-second".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let urgent_id = state_2.items[1].id.clone();

    send_pending_message_now(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        urgent_id,
    )
    .await
    .unwrap();

    t1.await.unwrap().unwrap();

    wait_until(Duration::from_secs(5), || {
        transport.prompts().len() == 3
            && !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    assert_eq!(transport.cancel_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport.prompts(),
        vec!["turn-1", "urgent-second", "first-queued"]
    );
    let final_state = get_pending_messages(&acp_manager, session_id);
    assert!(final_state.items.is_empty());
    assert!(!final_state.paused);
    assert!(final_state.priority_id.is_none());
}

#[tokio::test]
async fn send_now_clears_priority_and_preserves_message_when_cancel_fails() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, false, false, true);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "busy-turn".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("busy turn should start");

    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "keep-me".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let msg_id = queued.items[0].id.clone();

    let err = send_pending_message_now(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        msg_id.clone(),
    )
    .await
    .expect_err("send_now must surface cancel failure");
    assert!(err.contains("mock cancel failure"));

    // #34 preservation: priority_id cleared, queued message intact.
    let state = get_pending_messages(&acp_manager, session_id.clone());
    assert!(state.priority_id.is_none());
    assert_eq!(state.items.len(), 1);
    assert_eq!(state.items[0].id, msg_id);

    // Clean up turn 1.
    transport.release_first.notify_waiters();
    t1.await.unwrap().unwrap();
}

#[tokio::test]
async fn idle_session_enqueue_drains_immediately_and_remove_works() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(false, false, false, false);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "immediate-idle-msg".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    wait_until(Duration::from_secs(3), || {
        transport.prompts() == vec!["immediate-idle-msg"]
            && !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    let messages = list_messages_for_session(&db, session_id.clone())
        .await
        .unwrap();
    assert!(messages
        .iter()
        .any(|m| m.role == "user" && m.content == "immediate-idle-msg"));
    assert!(messages
        .iter()
        .any(|m| m.role == "assistant" && m.content == "reply:immediate-idle-msg"));

    // Also verify remove_pending_message on a paused queue.
    let (msg, _) = acp_manager.pending_messages.enqueue(
        &session_id,
        PendingMessageInput {
            text: "to-remove".to_string(),
            ..Default::default()
        },
    );
    let removed_state =
        remove_pending_message(Some(sink.clone()), &acp_manager, session_id.clone(), msg.id)
            .unwrap();
    assert!(removed_state.items.is_empty());
}

#[tokio::test]
async fn cancelled_empty_turn_on_send_now_does_not_emit_prompt_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(true, true, false, false);
    transport.skip_first_delta.store(true, Ordering::SeqCst);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "slow-turn".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("first turn should start");

    let queued = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "urgent-msg".to_string(),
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
        session_id.clone(),
        msg_id,
    )
    .await
    .unwrap();

    t1.await.unwrap().unwrap();

    wait_until(Duration::from_secs(3), || {
        transport.prompts() == vec!["slow-turn", "urgent-msg"]
            && !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    assert!(
        sink.prompt_error_events().is_empty(),
        "cancelled turn with no text must not emit PromptUpdate::Error, got: {:?}",
        sink.prompt_error_events()
    );

    let messages = list_messages_for_session(&db, session_id.clone())
        .await
        .unwrap();
    assert!(messages
        .iter()
        .any(|m| m.role == "assistant" && m.content == "reply:urgent-msg"));
}

#[tokio::test]
async fn non_cancelled_empty_turn_still_emits_prompt_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = MockPendingTransport::new(false, false, false, false);
    transport.skip_first_delta.store(true, Ordering::SeqCst);
    let (session_id, _) = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id,
        "empty-turn".to_string(),
        None,
    )
    .await
    .unwrap();

    let errors = sink.prompt_error_events();
    assert_eq!(errors.len(), 1);
    assert!(
        errors[0].contains("Agent returned no text response (stopReason: end_turn)"),
        "unexpected error message: {}",
        errors[0]
    );
}

#[tokio::test]
async fn get_session_live_state_reports_running_while_pending_message_is_dispatching() {
    let acp_manager = Arc::new(AcpSessionManager::default());
    let session_id = "sess-dispatching-live-state".to_string();

    assert!(
        helix_core::service::get_session_live_state(&acp_manager, session_id.clone())
            .await
            .is_none()
    );

    acp_manager.pending_messages.enqueue(
        &session_id,
        PendingMessageInput {
            text: "queued follow-up".to_string(),
            ..Default::default()
        },
    );
    let (dequeued, _, _) = acp_manager
        .pending_messages
        .post_turn_transition(&session_id, true, false);
    assert!(dequeued.is_some());
    assert!(acp_manager.pending_messages.is_dispatching(&session_id));

    // Even before active_turns has inserted the turn, get_session_live_state reports is_running: true
    let live = helix_core::service::get_session_live_state(&acp_manager, session_id.clone())
        .await
        .expect("live state should be present while dispatching pending message");
    assert!(live.is_running);
    assert_eq!(live.completion_state.as_deref(), Some("running"));

    acp_manager.pending_messages.release_dispatching(&session_id);
    assert!(
        helix_core::service::get_session_live_state(&acp_manager, session_id)
            .await
            .is_none()
    );
}
