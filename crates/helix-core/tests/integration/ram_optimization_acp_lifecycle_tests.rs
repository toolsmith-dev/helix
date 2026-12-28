use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::InitializeResult;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};
use helix_core::captain::CaptainState;
use helix_core::service::{
    initialize_acp_client_with_cleanup, open_acp_session_with_cleanup, AcpSessionManager,
    ActiveTurnEntry, CachedAcpSession, DEFAULT_MAX_IDLE_ACP_SESSIONS,
};
use serde_json::{json, Value};

enum MockBehavior {
    OkEmpty,
    Error(String),
    Hang,
}

struct LifecycleMockTransport {
    behavior: MockBehavior,
    close_count: AtomicUsize,
}

impl LifecycleMockTransport {
    fn ok() -> Arc<Self> {
        Arc::new(Self {
            behavior: MockBehavior::OkEmpty,
            close_count: AtomicUsize::new(0),
        })
    }

    fn failing(msg: &str) -> Arc<Self> {
        Arc::new(Self {
            behavior: MockBehavior::Error(msg.to_string()),
            close_count: AtomicUsize::new(0),
        })
    }

    fn hanging() -> Arc<Self> {
        Arc::new(Self {
            behavior: MockBehavior::Hang,
            close_count: AtomicUsize::new(0),
        })
    }

    fn closes(&self) -> usize {
        self.close_count.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl Transport for LifecycleMockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        match &self.behavior {
            MockBehavior::OkEmpty => {
                let id = serde_json::from_str::<Value>(&request)
                    .ok()
                    .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
                    .unwrap_or(1);
                Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
            }
            MockBehavior::Error(msg) => Err(TransportError::Agent(msg.clone())),
            MockBehavior::Hang => {
                std::future::pending::<()>().await;
                unreachable!()
            }
        }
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

fn make_cached_session(
    agent_id: &str,
    transport: Arc<LifecycleMockTransport>,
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
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: supports_session_resume,
        supports_session_resume,
        supports_session_fork: false,
        working_dir: ".".to_string(),
        last_activity: Arc::new(StdMutex::new(last_activity)),
    }
}

fn dummy_active_turn() -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: 0,
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    }
}

#[tokio::test]
async fn close_all_closes_every_cached_session_and_browser_pool() {
    let acp_manager = Arc::new(AcpSessionManager::default());
    let now = Instant::now();

    let t1 = LifecycleMockTransport::ok();
    let t2 = LifecycleMockTransport::ok();
    let t3 = LifecycleMockTransport::ok();

    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert("s-1".to_string(), make_cached_session("a1", t1.clone(), true, now));
        map.insert("s-2".to_string(), make_cached_session("a1", t2.clone(), true, now));
        map.insert("s-3".to_string(), make_cached_session("a2", t3.clone(), false, now));
    }

    let _ = acp_manager.browser_pool.for_session(Some("s-1")).await;
    let _ = acp_manager.browser_pool.for_session(Some("s-2")).await;
    assert!(acp_manager.browser_pool.has_session("s-1").await);
    assert!(acp_manager.browser_pool.has_session("s-2").await);

    let closed = acp_manager.close_all().await;
    assert_eq!(closed, 3);
    assert!(acp_manager.sessions.lock().await.is_empty());
    assert_eq!(t1.closes(), 1);
    assert_eq!(t2.closes(), 1);
    assert_eq!(t3.closes(), 1);
    assert!(!acp_manager.browser_pool.has_session("s-1").await);
    assert!(!acp_manager.browser_pool.has_session("s-2").await);

    // Calling close_all again is a clean no-op
    assert_eq!(acp_manager.close_all().await, 0);
}

