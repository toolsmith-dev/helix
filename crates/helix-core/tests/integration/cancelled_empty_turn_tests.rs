use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::pending_messages::PendingMessageInput;
use helix_core::service::{
    cancel_prompt_for_session, create_agent_connection, create_session, enqueue_pending_message,
    get_pending_messages, list_messages_for_session, send_pending_message_now, send_prompt,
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

    fn prompt_updates(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == "prompt-update")
            .map(|(_, payload)| payload.clone())
            .collect()
    }

    fn prompt_error_messages(&self) -> Vec<String> {
        self.prompt_updates()
            .into_iter()
            .filter_map(|payload| {
                if payload.get("type")?.as_str()? == "error" {
                    payload.get("message")?.as_str().map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect()
    }

    fn prompt_stop_reasons(&self) -> Vec<String> {
        self.prompt_updates()
            .into_iter()
            .filter_map(|payload| {
                if payload.get("type")?.as_str()? == "stop" {
                    payload.get("stopReason")?.as_str().map(|s| s.to_string())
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

struct EmptyTurnMockTransport {
    first_stop_reason: String,
    wait_for_cancel_on_first: bool,
    emit_text_on_first: bool,
    prompts_seen: StdMutex<Vec<String>>,
    prompt_count: AtomicUsize,
    first_started: Arc<Notify>,
    cancel_received: Arc<Notify>,
}

impl EmptyTurnMockTransport {
    fn new(
        first_stop_reason: &str,
        wait_for_cancel_on_first: bool,
        emit_text_on_first: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            first_stop_reason: first_stop_reason.to_string(),
            wait_for_cancel_on_first,
            emit_text_on_first,
            prompts_seen: StdMutex::new(Vec::new()),
            prompt_count: AtomicUsize::new(0),
            first_started: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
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
impl Transport for EmptyTurnMockTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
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

        let stop_reason = if turn_num == 0 {
            if self.wait_for_cancel_on_first {
                self.first_started.notify_waiters();
                self.cancel_received.notified().await;
            }
            if self.emit_text_on_first {
                on_notification(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "acp-empty-turn-session",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {
                                    "type": "text",
                                    "text": format!("reply:{}", prompt_text)
                                }
                            }
                        }
                    })
                    .to_string(),
                );
            }
            self.first_stop_reason.clone()
        } else {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-empty-turn-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": format!("reply:{}", prompt_text)
                            }
                        }
                    }
                })
                .to_string(),
            );
            "end_turn".to_string()
        };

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
) -> String {
    let agent = create_agent_connection(
        db,
        "EmptyTurnMockAgent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        db,
        None,
        "Empty Turn Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    let client = Arc::new(AcpClient::from_transport(transport));
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        CachedAcpSession {
            agent_id: agent.id,
            client,
            acp_session_id: "acp-empty-turn-session".to_string(),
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
                .join(format!("helix-empty-turn-test-{}", session.id))
                .to_string_lossy()
                .to_string(),
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );

    session.id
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

#[tokio::test]
async fn cancelled_empty_turn_suppresses_no_text_response_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = EmptyTurnMockTransport::new("cancelled", true, false);
    let session_id = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

    let first_started = transport.first_started.notified();
    let db_t1 = db.clone();
    let mgr_t1 = Arc::clone(&acp_manager);
    let sink_t1: Option<Arc<dyn EventSink>> = Some(sink.clone());
    let sid_t1 = session_id.clone();
    let t1 = tokio::spawn(async move {
        send_prompt(sink_t1, &db_t1, &mgr_t1, sid_t1, "turn-to-cancel".to_string(), None).await
    });

    tokio::time::timeout(Duration::from_secs(3), first_started)
        .await
        .expect("turn should start");

    cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp_manager, session_id.clone())
        .await
        .unwrap();

    t1.await.unwrap().unwrap();

    assert!(
        sink.prompt_error_messages().is_empty(),
        "cancelled empty turn must not emit PromptUpdate::Error, got: {:?}",
        sink.prompt_error_messages()
    );
    assert_eq!(sink.prompt_stop_reasons(), vec!["cancelled"]);

    let messages = list_messages_for_session(&db, session_id).await.unwrap();
    assert!(
        !messages.iter().any(|m| m.role == "assistant"),
        "empty cancelled turn should not persist an assistant message"
    );
}

#[tokio::test]
async fn canceled_spelling_empty_turn_also_suppresses_no_text_response_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = EmptyTurnMockTransport::new("canceled", false, false);
    let session_id = setup_session_with_transport(&db, &acp_manager, transport).await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id,
        "canceled-turn".to_string(),
        None,
    )
    .await
    .unwrap();

    assert!(
        sink.prompt_error_messages().is_empty(),
        "canceled empty turn must not emit PromptUpdate::Error, got: {:?}",
        sink.prompt_error_messages()
    );
    assert_eq!(sink.prompt_stop_reasons(), vec!["canceled"]);
}

#[tokio::test]
async fn send_now_cancelling_empty_turn_drains_priority_message_without_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = EmptyTurnMockTransport::new("cancelled", true, false);
    let session_id = setup_session_with_transport(&db, &acp_manager, transport.clone()).await;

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
        .expect("turn 1 should start");

    let state = enqueue_pending_message(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        PendingMessageInput {
            text: "urgent-follow-up".to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let urgent_id = state.items[0].id.clone();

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
        transport.prompts() == vec!["slow-turn", "urgent-follow-up"]
            && !acp_manager.pending_messages.is_dispatching(&session_id)
    })
    .await;

    assert!(
        sink.prompt_error_messages().is_empty(),
        "Send now cancelling an empty turn must not emit PromptUpdate::Error, got: {:?}",
        sink.prompt_error_messages()
    );
    assert_eq!(sink.prompt_stop_reasons(), vec!["cancelled", "end_turn"]);
    assert!(get_pending_messages(&acp_manager, session_id.clone())
        .items
        .is_empty());

    let messages = list_messages_for_session(&db, session_id).await.unwrap();
    assert!(messages
        .iter()
        .any(|m| m.role == "assistant" && m.content == "reply:urgent-follow-up"));
}

#[tokio::test]
async fn non_cancelled_empty_turn_still_emits_no_text_response_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = EmptyTurnMockTransport::new("end_turn", false, false);
    let session_id = setup_session_with_transport(&db, &acp_manager, transport).await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id,
        "silent-turn".to_string(),
        None,
    )
    .await
    .unwrap();

    let errors = sink.prompt_error_messages();
    assert_eq!(errors.len(), 1, "expected exactly one PromptUpdate::Error");
    assert!(
        errors[0].contains("Agent returned no text response (stopReason: end_turn)"),
        "unexpected error message: {}",
        errors[0]
    );
    assert_eq!(sink.prompt_stop_reasons(), vec!["end_turn"]);
}
