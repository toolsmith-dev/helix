use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{
    AvailableCommand, ConfigOptionChoice, SessionConfigOption,
};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::service::{
    connect_acp_session, create_agent_connection, create_project, create_session,
    list_session_available_commands, probe_agent_config_options, session_supports_images,
    set_session_config_option, ActiveTurnEntry, AcpSessionManager, CachedAcpSession,
    PendingPermission,
};
use helix_core::teamwork::TeamworkSessionBinding;
use serde_json::{json, Value};
use tokio::sync::oneshot;

struct TrackingTransport {
    close_count: AtomicUsize,
}

impl TrackingTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            close_count: AtomicUsize::new(0),
        })
    }

    fn closes(&self) -> usize {
        self.close_count.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl Transport for TrackingTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = serde_json::from_str::<Value>(&request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1);
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response(request).await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        self.request_response(request).await
    }

    async fn close(&self) -> TransportResult<()> {
        self.close_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn sample_config_options() -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: "default-model".to_string(),
        options: vec![
            ConfigOptionChoice {
                value: "default-model".to_string(),
                name: "Default Model".to_string(),
                description: None,
                group: None,
            },
            ConfigOptionChoice {
                value: "project-model".to_string(),
                name: "Project Model".to_string(),
                description: None,
                group: None,
            },
            ConfigOptionChoice {
                value: "override-model".to_string(),
                name: "Override Model".to_string(),
                description: None,
                group: None,
            },
        ],
    }]
}

fn make_cached_session(
    agent_id: &str,
    transport: Arc<TrackingTransport>,
    supports_session_load: bool,
    supports_session_resume: bool,
    last_activity: Instant,
) -> CachedAcpSession {
    CachedAcpSession {
        agent_id: agent_id.to_string(),
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-1".to_string(),
        config_options: Vec::new(),
        context_sent: true,
        needs_context_reinjection: false,
        supports_images: true,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load,
        supports_session_resume,
        working_dir: ".".to_string(),
        last_seen_memory_versions: Default::default(),
        memory_mcp_attached: false,
        memory_owner_effective: "helix".to_string(),
        last_activity: Arc::new(StdMutex::new(last_activity)),
    }
}

#[tokio::test]
async fn lazy_connect_uses_probed_caches_without_spawning_process() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent = create_agent_connection(
        &db,
        "Agy".to_string(),
        "stdio".to_string(),
        r#"{"command":"nonexistent-agy-bin","args":["acp"]}"#.to_string(),
        Some(r#"{"model":"default-model"}"#.to_string()),
    )
    .await
    .unwrap();

    let project = create_project(
        &db,
        "Proj".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        Some(agent.id.clone()),
        Some(r#"{"model":"project-model"}"#.to_string()),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Lazy Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_config_options());
    acp_manager
        .probed_supports_images
        .lock()
        .await
        .insert(agent.id.clone(), false);
    acp_manager.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![AvailableCommand {
            name: "plan".to_string(),
            description: "Plan work".to_string(),
            input_hint: None,
        }],
    );

    let opts = connect_acp_session(None, &db, &acp_manager, session.id.clone())
        .await
        .unwrap();
    assert_eq!(opts[0].current_value, "project-model");
    assert!(
        !acp_manager.sessions.lock().await.contains_key(&session.id),
        "lazy connect must not insert a live subprocess into sessions"
    );

    assert!(!session_supports_images(&acp_manager, session.id.clone())
        .await
        .unwrap());
    let cmds = list_session_available_commands(&acp_manager, session.id.clone())
        .await
        .unwrap();
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0].name, "plan");
}