#[tokio::test]
async fn idle_lru_cap_evicts_oldest_idle_sessions_and_never_evicts_running_sessions() {
    assert_eq!(DEFAULT_MAX_IDLE_ACP_SESSIONS, 6);

    // Use long idle timeouts so ONLY the LRU cap triggers eviction.
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(3600), Duration::from_secs(7200))
            .with_max_idle_sessions(6),
    );

    let now = Instant::now();

    // 8 idle sessions: idle-1 is oldest, idle-8 is newest.
    let mut idle_transports = Vec::new();
    for i in 1..=8u64 {
        let t = LifecycleMockTransport::ok();
        let last_activity = now - Duration::from_secs((10 - i) * 10);
        acp_manager.sessions.lock().await.insert(
            format!("idle-{}", i),
            make_cached_session("a1", t.clone(), true, last_activity),
        );
        idle_transports.push(t);
    }

    // 2 actively running sessions with MUCH older timestamps than any idle session.
    let active_turn_t = LifecycleMockTransport::ok();
    let active_lock_t = LifecycleMockTransport::ok();
    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert(
            "active-turn".to_string(),
            make_cached_session("a1", active_turn_t.clone(), true, now - Duration::from_secs(500)),
        );
        map.insert(
            "active-lock".to_string(),
            make_cached_session("a1", active_lock_t.clone(), true, now - Duration::from_secs(600)),
        );
    }

    acp_manager
        .active_turns
        .lock()
        .unwrap()
        .insert("active-turn".to_string(), dummy_active_turn());

    let prompt_lock = Arc::new(tokio::sync::Mutex::new(()));
    acp_manager
        .session_prompt_locks
        .lock()
        .await
        .insert("active-lock".to_string(), prompt_lock.clone());
    let _held_guard = prompt_lock.lock().await;

    let evicted = acp_manager.evict_idle_sessions_at(now).await;
    assert_eq!(evicted, 2, "8 idle sessions with cap 6 must evict exactly 2 oldest idle");

    // Oldest 2 idle sessions evicted and closed
    assert_eq!(idle_transports[0].closes(), 1, "idle-1 (oldest) must be evicted");
    assert_eq!(idle_transports[1].closes(), 1, "idle-2 (2nd oldest) must be evicted");
    // Newest 6 idle sessions retained
    for (idx, t) in idle_transports.iter().enumerate().skip(2) {
        assert_eq!(t.closes(), 0, "idle-{} must remain cached", idx + 1);
    }
    // Actively running sessions NEVER evicted despite older timestamps
    assert_eq!(active_turn_t.closes(), 0, "active-turn must NEVER be evicted");
    assert_eq!(active_lock_t.closes(), 0, "active-lock must NEVER be evicted");

    let map = acp_manager.sessions.lock().await;
    assert_eq!(map.len(), 8); // 6 idle + 2 active
    assert!(!map.contains_key("idle-1"));
    assert!(!map.contains_key("idle-2"));
    assert!(map.contains_key("idle-3"));
    assert!(map.contains_key("idle-8"));
    assert!(map.contains_key("active-turn"));
    assert!(map.contains_key("active-lock"));
}

#[tokio::test]
async fn awaiting_user_captain_evicts_past_idle_timeout_when_no_active_children() {
    let acp_manager = Arc::new(
        AcpSessionManager::default()
            .with_idle_timeouts(Duration::from_secs(120), Duration::from_secs(1800)),
    );

    let now = Instant::now();
    let t_idle_await = LifecycleMockTransport::ok();
    let t_child_await = LifecycleMockTransport::ok();

    {
        let mut map = acp_manager.sessions.lock().await;
        map.insert(
            "cap-await-idle".to_string(),
            make_cached_session("a1", t_idle_await.clone(), true, now),
        );
        map.insert(
            "cap-await-with-child".to_string(),
            make_cached_session("a1", t_child_await.clone(), true, now),
        );
    }

    // Captain waiting on user input with 0 active children -> eligible for idle eviction
    acp_manager.captain_manager.set_status(
        "cap-await-idle",
        CaptainState::AwaitingUser,
        "Waiting for user answer".to_string(),
        0,
    );
    // Captain waiting on user input with 1 active child -> still protected
    acp_manager.captain_manager.set_status(
        "cap-await-with-child",
        CaptainState::AwaitingUser,
        "Child needs permission".to_string(),
        1,
    );

    let protected = acp_manager.captain_manager.protected_session_ids();
    assert!(!protected.contains("cap-await-idle"));
    assert!(protected.contains("cap-await-with-child"));

    // At 3 minutes (< 30m Captain idle timeout), neither is evicted
    let evicted_3m = acp_manager
        .evict_idle_sessions_at(now + Duration::from_secs(180))
        .await;
    assert_eq!(evicted_3m, 0);
    assert_eq!(t_idle_await.closes(), 0);
    assert_eq!(t_child_await.closes(), 0);

    // Past 30 minutes, cap-await-idle IS evicted cleanly, while cap-await-with-child stays protected
    let evicted_31m = acp_manager
        .evict_idle_sessions_at(now + Duration::from_secs(1860))
        .await;
    assert_eq!(evicted_31m, 1);
    assert_eq!(t_idle_await.closes(), 1);
    assert_eq!(t_child_await.closes(), 0);

    let map = acp_manager.sessions.lock().await;
    assert!(!map.contains_key("cap-await-idle"));
    assert!(map.contains_key("cap-await-with-child"));
}

