use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::app_control::workspace::{handle_create_session, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::{
    list_pending_captain_events, CaptainChildEventKind, CaptainPendingChildEvent,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::{EventHub, EventSink};
use helix_core::host_resources::HostResourceMetrics;
use helix_core::models::{
    AgentConnection, Session, SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER, SESSION_KIND_PLANNING,
    SESSION_KIND_STANDARD,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, CachedAcpSession};
use helix_core::ui_preferences::UiSettings;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_core::workstream_governor::{
    QueuedWorkstreamPayload, SubmitWorkstreamOutcome, WorkstreamLaunchRequest,
};
use serde_json::{json, Map, Value};

const BROKEN_AGENT_TOKEN: &str = "helix_nonexistent_agent_binary_xyz_999";
const FAILURE_SUMMARY_MAX_CHARS: usize = 600;

#[derive(Default)]
struct RecordingSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn failed_child_events(&self, child_id: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, payload)| {
                name == "captain-child-event"
                    && payload.get("childSessionId").and_then(Value::as_str) == Some(child_id)
                    && payload.get("eventKind").and_then(Value::as_str) == Some("failed")
            })
            .map(|(_, payload)| payload.clone())
            .collect()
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

struct DualSink {
    hub: Arc<EventHub>,
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl EventSink for DualSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload.clone()));
        self.hub.emit(event, payload);
    }
}

enum MockPromptBehavior {
    Success,
    Error(String),
}

struct MockPromptTransport {
    behavior: MockPromptBehavior,
}

#[async_trait]
impl Transport for MockPromptTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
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
        let parsed: Value = serde_json::from_str(&request).unwrap_or(Value::Null);
        let req_id = parsed.get("id").and_then(Value::as_u64).unwrap_or(1);
        let method = parsed
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("");
        if method != "session/prompt" {
            return Ok(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }).to_string());
        }
        match &self.behavior {
            MockPromptBehavior::Success => {
                on_notification(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "acp-preturn-child",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "completed successfully" }
                            }
                        }
                    })
                    .to_string(),
                );
                Ok(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "stopReason": "end_turn" }
                })
                .to_string())
            }
            MockPromptBehavior::Error(message) => Ok(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32000, "message": message }
            })
            .to_string()),
        }
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