#[tokio::test]
async fn set_session_config_option_without_live_process_stores_override_lazily() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent = create_agent_connection(
        &db,
        "Agy".to_string(),
        "stdio".to_string(),
        r#"{"command":"nonexistent-agy-bin","args":["acp"]}"#.to_string(),
        None,
    )
    .await
    .unwrap();

    let session = create_session(
        &db,
        None,
        "Override Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_config_options());

    let updated = set_session_config_option(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "model".to_string(),
        "override-model".to_string(),
    )
    .await
    .unwrap();

    assert_eq!(updated[0].current_value, "override-model");
    assert!(!acp_manager.sessions.lock().await.contains_key(&session.id));

    let reconnected = connect_acp_session(None, &db, &acp_manager, session.id.clone())
        .await
        .unwrap();
    assert_eq!(reconnected[0].current_value, "override-model");
}

#[tokio::test]
async fn evict_idle_sessions_closes_resumable_sessions_after_idle_timeout() {
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(120), Duration::from_secs(1800)),
    );

    let now = Instant::now();
    let stale_transport = TrackingTransport::new();
    let fresh_transport = TrackingTransport::new();

    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert(
            "s-stale".to_string(),
            make_cached_session(
                "agent-1",
                stale_transport.clone(),
                true,
                false,
                now - Duration::from_secs(121),
            ),
        );
        map.insert(
            "s-fresh".to_string(),
            make_cached_session(
                "agent-1",
                fresh_transport.clone(),
                true,
                false,
                now - Duration::from_secs(30),
            ),
        );
    }

    let evicted = acp_manager.evict_idle_sessions_at(now).await;
    assert_eq!(evicted, 1);
    assert_eq!(stale_transport.closes(), 1);
    assert_eq!(fresh_transport.closes(), 0);

    let map = acp_manager.sessions.lock().await;
    assert!(!map.contains_key("s-stale"));
    assert!(map.contains_key("s-fresh"));
}

#[tokio::test]
async fn evict_idle_sessions_keeps_non_resumable_until_no_resume_timeout() {
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(120), Duration::from_secs(1800)),
    );

    let now = Instant::now();
    let t_medium = TrackingTransport::new();
    let t_old = TrackingTransport::new();

    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert(
            "s-medium".to_string(),
            make_cached_session(
                "agent-1",
                t_medium.clone(),
                false,
                false,
                now - Duration::from_secs(300),
            ),
        );
        map.insert(
            "s-old".to_string(),
            make_cached_session(
                "agent-1",
                t_old.clone(),
                false,
                false,
                now - Duration::from_secs(1801),
            ),
        );
    }

    let evicted = acp_manager.evict_idle_sessions_at(now).await;
    assert_eq!(evicted, 1);
    assert_eq!(t_medium.closes(), 0);
    assert_eq!(t_old.closes(), 1);
}

