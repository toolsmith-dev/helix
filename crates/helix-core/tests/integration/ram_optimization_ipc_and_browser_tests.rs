use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    create_project, create_session, delete_session_with_events, disconnect_session_acp,
    emit_acp_log, truncate_acp_log_raw, AcpLogEvent, AcpSessionManager, CachedAcpSession,
    PersistedSubagent, SubagentDeltaThrottle, ACP_LOG_TRUNCATED_SUFFIX, MAX_ACP_LOG_RAW_BYTES,
    MAX_LIVE_SUBAGENT_FIELD_BYTES,
};
use helix_core::terminal::{
    run_pty_output_coalescer, PTY_OUTPUT_BATCH_MAX_BYTES, PTY_OUTPUT_BATCH_WINDOW,
};
use serde_json::{json, Value};

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: events.clone(),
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

struct DummyTransport;

#[async_trait]
impl Transport for DummyTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, _request: String) -> TransportResult<String> {
        Ok(json!({ "jsonrpc": "2.0", "id": 1, "result": {} }).to_string())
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
        Ok(())
    }
}

fn make_cached_session(last_activity: Instant) -> CachedAcpSession {
    CachedAcpSession {
        agent_id: "agent-1".to_string(),
        client: Arc::new(AcpClient::from_transport(Arc::new(DummyTransport))),
        acp_session_id: "acp-1".to_string(),
        config_options: Vec::new(),
        context_sent: true,
        needs_context_reinjection: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: true,
        supports_session_resume: true,
        supports_session_fork: false,
        working_dir: ".".to_string(),
        last_activity: Arc::new(StdMutex::new(last_activity)),
    }
}

#[test]
fn truncate_acp_log_raw_caps_total_bytes_and_is_idempotent() {
    let small = "hello world";
    assert_eq!(truncate_acp_log_raw(small, 64), small);

    let exact = "a".repeat(MAX_ACP_LOG_RAW_BYTES);
    assert_eq!(truncate_acp_log_raw(&exact, MAX_ACP_LOG_RAW_BYTES), exact);

    let large = format!("{}TAIL-CUT", "x".repeat(MAX_ACP_LOG_RAW_BYTES + 2500));
    let truncated = truncate_acp_log_raw(&large, MAX_ACP_LOG_RAW_BYTES);
    assert_eq!(truncated.len(), MAX_ACP_LOG_RAW_BYTES);
    assert!(truncated.starts_with(&"x".repeat(MAX_ACP_LOG_RAW_BYTES - ACP_LOG_TRUNCATED_SUFFIX.len())));
    assert!(truncated.ends_with(ACP_LOG_TRUNCATED_SUFFIX));
    assert_eq!(truncated.matches("... [truncated]").count(), 1);
    // A backend-capped value must be a fixed point (remote re-emit / frontend hydration).
    assert_eq!(
        truncate_acp_log_raw(&truncated, MAX_ACP_LOG_RAW_BYTES),
        truncated
    );

    // Multi-byte UTF-8 boundary: body budget 6 bytes leaves one 4-byte emoji, total 20 <= 22.
    let emojis = "🚀".repeat(20); // 80 bytes
    let cut = truncate_acp_log_raw(&emojis, 22);
    assert_eq!(cut, format!("🚀{}", ACP_LOG_TRUNCATED_SUFFIX));
    assert!(cut.len() <= 22);
    assert_eq!(truncate_acp_log_raw(&cut, 22), cut);

    // Degenerate max smaller than the marker stays bounded and ASCII-safe.
    let tiny = truncate_acp_log_raw(&large, 6);
    assert_eq!(tiny, "\n... [");
    assert_eq!(tiny.len(), 6);
}

