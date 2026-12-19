use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::service::{
    cancel_prompt, create_agent_connection, create_session, send_prompt, AcpSessionManager,
    CachedAcpSession,
};
use serde_json::{json, Value};
use tokio::sync::Notify;

struct MockPromptTransport {
    in_flight: AtomicUsize,
    max_in_flight: AtomicUsize,
    events: StdMutex<Vec<String>>,
    cancel_notifications: StdMutex<Vec<String>>,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
    cancel_received: Arc<Notify>,
    prompt_count: AtomicUsize,
    wait_for_cancel_on_first: bool,
}

impl MockPromptTransport {
    fn new(wait_for_cancel_on_first: bool) -> Arc<Self> {
        Arc::new(Self {
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            events: StdMutex::new(Vec::new()),
            cancel_notifications: StdMutex::new(Vec::new()),
            first_started: Arc::new(Notify::new()),
            release_first: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
            prompt_count: AtomicUsize::new(0),
            wait_for_cancel_on_first,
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
}

#[async_trait]
impl Transport for MockPromptTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
                if let Ok(mut list) = self.cancel_notifications.lock() {
                    list.push(message);
                }
                if let Ok(mut events) = self.events.lock() {
                    events.push("cancel".to_string());
                }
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

        let current = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_in_flight.fetch_max(current, Ordering::SeqCst);

        if let Ok(mut events) = self.events.lock() {
            events.push(format!("start:{}", prompt_text));
        }

        let mut stop_reason = "end_turn";
        if turn_num == 0 {
            self.first_started.notify_waiters();
            if self.wait_for_cancel_on_first {
                self.cancel_received.notified().await;
                stop_reason = "cancelled";
            } else {
                self.release_first.notified().await;
            }
        }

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

        if let Ok(mut events) = self.events.lock() {
            events.push(format!("end:{}", prompt_text));
        }
        self.in_flight.fetch_sub(1, Ordering::SeqCst);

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
    agent_id: &str,
    transport: Arc<dyn Transport>,
) -> String {
    let session = create_session(
        db,
        None,
        "Prompt Serialization Test".to_string(),
        Some(agent_id.to_string()),
    )
    .await
    .unwrap();

    let client = Arc::new(AcpClient::from_transport(transport));
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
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
            working_dir: std::env::temp_dir()
                .join(format!("helix-prompt-test-{}", session.id))
                .to_string_lossy()
                .to_string(),
            last_seen_memory_versions: Default::default(),
            memory_mcp_attached: false,
            memory_owner_effective: "helix".to_string(),
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );

    session.id
}

#[tokio::test]
async fn send_prompt_serializes_concurrent_calls_for_same_session() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "MockAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let transport = MockPromptTransport::new(false);
    let session_id =
        setup_session_with_transport(&db, &acp_manager, &agent.id, transport.clone()).await;

    let db1 = db.clone();
    let mgr1 = acp_manager.clone();
    let sid1 = session_id.clone();
    let first_task = tokio::spawn(async move {
        send_prompt(None, &db1, &mgr1, sid1, "first prompt".to_string(), None).await
    });

    // Wait until the first prompt has entered the transport.
    tokio::time::timeout(Duration::from_secs(2), transport.first_started.notified())
        .await
        .expect("first prompt should start");

    let db2 = db.clone();
    let mgr2 = acp_manager.clone();
    let sid2 = session_id.clone();
    let second_task = tokio::spawn(async move {
        send_prompt(None, &db2, &mgr2, sid2, "second prompt".to_string(), None).await
    });

