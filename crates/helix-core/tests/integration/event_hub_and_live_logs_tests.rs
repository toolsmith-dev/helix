use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink, FanoutEventSink};
use helix_core::service::{
    disconnect_session_acp, get_session_live_state, AcpConsoleEvent, AcpLogEvent,
    AcpSessionManager, MAX_SESSION_ACP_LOGS, MAX_SESSION_CONSOLE_ENTRIES,
};

struct RecordingSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Self, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                events: events.clone(),
            },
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

#[tokio::test]
async fn event_hub_broadcasts_to_multiple_concurrent_subscribers() {
    let hub = EventHub::new(64);
    let mut rx1 = hub.subscribe();
    let mut rx2 = hub.subscribe();
    let mut rx3 = hub.subscribe();

    hub.emit("prompt-update", json!({ "session_id": "s1", "delta": "hi" }));

    for rx in [&mut rx1, &mut rx2, &mut rx3] {
        let raw = rx.recv().await.expect("subscriber should receive event");
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["event"], "prompt-update");
        assert_eq!(parsed["payload"]["delta"], "hi");
    }
}

#[tokio::test]
async fn fanout_event_sink_forwards_events_to_all_downstream_sinks() {
    let (desktop_sink, desktop_events) = RecordingSink::new();
    let hub = Arc::new(EventHub::new(64));
    let mut ws_rx = hub.subscribe();

    let fanout = FanoutEventSink::new(vec![Arc::new(desktop_sink), hub.clone()]);
    fanout.emit("acp-console", json!({ "sessionId": "s1", "text": "started" }));

    let recorded = desktop_events.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].0, "acp-console");
    assert_eq!(recorded[0].1["text"], "started");

    let ws_raw = ws_rx.recv().await.expect("hub subscriber receives event");
    let ws_parsed: Value = serde_json::from_str(&ws_raw).unwrap();
    assert_eq!(ws_parsed["event"], "acp-console");
    assert_eq!(ws_parsed["payload"]["text"], "started");
}

#[tokio::test]
async fn acp_session_manager_buffers_console_and_acp_logs_with_coalescing_and_cap() {
    let db = init_memory_db().await.expect("init memory db");
    let mgr = AcpSessionManager::default();
    let sid = "session-late-join";

    // Initially no live state when idle with no buffered logs
    assert!(get_session_live_state(&mgr, sid.to_string()).await.is_none());

    // Push thought deltas — consecutive thought deltas with matching title should coalesce
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:00Z".to_string(),
        source: "thought".to_string(),
        title: None,
        text: "   ".to_string(), // whitespace-only first thought is skipped
    });
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:01Z".to_string(),
        source: "thought".to_string(),
        title: None,
        text: "Thinking ".to_string(),
    });
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:02Z".to_string(),
        source: "thought".to_string(),
        title: None,
        text: "deeply...".to_string(),
    });

    // Push stdout chunks without trailing newline — should coalesce
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:03Z".to_string(),
        source: "stdout".to_string(),
        title: Some("run".to_string()),
        text: "part1-".to_string(),
    });
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:04Z".to_string(),
        source: "stdout".to_string(),
        title: Some("run".to_string()),
        text: "part2\n".to_string(),
    });
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:05Z".to_string(),
        source: "stdout".to_string(),
        title: Some("run".to_string()),
        text: "next-line".to_string(),
    });

    // Push an ACP log
    mgr.push_acp_log(AcpLogEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:05Z".to_string(),
        direction: "in".to_string(),
        summary: "session/update (agent_message_chunk)".to_string(),
        raw: "{\"jsonrpc\":\"2.0\"}".to_string(),
    });

    let live = get_session_live_state(&mgr, sid.to_string())
        .await
        .expect("live state should be returned when logs are buffered");
    assert!(!live.is_running);
    assert_eq!(live.console_entries.len(), 3);
    assert_eq!(live.console_entries[0].text, "Thinking deeply...");
    assert_eq!(live.console_entries[1].text, "part1-part2\n");
    assert_eq!(live.console_entries[2].text, "next-line");
    assert_eq!(live.acp_logs.len(), 1);
    assert_eq!(live.acp_logs[0].direction, "in");

    // Verify bounded ring buffers evict oldest entries beyond cap
    for i in 0..(MAX_SESSION_CONSOLE_ENTRIES + 25) {
        mgr.push_console_entry(AcpConsoleEvent {
            session_id: sid.to_string(),
            timestamp: "2026-01-01T00:01:00Z".to_string(),
            source: "info".to_string(),
            title: None,
            text: format!("entry-{}", i),
        });
    }
    let console = mgr.get_console_entries(sid);
    assert_eq!(console.len(), MAX_SESSION_CONSOLE_ENTRIES);
    assert_eq!(
        console.last().unwrap().text,
        format!("entry-{}", MAX_SESSION_CONSOLE_ENTRIES + 24)
    );
    assert_eq!(console.first().unwrap().text, "entry-25");

    for i in 0..(MAX_SESSION_ACP_LOGS + 10) {
        mgr.push_acp_log(AcpLogEvent {
            session_id: sid.to_string(),
            timestamp: "2026-01-01T00:01:00Z".to_string(),
            direction: "out".to_string(),
            summary: format!("log-{}", i),
            raw: "{}".to_string(),
        });
    }
    let acp_logs = mgr.get_acp_logs(sid);
    assert_eq!(acp_logs.len(), MAX_SESSION_ACP_LOGS);
    assert_eq!(acp_logs.first().unwrap().summary, "log-10");
    assert_eq!(
        acp_logs.last().unwrap().summary,
        format!("log-{}", MAX_SESSION_ACP_LOGS + 9)
    );

    // Disconnect clears buffered logs when no active turn is running
    disconnect_session_acp(&db, &mgr, sid.to_string())
        .await
        .expect("disconnect");
    assert!(mgr.get_console_entries(sid).is_empty());
    assert!(mgr.get_acp_logs(sid).is_empty());
    assert!(get_session_live_state(&mgr, sid.to_string()).await.is_none());
}