#[test]
fn emit_acp_log_truncates_both_emitted_event_and_ring_buffer() {
    let (sink, recorded) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;
    let store: StdMutex<HashMap<String, VecDeque<AcpLogEvent>>> = StdMutex::new(HashMap::new());

    let oversized_raw = "A".repeat(MAX_ACP_LOG_RAW_BYTES + 4096);
    emit_acp_log(
        Some(&sink_dyn),
        Some(&store),
        AcpLogEvent {
            session_id: "sess-log-1".to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            direction: "in".to_string(),
            summary: "session/update".to_string(),
            raw: oversized_raw,
        },
    );

    let first_raw = {
        let events = recorded.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "acp-log");
        let emitted_raw = events[0].1["raw"].as_str().expect("raw string").to_string();
        assert_eq!(emitted_raw.len(), MAX_ACP_LOG_RAW_BYTES);
        assert!(emitted_raw.ends_with(ACP_LOG_TRUNCATED_SUFFIX));
        emitted_raw
    };

    {
        let map = store.lock().unwrap();
        let stored = map.get("sess-log-1").expect("stored logs");
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].raw, first_raw);
    }

    // Re-emitting an already capped payload (remote forward path) must not re-truncate.
    emit_acp_log(
        Some(&sink_dyn),
        Some(&store),
        AcpLogEvent {
            session_id: "sess-log-1".to_string(),
            timestamp: "2026-01-01T00:00:01Z".to_string(),
            direction: "in".to_string(),
            summary: "session/update (forwarded)".to_string(),
            raw: first_raw.clone(),
        },
    );
    let events = recorded.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].1["raw"].as_str(), Some(first_raw.as_str()));
    let map = store.lock().unwrap();
    let stored = map.get("sess-log-1").expect("stored logs");
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[1].raw, first_raw);
}

#[test]
fn subagent_delta_throttle_prevents_per_token_reserialization_and_caps_live_preview() {
    let mut throttle = SubagentDeltaThrottle::new(Duration::from_millis(250), 64);
    let mut subagents: Vec<PersistedSubagent> = Vec::new();
    let t0 = Instant::now();

    // First delta emits immediately
    let first = throttle.append_and_maybe_snapshot(&mut subagents, "child-1", "tok0 ", t0);
    assert!(first.is_some());
    assert_eq!(first.unwrap().output.as_deref(), Some("tok0 "));

    // Burst of 100 rapid tokens within 250ms window should NOT emit snapshots
    let mut emitted_during_burst = 0;
    for i in 1..=100 {
        let snap = throttle.append_and_maybe_snapshot(
            &mut subagents,
            "child-1",
            &format!("tok{} ", i),
            t0 + Duration::from_millis(i),
        );
        if snap.is_some() {
            emitted_during_burst += 1;
        }
    }
    assert_eq!(emitted_during_burst, 0);

    // After interval elapses, next token emits a bounded tail snapshot while full output is preserved in-memory
    let after = throttle
        .append_and_maybe_snapshot(
            &mut subagents,
            "child-1",
            "FINAL",
            t0 + Duration::from_millis(300),
        )
        .expect("should emit after throttle window");
    let preview = after.output.as_deref().expect("preview output");
    assert!(preview.starts_with("…[omitted "));
    assert!(preview.ends_with("FINAL"));
    assert!(preview.len() <= 64 + 48);

    // Underlying PersistedSubagent retains accumulated output (within the live cap).
    let full = subagents[0].output.as_deref().expect("full output");
    assert!(full.starts_with("tok0 tok1 "));
    assert!(full.ends_with("FINAL"));
}