    // Give the second task a chance to attempt acquiring the prompt lock.
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        transport.in_flight.load(Ordering::SeqCst),
        1,
        "second prompt must wait for first prompt to finish"
    );
    assert_eq!(
        transport.prompt_count.load(Ordering::SeqCst),
        1,
        "only first prompt should have reached transport while in flight"
    );

    // Release the first prompt and verify both complete strictly sequentially.
    transport.release_first.notify_waiters();

    first_task.await.unwrap().expect("first prompt succeeds");
    second_task.await.unwrap().expect("second prompt succeeds");

    assert_eq!(
        transport.max_in_flight.load(Ordering::SeqCst),
        1,
        "transport must never see overlapping session/prompt calls"
    );
    let events = transport.events.lock().unwrap().clone();
    assert_eq!(
        events,
        vec![
            "start:first prompt",
            "end:first prompt",
            "start:second prompt",
            "end:second prompt",
        ]
    );
}

#[tokio::test]
async fn cancel_prompt_is_non_blocking_while_send_prompt_holds_lock() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "MockAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let transport = MockPromptTransport::new(true);
    let session_id =
        setup_session_with_transport(&db, &acp_manager, &agent.id, transport.clone()).await;

    let db1 = db.clone();
    let mgr1 = acp_manager.clone();
    let sid1 = session_id.clone();
    let first_task = tokio::spawn(async move {
        send_prompt(None, &db1, &mgr1, sid1, "active turn".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(2), transport.first_started.notified())
        .await
        .expect("first turn should start");

    // Queue a second prompt (e.g. a "Send now" follow-up) that blocks on the per-session lock.
    let db2 = db.clone();
    let mgr2 = acp_manager.clone();
    let sid2 = session_id.clone();
    let second_task = tokio::spawn(async move {
        send_prompt(None, &db2, &mgr2, sid2, "queued turn".to_string(), None).await
    });

    tokio::time::sleep(Duration::from_millis(40)).await;

    // cancel_prompt MUST NOT wait on session_prompt_locks; it must deliver session/cancel immediately.
    tokio::time::timeout(
        Duration::from_secs(2),
        cancel_prompt(None, &acp_manager, session_id.clone()),
    )
    .await
    .expect("cancel_prompt should not block on session_prompt_locks")
    .expect("cancel_prompt should succeed");

    first_task
        .await
        .unwrap()
        .expect("cancelled turn should settle cleanly");
    second_task
        .await
        .unwrap()
        .expect("queued turn should run after cancelled turn settles");

    assert_eq!(transport.cancel_notifications.lock().unwrap().len(), 1);
    assert_eq!(transport.max_in_flight.load(Ordering::SeqCst), 1);
    let events = transport.events.lock().unwrap().clone();
    assert_eq!(
        events,
        vec![
            "start:active turn",
            "cancel",
            "end:active turn",
            "start:queued turn",
            "end:queued turn",
        ]
    );
}

#[tokio::test]
async fn send_prompt_runs_concurrently_across_different_sessions() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "MockAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let transport_a = MockPromptTransport::new(false);
    let transport_b = MockPromptTransport::new(false);
    // Do not pause session B's first turn by bumping prompt_count to 1.
    transport_b.prompt_count.store(1, Ordering::SeqCst);

    let session_a =
        setup_session_with_transport(&db, &acp_manager, &agent.id, transport_a.clone()).await;
    let session_b =
        setup_session_with_transport(&db, &acp_manager, &agent.id, transport_b.clone()).await;

    let db_a = db.clone();
    let mgr_a = acp_manager.clone();
    let sid_a = session_a.clone();
    let task_a = tokio::spawn(async move {
        send_prompt(None, &db_a, &mgr_a, sid_a, "session A turn".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(2), transport_a.first_started.notified())
        .await
        .expect("session A turn should start");

    // Session B must complete immediately without being blocked by session A's prompt lock.
    tokio::time::timeout(
        Duration::from_secs(2),
        send_prompt(
            None,
            &db,
            &acp_manager,
            session_b,
            "session B turn".to_string(),
            None,
        ),
    )
    .await
    .expect("session B should not be blocked by session A")
    .expect("session B prompt should succeed");

    // Session A is still in-flight until released.
    assert_eq!(transport_a.in_flight.load(Ordering::SeqCst), 1);

    transport_a.release_first.notify_waiters();
    task_a
        .await
        .unwrap()
        .expect("session A prompt should succeed");
}