struct TempDir {
    path: std::path::PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let unique = format!(
            "{}-{}-{}",
            prefix,
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn calm_metrics() -> HostResourceMetrics {
    let gib = 1024 * 1024 * 1024;
    HostResourceMetrics::from_raw(20.0, 8, 32 * gib, 10 * gib, 22 * gib)
}

fn mark_session_active_turn(acp_manager: &AcpSessionManager, session_id: &str) {
    let mut map = acp_manager.active_turns.lock().unwrap();
    map.insert(
        session_id.to_string(),
        ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 0,
            streaming_text: Arc::new(StdMutex::new(String::new())),
            streaming_thought: Arc::new(StdMutex::new(String::new())),
            tool_calls: Arc::new(StdMutex::new(Vec::new())),
            plan: Arc::new(StdMutex::new(Vec::new())),
            subagents: Arc::new(StdMutex::new(Vec::new())),
            compactions: Arc::new(StdMutex::new(Vec::new())),
        },
    );
}

async fn wait_for<F, Fut>(deadline: Duration, label: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let started = Instant::now();
    loop {
        if check().await {
            return;
        }
        assert!(
            started.elapsed() < deadline,
            "timed out waiting for {label}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn create_broken_agent(db: &Db) -> AgentConnection {
    service::create_agent_connection(
        db,
        "Broken Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": BROKEN_AGENT_TOKEN }).to_string(),
        None,
    )
    .await
    .expect("create broken agent")
}

async fn create_captain(db: &Db, agent_id: Option<String>) -> Session {
    service::create_session_with_worker_and_kind(
        db,
        None,
        "Workspace Captain".to_string(),
        agent_id,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain")
}

async fn configure_governor(db: &Db, acp: &Arc<AcpSessionManager>, max_workstreams: u32) {
    acp.workstream_governor.set_metrics_override(Some(calm_metrics()));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));
    service::update_ui_settings(
        db,
        UiSettings {
            max_concurrent_local_workstreams: max_workstreams,
            resource_guard_max_ram_percent: 0,
            resource_guard_max_cpu_percent: 0,
            resource_guard_min_free_disk_gb: 0,
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save ui settings");
}

fn make_cached_session(
    transport: Arc<dyn Transport>,
    agent_id: &str,
    acp_session_id: &str,
    working_dir: &str,
) -> CachedAcpSession {
    CachedAcpSession {
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: acp_session_id.to_string(),
        agent_id: agent_id.to_string(),
        working_dir: working_dir.to_string(),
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
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    }
}

async fn setup_cached_child(
    behavior: MockPromptBehavior,
) -> (Db, Arc<AcpSessionManager>, Session, Session, TempDir) {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    let agent = service::create_agent_connection(
        &db,
        "Mock Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .expect("create agent");
    let captain = create_captain(&db, Some(agent.id.clone())).await;
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Cached Child".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create child");
    let temp_dir = TempDir::new("helix-child-preturn");
    let transport: Arc<dyn Transport> = Arc::new(MockPromptTransport { behavior });
    let cached = make_cached_session(
        transport,
        &agent.id,
        "acp-preturn-child",
        &temp_dir.path.to_string_lossy(),
    );
    acp.sessions.lock().await.insert(child.id.clone(), cached);
    (db, acp, captain, child, temp_dir)
}

#[tokio::test]
async fn create_session_initial_prompt_failure_notifies_captain_for_standard_and_lightweight_children() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    configure_governor(&db, &acp, 3).await;

    let broken_agent = create_broken_agent(&db).await;
    let captain = create_captain(&db, Some(broken_agent.id.clone())).await;

    let sink_impl = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_impl.clone();
    let app_control = AppControlManager::with_timeout(Duration::from_secs(5));
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink),
        calling_session_id: Some(&captain.id),
    };

    let mut standard_args = Map::new();
    standard_args.insert("title".to_string(), json!("Broken Child"));
    standard_args.insert("agentId".to_string(), json!(broken_agent.id));
    standard_args.insert("prompt".to_string(), json!("start work"));
    let standard_res = handle_create_session(&ctx, &standard_args)
        .await
        .expect("create standard child");
    assert_eq!(standard_res["promptDispatched"], json!(true));
    let standard_id = standard_res["session"]["id"]
        .as_str()
        .expect("standard session id")
        .to_string();

    let mut helper_args = Map::new();
    helper_args.insert("title".to_string(), json!("Broken Helper"));
    helper_args.insert("agentId".to_string(), json!(broken_agent.id));
    helper_args.insert("prompt".to_string(), json!("triage logs"));
    helper_args.insert("lightweight".to_string(), json!(true));
    let helper_res = handle_create_session(&ctx, &helper_args)
        .await
        .expect("create lightweight helper");
    assert_eq!(helper_res["promptDispatched"], json!(true));
    let helper_id = helper_res["session"]["id"]
        .as_str()
        .expect("helper session id")
        .to_string();

    wait_for(
        Duration::from_secs(15),
        "standard and helper pre-turn failures",
        || async {
            let standard_failed = service::get_session(&db, standard_id.clone())
                .await
                .map(|s| s.completion_state.as_deref() == Some("failed"))
                .unwrap_or(false);
            let helper_failed = service::get_session(&db, helper_id.clone())
                .await
                .map(|s| s.completion_state.as_deref() == Some("failed"))
                .unwrap_or(false);
            let pending_ready = list_pending_captain_events(&db, Some(&captain.id), false)
                .await
                .map(|rows| {
                    rows.iter()
                        .filter(|r| r.event_kind == "error" && r.status == "pending")
                        .count()
                        == 2
                })
                .unwrap_or(false);
            standard_failed && helper_failed && pending_ready
        },
    )
    .await;

    let standard = service::get_session(&db, standard_id.clone())
        .await
        .expect("fetch standard child");
    assert_eq!(standard.completion_state.as_deref(), Some("failed"));
    assert!(standard
        .completion_error
        .as_deref()
        .is_some_and(|e| !e.trim().is_empty()));
    let helper = service::get_session(&db, helper_id.clone())
        .await
        .expect("fetch helper");
    assert_eq!(helper.session_kind, SESSION_KIND_HELPER);
    assert_eq!(helper.completion_state.as_deref(), Some("failed"));
    assert!(helper
        .completion_error
        .as_deref()
        .is_some_and(|e| !e.trim().is_empty()));

    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    let error_rows: Vec<_> = pending
        .iter()
        .filter(|r| r.event_kind == "error")
        .collect();
    assert_eq!(error_rows.len(), 2, "pending rows: {:?}", pending);

    for (child_id, child) in [(&standard_id, &standard), (&helper_id, &helper)] {
        let row = error_rows
            .iter()
            .find(|r| r.child_session_id == *child_id)
            .expect("pending error row for child");
        let event: CaptainPendingChildEvent =
            serde_json::from_str(&row.payload_json).expect("parse pending payload");
        assert_eq!(event.event_kind, CaptainChildEventKind::Error);
        let summary = event.summary.expect("failure summary");
        assert!(
            summary.contains("Child session failed"),
            "unexpected summary: {summary}"
        );
        assert!(
            summary.contains(BROKEN_AGENT_TOKEN),
            "summary should include ACP spawn error: {summary}"
        );
        assert!(
            summary.chars().count() <= FAILURE_SUMMARY_MAX_CHARS,
            "summary not bounded: {} chars",
            summary.chars().count()
        );
        if let Some(category) = child.failure_category.as_deref() {
            assert!(
                summary.contains(category),
                "summary should include failure category {category}: {summary}"
            );
        }

        let ui_events = sink_impl.failed_child_events(child_id);
        assert_eq!(
            ui_events.len(),
            1,
            "expected exactly one failed UI event for {child_id}: {ui_events:?}"
        );
        assert_eq!(ui_events[0]["captainSessionId"], json!(captain.id));
        assert_eq!(
            ui_events[0]["summary"].as_str(),
            Some(summary.as_str()),
            "UI summary should match durable event summary"
        );
    }
}