#[tokio::test]
async fn evict_idle_sessions_defers_active_turns_permissions_locks_and_teamwork() {
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(10), Duration::from_secs(60)),
    );

    let now = Instant::now();
    let stale = now - Duration::from_secs(120);

    let t_turn = TrackingTransport::new();
    let t_perm = TrackingTransport::new();
    let t_lock = TrackingTransport::new();
    let t_team = TrackingTransport::new();
    let t_idle = TrackingTransport::new();

    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert(
            "s-turn".to_string(),
            make_cached_session("a1", t_turn.clone(), true, false, stale),
        );
        map.insert(
            "s-perm".to_string(),
            make_cached_session("a1", t_perm.clone(), true, false, stale),
        );
        map.insert(
            "s-lock".to_string(),
            make_cached_session("a1", t_lock.clone(), true, false, stale),
        );
        map.insert(
            "s-team".to_string(),
            make_cached_session("a1", t_team.clone(), true, false, stale),
        );
        map.insert(
            "s-idle".to_string(),
            make_cached_session("a1", t_idle.clone(), true, false, stale),
        );
    }

    acp_manager.active_turns.lock().unwrap().insert(
        "s-turn".to_string(),
        ActiveTurnEntry {
            started_at_ms: 0,
            streaming_text: Arc::new(StdMutex::new(String::new())),
            streaming_thought: Arc::new(StdMutex::new(String::new())),
            tool_calls: Arc::new(StdMutex::new(Vec::new())),
            plan: Arc::new(StdMutex::new(Vec::new())),
            subagents: Arc::new(StdMutex::new(Vec::new())),
            compactions: Arc::new(StdMutex::new(Vec::new())),
        },
    );

    let (tx, _rx) = oneshot::channel();
    acp_manager.pending_permissions.lock().await.insert(
        "req-1".to_string(),
        PendingPermission {
            session_id: "s-perm".to_string(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: json!({}),
            tx,
        },
    );

    let prompt_lock = Arc::new(tokio::sync::Mutex::new(()));
    acp_manager
        .session_prompt_locks
        .lock()
        .await
        .insert("s-lock".to_string(), prompt_lock.clone());
    let _held_guard = prompt_lock.lock().await;

    let (cancel_tx, _cancel_rx) = tokio::sync::watch::channel(false);
    acp_manager
        .teamwork_cancel_tokens
        .lock()
        .await
        .insert("run-1".to_string(), cancel_tx);
    acp_manager.teamwork_session_bindings.lock().await.insert(
        "s-team".to_string(),
        TeamworkSessionBinding::Planner {
            run_id: "run-1".to_string(),
        },
    );

    let evicted = acp_manager.evict_idle_sessions_at(now).await;
    assert_eq!(evicted, 1);
    assert_eq!(t_turn.closes(), 0);
    assert_eq!(t_perm.closes(), 0);
    assert_eq!(t_lock.closes(), 0);
    assert_eq!(t_team.closes(), 0);
    assert_eq!(t_idle.closes(), 1);
}

#[tokio::test]
async fn idle_reaper_evicts_in_background_and_stops_when_manager_dropped() {
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_millis(20), Duration::from_secs(60)),
    );

    let transport = TrackingTransport::new();
    acp_manager.sessions.lock().await.insert(
        "s-bg".to_string(),
        make_cached_session(
            "a1",
            transport.clone(),
            false,
            true,
            Instant::now() - Duration::from_millis(50),
        ),
    );

    let handle = acp_manager.start_idle_reaper_with_interval(Duration::from_millis(15));

    tokio::time::timeout(Duration::from_secs(2), async {
        while transport.closes() == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("reaper should evict idle session in background");

    assert!(!acp_manager.sessions.lock().await.contains_key("s-bg"));

    drop(acp_manager);
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("reaper task should exit after AcpSessionManager is dropped")
        .unwrap();
}

#[tokio::test]
async fn agent_probe_lock_deduplicates_concurrent_probes_for_same_agent() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let lock_a1 = acp_manager.agent_probe_lock("agent-a").await;
    let lock_a2 = acp_manager.agent_probe_lock("agent-a").await;
    let lock_b = acp_manager.agent_probe_lock("agent-b").await;
    assert!(Arc::ptr_eq(&lock_a1, &lock_a2));
    assert!(!Arc::ptr_eq(&lock_a1, &lock_b));

    // Hold the per-agent probe lock as if an in-flight probe is running.
    let guard = lock_a1.lock().await;

    let db_clone = db.clone();
    let mgr_clone = acp_manager.clone();
    let waiting_probe = tokio::spawn(async move {
        probe_agent_config_options(&db_clone, &mgr_clone, "agent-a".to_string(), None).await
    });

    // Give the spawned task a moment to block on the per-agent probe lock.
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(!waiting_probe.is_finished());

    // Populate the cache as the first probe completes, then release the lock.
    acp_manager
        .probed_options
        .lock()
        .await
        .insert("agent-a".to_string(), sample_config_options());
    drop(guard);

    // The waiting caller should immediately return the cached options without
    // attempting to look up or spawn a second ACP process.
    let result = tokio::time::timeout(Duration::from_secs(2), waiting_probe)
        .await
        .expect("waiting probe should complete once lock is released")
        .unwrap()
        .expect("waiting probe should return cached config options");

    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "model");
    assert_eq!(result[0].current_value, "default-model");
}
