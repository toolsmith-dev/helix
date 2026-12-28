use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::PlanEntry;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::{Db, init_memory_db};
use helix_core::events::EventSink;
use helix_core::service::{
    AcpSessionManager, CachedAcpSession, create_agent_connection, create_session,
    list_messages_for_session, send_prompt,
};
use serde_json::{Value, json};

const ROOT_ACP_SESSION_ID: &str = "acp-plan-partial-frame-session";

#[derive(Default)]
struct RecordingEventSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn plan_updates(&self) -> Vec<Vec<PlanEntry>> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, payload)| {
                name == "prompt-update"
                    && payload.get("type").and_then(|v| v.as_str()) == Some("plan")
            })
            .map(|(_, payload)| {
                serde_json::from_value::<Vec<PlanEntry>>(
                    payload.get("entries").cloned().unwrap_or(Value::Null),
                )
                .expect("plan prompt-update entries should parse as PlanEntry")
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

struct PlanFramesMockTransport {
    frames: Vec<Value>,
    emitted: StdMutex<bool>,
}

impl PlanFramesMockTransport {
    fn new(frames: Vec<Value>) -> Arc<Self> {
        Arc::new(Self {
            frames,
            emitted: StdMutex::new(false),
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
impl Transport for PlanFramesMockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let req_id = Self::extract_id(&request);
        Ok(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }).to_string())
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
        let mut emitted = self.emitted.lock().unwrap();
        if !*emitted {
            *emitted = true;
            for entries in &self.frames {
                on_notification(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": ROOT_ACP_SESSION_ID,
                            "update": {
                                "sessionUpdate": "plan",
                                "entries": entries,
                            }
                        }
                    })
                    .to_string(),
                );
            }
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": ROOT_ACP_SESSION_ID,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": "plan turn complete"
                            }
                        }
                    }
                })
                .to_string(),
            );
        }
        drop(emitted);
        Ok(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "stopReason": "end_turn" }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

fn entry(content: &str, status: &str) -> PlanEntry {
    PlanEntry {
        content: content.to_string(),
        status: status.to_string(),
        priority: Some("medium".to_string()),
    }
}

fn plan_json(content: &str, status: &str) -> Value {
    json!({ "content": content, "status": status, "priority": "medium" })
}

async fn setup_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    transport: Arc<dyn Transport>,
    agent_name: &str,
    agent_config: &str,
) -> String {
    let agent = create_agent_connection(
        db,
        agent_name.to_string(),
        "stdio".to_string(),
        agent_config.to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        db,
        None,
        "Plan Partial Frame Test".to_string(),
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
            acp_session_id: ROOT_ACP_SESSION_ID.to_string(),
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
                .join(format!("helix-plan-partial-test-{}", session.id))
                .to_string_lossy()
                .to_string(),
            last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
        },
    );

    session.id
}

async fn persisted_plan_messages(db: &Db, session_id: &str) -> Vec<Vec<PlanEntry>> {
    list_messages_for_session(db, session_id.to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|m| m.role == "plan")
        .map(|m| serde_json::from_str::<Vec<PlanEntry>>(&m.content).unwrap())
        .collect()
}

#[tokio::test]
async fn omp_partial_todo_reminder_plan_frame_keeps_completed_entries() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "in_progress"),
            plan_json("Add tests", "pending"),
        ]),
        // OMP stop-time todo_reminder frame: exactly the unfinished todos in
        // the same order and statuses.
        json!([
            plan_json("Fix parser", "in_progress"),
            plan_json("Add tests", "pending"),
        ]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "work the plan".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected_merged = vec![
        entry("Inspect logs", "completed"),
        entry("Fix parser", "in_progress"),
        entry("Add tests", "pending"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(
        updates.len(),
        2,
        "expected one prompt-update plan per incoming plan frame, got: {:?}",
        updates
    );
    assert_eq!(
        updates[0],
        vec![
            entry("Inspect logs", "completed"),
            entry("Fix parser", "in_progress"),
            entry("Add tests", "pending"),
        ]
    );
    assert_eq!(
        updates[1], expected_merged,
        "partial todo_reminder frame must keep completed entries and order without duplicating or corrupting entries"
    );

    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(
        persisted.len(),
        1,
        "expected one persisted role=plan message"
    );
    assert_eq!(
        persisted[0], expected_merged,
        "persisted role=plan message must use the preserved plan"
    );
}

#[tokio::test]
async fn omp_empty_plan_frame_clears_the_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "in_progress"),
        ]),
        // OMP todo_auto_clear / empty full plan.
        json!([]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "clear the plan".to_string(),
        None,
    )
    .await
    .unwrap();

    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[0],
        vec![
            entry("Inspect logs", "completed"),
            entry("Fix parser", "in_progress"),
        ]
    );
    assert!(
        updates[1].is_empty(),
        "empty [] plan frame must clear the live plan, got: {:?}",
        updates[1]
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert!(
        persisted.is_empty(),
        "an emptied plan is not persisted as a role=plan message"
    );
}