#[tokio::test]
async fn remote_bound_child_disabled_worker_failure_notifies_captain_once() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    let captain = create_captain(&db, None).await;
    let worker = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Disabled Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:19999".to_string(),
            enabled: false,
            ..Default::default()
        },
    )
    .await
    .expect("create disabled worker node");
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Remote Bound Child".to_string(),
        None,
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create remote child");
    sqlx::query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(&worker.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("bind disabled worker node");

    let hub = Arc::new(EventHub::with_default_capacity());
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let dual_sink: Arc<dyn EventSink> = Arc::new(DualSink {
        hub: Arc::clone(&hub),
        events: Arc::clone(&recorded),
    });
    acp.captain_manager
        .start_event_watcher(
            db.clone(),
            Arc::clone(&acp),
            hub.subscribe(),
            Some(Arc::clone(&dual_sink)),
        )
        .await;

    let err = service::send_prompt(
        Some(dual_sink.clone()),
        &db,
        &acp,
        child.id.clone(),
        "run remotely".to_string(),
        None,
    )
    .await
    .expect_err("remote-bound prompt should fail on disabled worker node");
    assert!(
        err.contains("Disabled Worker") && err.contains("disabled"),
        "expected disabled worker error, got: {err}"
    );

    let updated = service::get_session(&db, child.id.clone())
        .await
        .expect("fetch child");
    assert_eq!(updated.completion_state.as_deref(), Some("failed"));

    wait_for(
        Duration::from_secs(5),
        "watcher durable error event for remote child failure",
        || async {
            list_pending_captain_events(&db, Some(&captain.id), false)
                .await
                .map(|rows| {
                    rows.iter()
                        .any(|r| r.event_kind == "error" && r.child_session_id == child.id)
                })
                .unwrap_or(false)
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    let error_rows: Vec<_> = pending
        .iter()
        .filter(|r| r.event_kind == "error" && r.child_session_id == child.id)
        .collect();
    assert_eq!(
        error_rows.len(),
        1,
        "remote-bound failure must enqueue exactly one durable error event: {:?}",
        pending
    );
    let event: CaptainPendingChildEvent =
        serde_json::from_str(&error_rows[0].payload_json).expect("parse pending payload");
    assert_eq!(event.event_kind, CaptainChildEventKind::Error);
    let summary = event.summary.expect("failure summary");
    assert!(
        summary.contains("Disabled Worker") && summary.contains("disabled"),
        "summary should include worker node error: {summary}"
    );

    let events = recorded.lock().unwrap().clone();
    let failed_events: Vec<_> = events
        .iter()
        .filter(|(name, payload)| {
            name == "captain-child-event"
                && payload.get("childSessionId").and_then(Value::as_str)
                    == Some(child.id.as_str())
                && payload.get("eventKind").and_then(Value::as_str) == Some("failed")
        })
        .collect();
    assert_eq!(
        failed_events.len(),
        1,
        "remote-bound failure must emit exactly one failed UI event: {:?}",
        failed_events
    );
    assert_eq!(
        failed_events[0].1["summary"].as_str(),
        Some(summary.as_str())
    );
}

#[tokio::test]
async fn queued_initial_prompt_drain_failure_notifies_captain_once() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    configure_governor(&db, &acp, 1).await;

    let broken_agent = create_broken_agent(&db).await;
    let captain = create_captain(&db, Some(broken_agent.id.clone())).await;
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Queued Failing Child".to_string(),
        Some(broken_agent.id.clone()),
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create queued child");
    service::create_message(
        &db,
        child.id.clone(),
        "user".to_string(),
        "queued prompt".to_string(),
        None,
    )
    .await
    .expect("persist prompt message");

    let busy = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Busy Slot".to_string(),
        Some(broken_agent.id.clone()),
        None,
        Some(SESSION_KIND_STANDARD.to_string()),
    )
    .await
    .expect("create busy session");
    mark_session_active_turn(&acp, &busy.id);

    let sink_impl = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_impl.clone();
    let outcome = acp
        .workstream_governor
        .submit_or_enqueue(
            Some(sink.clone()),
            db.clone(),
            Arc::clone(&acp),
            WorkstreamLaunchRequest {
                session_id: child.id.clone(),
                title: child.title.clone(),
                project_id: None,
                project_name: None,
                parent_session_id: child.parent_session_id.clone(),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: Some(captain.id.clone()),
                payload: QueuedWorkstreamPayload::SessionPrompt {
                    prompt: "queued prompt".to_string(),
                },
            },
        )
        .await
        .expect("submit queued child");
    assert!(
        matches!(outcome, SubmitWorkstreamOutcome::Queued(_)),
        "expected child prompt to queue, got {:?}",
        outcome
    );
    assert!(
        sink_impl.failed_child_events(&child.id).is_empty(),
        "queued prompt must not emit a failure before it runs"
    );

    let force_res =
        service::force_start_queued_workstream(Some(sink.clone()), db.clone(), Arc::clone(&acp), child.id.clone())
            .await
            .expect("force start queued child");
    assert_eq!(force_res.action, "force_started");

    wait_for(
        Duration::from_secs(15),
        "drained queued child pre-turn failure",
        || async {
            let failed = service::get_session(&db, child.id.clone())
                .await
                .map(|s| s.completion_state.as_deref() == Some("failed"))
                .unwrap_or(false);
            let pending_ready = list_pending_captain_events(&db, Some(&captain.id), false)
                .await
                .map(|rows| {
                    rows.iter()
                        .any(|r| r.event_kind == "error" && r.child_session_id == child.id)
                })
                .unwrap_or(false);
            failed && pending_ready
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    assert_eq!(
        pending
            .iter()
            .filter(|r| r.event_kind == "error" && r.child_session_id == child.id)
            .count(),
        1,
        "queued drain failure must enqueue exactly one durable error event: {:?}",
        pending
    );
    assert_eq!(
        sink_impl.failed_child_events(&child.id).len(),
        1,
        "queued drain failure must emit exactly one failed UI event"
    );
}

#[tokio::test]
async fn normal_failed_turn_does_not_duplicate_captain_error_event() {
    let (db, acp, captain, child, _temp_dir) = setup_cached_child(MockPromptBehavior::Error(
        "mock provider exploded".to_string(),
    ))
    .await;
    let hub = Arc::new(EventHub::with_default_capacity());
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let dual_sink: Arc<dyn EventSink> = Arc::new(DualSink {
        hub: Arc::clone(&hub),
        events: Arc::clone(&recorded),
    });
    acp.captain_manager
        .start_event_watcher(
            db.clone(),
            Arc::clone(&acp),
            hub.subscribe(),
            Some(Arc::clone(&dual_sink)),
        )
        .await;

    let err = service::send_prompt(
        Some(dual_sink.clone()),
        &db,
        &acp,
        child.id.clone(),
        "run turn".to_string(),
        None,
    )
    .await
    .expect_err("mock prompt error should fail the turn");
    assert!(
        err.contains("mock provider exploded"),
        "unexpected turn error: {err}"
    );

    wait_for(
        Duration::from_secs(5),
        "watcher durable error event for failed turn",
        || async {
            list_pending_captain_events(&db, Some(&captain.id), false)
                .await
                .map(|rows| {
                    rows.iter()
                        .any(|r| r.event_kind == "error" && r.child_session_id == child.id)
                })
                .unwrap_or(false)
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let events = recorded.lock().unwrap().clone();
    let failed_events: Vec<_> = events
        .iter()
        .filter(|(name, payload)| {
            name == "captain-child-event"
                && payload.get("childSessionId").and_then(Value::as_str)
                    == Some(child.id.as_str())
                && payload.get("eventKind").and_then(Value::as_str) == Some("failed")
        })
        .collect();
    assert_eq!(
        failed_events.len(),
        1,
        "normal failed turn must notify Captain exactly once, events: {:?}",
        failed_events
    );
    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    assert_eq!(
        pending
            .iter()
            .filter(|r| r.event_kind == "error" && r.child_session_id == child.id)
            .count(),
        1,
        "normal failed turn must persist exactly one error event: {:?}",
        pending
    );
    let updated = service::get_session(&db, child.id.clone())
        .await
        .expect("fetch child");
    assert_eq!(updated.completion_state.as_deref(), Some("failed"));
}

#[tokio::test]
async fn successful_child_turn_does_not_emit_captain_error_event() {
    let (db, acp, captain, child, _temp_dir) =
        setup_cached_child(MockPromptBehavior::Success).await;
    let sink_impl = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_impl.clone();

    service::send_prompt(
        Some(sink.clone()),
        &db,
        &acp,
        child.id.clone(),
        "run turn".to_string(),
        None,
    )
    .await
    .expect("successful prompt should complete");

    let updated = service::get_session(&db, child.id.clone())
        .await
        .expect("fetch child");
    assert_eq!(updated.completion_state.as_deref(), Some("completed"));
    assert!(
        sink_impl.failed_child_events(&child.id).is_empty(),
        "successful turn must not emit failed captain child event"
    );
    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    assert!(
        pending.iter().all(|r| r.event_kind != "error"),
        "unexpected error pending events: {:?}",
        pending
    );
}

#[tokio::test]
async fn preturn_failure_notification_skips_captain_and_planning_sessions() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    let broken_agent = create_broken_agent(&db).await;
    let captain = create_captain(&db, Some(broken_agent.id.clone())).await;
    let sink_impl = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_impl.clone();

    service::send_prompt(
        Some(sink.clone()),
        &db,
        &acp,
        captain.id.clone(),
        "captain prompt".to_string(),
        None,
    )
    .await
    .expect_err("captain prompt should fail to open ACP session");

    let planning = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Planning Child".to_string(),
        Some(broken_agent.id.clone()),
        None,
        Some(SESSION_KIND_PLANNING.to_string()),
        Some(captain.id.clone()),
    )
    .await
    .expect("create planning child");
    service::send_prompt(
        Some(sink.clone()),
        &db,
        &acp,
        planning.id.clone(),
        "planning prompt".to_string(),
        None,
    )
    .await
    .expect_err("planning prompt should fail to open ACP session");

    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("list pending events");
    assert!(
        pending.is_empty(),
        "captain and planning sessions must not notify a parent captain: {:?}",
        pending
    );
    assert!(
        sink_impl.failed_child_events(&captain.id).is_empty(),
        "captain session failure must not emit failed child event for itself"
    );
    assert!(
        sink_impl.failed_child_events(&planning.id).is_empty(),
        "planning session failure must not emit failed child event"
    );
}