#[test]
fn subagent_delta_throttle_caps_accumulated_live_output_tail() {
    let mut throttle = SubagentDeltaThrottle::new(Duration::from_secs(3600), 64);
    let mut subagents: Vec<PersistedSubagent> = Vec::new();
    let t0 = Instant::now();

    throttle
        .append_and_maybe_snapshot(&mut subagents, "child-capped", "START-", t0)
        .expect("first delta emits");
    for i in 0..600 {
        let delta = format!("chunk-{:03}-{}", i, "🚀".repeat(32));
        assert!(throttle
            .append_and_maybe_snapshot(
                &mut subagents,
                "child-capped",
                &delta,
                t0 + Duration::from_millis(i),
            )
            .is_none());
    }

    let output = subagents[0].output.as_deref().expect("accumulated output");
    assert!(output.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(output.starts_with("... [truncated]\n"));
    assert!(output.ends_with(&format!("chunk-599-{}", "🚀".repeat(32))));
    assert_eq!(output.matches("... [truncated]").count(), 1);
}

#[test]
fn pty_output_coalescer_batches_bursts_flushes_at_size_limit_and_on_eof() {
    // 1. Burst within window coalesces into a single batch
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let batches = Arc::new(StdMutex::new(Vec::<String>::new()));
    let batches_cb = batches.clone();
    let handle = std::thread::spawn(move || {
        run_pty_output_coalescer(rx, Duration::from_millis(40), 32 * 1024, |b| {
            batches_cb.lock().unwrap().push(b);
        });
    });

    for i in 0..50 {
        tx.send(format!("line-{}\n", i)).unwrap();
    }
    // Wait longer than the 40ms window for the single coalesced batch to flush
    std::thread::sleep(Duration::from_millis(80));
    {
        let emitted = batches.lock().unwrap();
        assert_eq!(emitted.len(), 1, "50 rapid chunks should coalesce into 1 batch");
        assert!(emitted[0].starts_with("line-0\n"));
        assert!(emitted[0].ends_with("line-49\n"));
    }

    // 2. Exceeding max_bytes flushes immediately without waiting for window
    let big_chunk = "B".repeat(20 * 1024);
    tx.send(big_chunk.clone()).unwrap();
    tx.send(big_chunk).unwrap();
    std::thread::sleep(Duration::from_millis(15));
    {
        let emitted = batches.lock().unwrap();
        assert_eq!(
            emitted.len(),
            2,
            "exceeding max_bytes should flush immediately"
        );
        assert_eq!(emitted[1].len(), 40 * 1024);
    }

    // 3. Remaining data flushes immediately on sender drop (EOF)
    tx.send("tail-before-eof".to_string()).unwrap();
    drop(tx);
    handle.join().expect("coalescer thread should exit cleanly");

    let emitted = batches.lock().unwrap();
    assert_eq!(emitted.len(), 3);
    assert_eq!(emitted[2], "tail-before-eof");

    // Sanity check default production constants
    assert_eq!(PTY_OUTPUT_BATCH_WINDOW, Duration::from_millis(16));
    assert_eq!(PTY_OUTPUT_BATCH_MAX_BYTES, 32 * 1024);
}

#[tokio::test]
async fn browser_pool_closes_sessions_on_disconnect_evict_and_delete() {
    let db = init_memory_db().await.expect("init memory db");
    let mgr = AcpSessionManager::default()
        .with_idle_timeouts(Duration::from_secs(60), Duration::from_secs(300));

    // 1. disconnect_session_acp closes browser_pool session
    let _ = mgr.browser_pool.for_session(Some("sess-disconnect")).await;
    assert!(mgr.browser_pool.has_session("sess-disconnect").await);
    disconnect_session_acp(&db, &mgr, "sess-disconnect".to_string())
        .await
        .expect("disconnect_session_acp");
    assert!(!mgr.browser_pool.has_session("sess-disconnect").await);

    // 2. evict_idle_sessions_at closes browser_pool for evicted session only
    let t0 = Instant::now();
    {
        let mut sessions = mgr.sessions.lock().await;
        sessions.insert("sess-idle".to_string(), make_cached_session(t0));
        sessions.insert(
            "sess-fresh".to_string(),
            make_cached_session(t0 + Duration::from_secs(50)),
        );
    }
    let _ = mgr.browser_pool.for_session(Some("sess-idle")).await;
    let _ = mgr.browser_pool.for_session(Some("sess-fresh")).await;
    assert!(mgr.browser_pool.has_session("sess-idle").await);
    assert!(mgr.browser_pool.has_session("sess-fresh").await);

    let evicted = mgr
        .evict_idle_sessions_at(t0 + Duration::from_secs(70))
        .await;
    assert_eq!(evicted, 1);
    assert!(!mgr.browser_pool.has_session("sess-idle").await);
    assert!(mgr.browser_pool.has_session("sess-fresh").await);

    // 3. delete_session_with_events closes browser_pool for parent and child sessions
    let project = create_project(
        &db,
        "Browser Cleanup Project".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let parent = create_session(
        &db,
        Some(project.id.clone()),
        "Parent Session".to_string(),
        None,
    )
    .await
    .expect("create parent");
    let child = create_session(
        &db,
        Some(project.id.clone()),
        "Child Session".to_string(),
        None,
    )
    .await
    .expect("create child");
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&parent.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .expect("link child to parent");

    let _ = mgr.browser_pool.for_session(Some(&parent.id)).await;
    let _ = mgr.browser_pool.for_session(Some(&child.id)).await;
    assert!(mgr.browser_pool.has_session(&parent.id).await);
    assert!(mgr.browser_pool.has_session(&child.id).await);

    delete_session_with_events(&db, &mgr, None, parent.id.clone())
        .await
        .expect("delete_session_with_events");
    assert!(!mgr.browser_pool.has_session(&parent.id).await);
    assert!(!mgr.browser_pool.has_session(&child.id).await);
}