#[tokio::test]
async fn omp_full_plan_frame_with_removal_and_rename_replaces_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "in_progress"),
            plan_json("Add tests", "pending"),
        ]),
        // Full snapshot: removes "Add tests", renames "Fix parser".
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Rewrite parser", "in_progress"),
        ]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "replan".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![
        entry("Inspect logs", "completed"),
        entry("Rewrite parser", "in_progress"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "a full plan frame with removed/renamed entries must replace, not keep stale entries"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn non_omp_partial_subset_plan_frame_replaces_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "in_progress"),
            plan_json("Add tests", "pending"),
        ]),
        json!([
            plan_json("Fix parser", "in_progress"),
            plan_json("Add tests", "pending"),
        ]),
    ]);
    let session_id = setup_session(&db, &acp_manager, transport, "Generic Mock Agent", "{}").await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "work the plan".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![
        entry("Fix parser", "in_progress"),
        entry("Add tests", "pending"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "non-OMP plan frames are full snapshots and must replace even when subset-shaped"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn omp_full_plan_frame_removing_pending_entry_replaces_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "pending"),
            plan_json("Fix parser", "pending"),
        ]),
        // Full snapshot after removing "Fix parser" with no completed entries.
        json!([plan_json("Inspect logs", "pending")]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "remove the pending task".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![entry("Inspect logs", "pending")];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "a full plan frame removing unfinished entries must replace and drop them"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn omp_reordered_unfinished_plan_frame_replaces_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "pending"),
            plan_json("Add tests", "pending"),
        ]),
        // Same unfinished entries as known, but reordered: a full snapshot.
        json!([
            plan_json("Add tests", "pending"),
            plan_json("Fix parser", "pending"),
        ]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "reorder the plan".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![
        entry("Add tests", "pending"),
        entry("Fix parser", "pending"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "a reordered unfinished frame is not an exact reminder and must replace"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn omp_status_changed_unfinished_plan_frame_replaces_known_plan() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Inspect logs", "completed"),
            plan_json("Fix parser", "pending"),
        ]),
        // Same unfinished entry as known, but its status changed: a full snapshot.
        json!([plan_json("Fix parser", "in_progress")]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "start the task".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![entry("Fix parser", "in_progress")];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "an unfinished frame with a changed status is not an exact reminder and must replace"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn omp_exact_reminder_with_duplicate_contents_preserves_completed_entry() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Run tests", "completed"),
            plan_json("Run tests", "pending"),
        ]),
        // Exact unfinished sequence with duplicate content: must keep known as-is.
        json!([plan_json("Run tests", "pending")]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "keep the duplicate plan".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![
        entry("Run tests", "completed"),
        entry("Run tests", "pending"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "exact reminder with duplicate contents must not corrupt the completed entry"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}

#[tokio::test]
async fn omp_exact_reminder_with_duplicate_contents_preserves_statuses_in_order() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingEventSink::new();
    let transport = PlanFramesMockTransport::new(vec![
        json!([
            plan_json("Run tests", "pending"),
            plan_json("Run tests", "in_progress"),
        ]),
        // Identical duplicate-content unfinished sequence: both statuses survive.
        json!([
            plan_json("Run tests", "pending"),
            plan_json("Run tests", "in_progress"),
        ]),
    ]);
    let session_id = setup_session(
        &db,
        &acp_manager,
        transport,
        "OMP Mock Agent",
        r#"{"command":"omp"}"#,
    )
    .await;

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session_id.clone(),
        "keep the duplicate statuses".to_string(),
        None,
    )
    .await
    .unwrap();

    let expected = vec![
        entry("Run tests", "pending"),
        entry("Run tests", "in_progress"),
    ];
    let updates = sink.plan_updates();
    assert_eq!(updates.len(), 2);
    assert_eq!(
        updates[1], expected,
        "exact reminder with duplicate contents must preserve both statuses in order"
    );
    let persisted = persisted_plan_messages(&db, &session_id).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0], expected);
}