#[tokio::test]
async fn init_and_open_acp_session_explicitly_close_client_on_error_and_timeout() {
    // 1. initialize() error closes client
    let t_init_err = LifecycleMockTransport::failing("init boom");
    let client_init_err = AcpClient::from_transport(t_init_err.clone());
    let err = initialize_acp_client_with_cleanup(&client_init_err)
        .await
        .unwrap_err();
    assert!(err.contains("init boom"), "unexpected err: {}", err);
    assert_eq!(t_init_err.closes(), 1, "initialize failure must close client");

    // Helper InitializeResult that advertises session/resume support
    let init_with_resume: InitializeResult = serde_json::from_value(json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "loadSession": true,
            "sessionCapabilities": {
                "resume": {}
            }
        }
    }))
    .unwrap();

    // 2. session/resume timeout closes hung client (replaces bare drop(client))
    let t_resume_hang = LifecycleMockTransport::hanging();
    let client_resume_hang = AcpClient::from_transport(t_resume_hang.clone());
    let err = open_acp_session_with_cleanup(
        &client_resume_hang,
        &init_with_resume,
        Some("prev-acp-id"),
        ".",
        vec![],
        Duration::from_millis(30),
        None,
        None,
        "sess-1",
        "TestAgent",
    )
    .await
    .unwrap_err();
    assert!(
        err.contains("Timed out resuming previous ACP session"),
        "unexpected err: {}",
        err
    );
    assert_eq!(
        t_resume_hang.closes(),
        1,
        "session/resume timeout must explicitly call client.close().await"
    );

    // 3. session/new error closes client
    let t_new_err = LifecycleMockTransport::failing("new session boom");
    let client_new_err = AcpClient::from_transport(t_new_err.clone());
    let err = open_acp_session_with_cleanup(
        &client_new_err,
        &init_with_resume,
        None,
        ".",
        vec![],
        Duration::from_secs(2),
        None,
        None,
        "sess-2",
        "TestAgent",
    )
    .await
    .unwrap_err();
    assert!(err.contains("new session boom"), "unexpected err: {}", err);
    assert_eq!(t_new_err.closes(), 1, "session/new failure must close client");

    // 4. session/new timeout closes client
    let t_new_hang = LifecycleMockTransport::hanging();
    let client_new_hang = AcpClient::from_transport(t_new_hang.clone());
    let err = open_acp_session_with_cleanup(
        &client_new_hang,
        &init_with_resume,
        None,
        ".",
        vec![],
        Duration::from_millis(30),
        None,
        None,
        "sess-3",
        "TestAgent",
    )
    .await
    .unwrap_err();
    assert!(
        err.contains("Timed out starting new ACP session"),
        "unexpected err: {}",
        err
    );
    assert_eq!(t_new_hang.closes(), 1, "session/new timeout must close client");
}

#[tokio::test]
async fn close_session_acp_closes_worker_process_and_browser_pool() {
    let acp_manager = Arc::new(AcpSessionManager::default());
    let transport = LifecycleMockTransport::ok();
    let worker_sid = "worker-sess-1";

    acp_manager.sessions.lock().await.insert(
        worker_sid.to_string(),
        make_cached_session("a1", transport.clone(), true, Instant::now()),
    );
    let _ = acp_manager.browser_pool.for_session(Some(worker_sid)).await;
    assert!(acp_manager.browser_pool.has_session(worker_sid).await);

    assert!(acp_manager.close_session_acp(worker_sid).await);
    assert_eq!(transport.closes(), 1);
    assert!(!acp_manager.sessions.lock().await.contains_key(worker_sid));
    assert!(!acp_manager.browser_pool.has_session(worker_sid).await);

    // Second close is a clean no-op
    assert!(!acp_manager.close_session_acp(worker_sid).await);
    assert_eq!(transport.closes(), 1);
}

#[cfg(windows)]
#[tokio::test]
async fn stdio_transport_drop_reaps_grandchild_process_tree_on_windows() {
    use helix_core::acp::transports::StdioTransport;

    // Spawn a PowerShell child that starts a detached-style grandchild sleep process,
    // prints the grandchild PID on stdout, and waits. Dropping StdioTransport without
    // calling close() must reap BOTH the child and grandchild via the Windows Job Object.
    let ps_script = "$gc = Start-Process -FilePath 'ping.exe' -ArgumentList '-n','30','127.0.0.1' -WindowStyle Hidden -PassThru; Write-Output $gc.Id; [Console]::Out.Flush(); Start-Sleep -Seconds 30";
    let transport = StdioTransport::spawn(
        "powershell.exe".to_string(),
        vec![
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            ps_script.to_string(),
        ],
        None,
    )
    .await
    .expect("spawn powershell stdio transport");

    let pid_line = tokio::time::timeout(Duration::from_secs(10), transport.recv())
        .await
        .expect("timed out waiting for grandchild PID")
        .expect("recv io error")
        .expect("stdout closed before printing grandchild PID");
    let grandchild_pid: u32 = pid_line
        .trim()
        .parse()
        .unwrap_or_else(|e| panic!("expected numeric grandchild PID, got {:?}: {}", pid_line, e));

    // Drop transport WITHOUT calling close() to exercise Job Object + kill_on_drop.
    drop(transport);

    // Poll briefly to confirm the grandchild process is gone.
    let mut alive = true;
    for _ in 0..30 {
        let output = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {}", grandchild_pid), "/FO", "CSV", "/NH"])
            .output()
            .expect("tasklist invocation");
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !stdout.contains(&format!("\"{}\"", grandchild_pid)) {
            alive = false;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Best-effort cleanup in case the assertion fails so we never leave a stray ping.exe.
    if alive {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &grandchild_pid.to_string(), "/T", "/F"])
            .status();
    }
    assert!(
        !alive,
        "grandchild PID {} survived StdioTransport drop!",
        grandchild_pid
    );
}
