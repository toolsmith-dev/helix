use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use helix_core::acp::protocol::{
    parse_session_update_notification, SessionUpdate, MAX_LIVE_TOOL_FIELD_BYTES,
};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink, FanoutEventSink};
use helix_core::service::{
    disconnect_session_acp, get_session_live_state, AcpConsoleEvent, AcpLogEvent,
    AcpSessionManager, MAX_SESSION_ACP_LOGS, MAX_SESSION_CONSOLE_ENTRIES,
    MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES,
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

fn parse_tool_call_from_update(update: Value) -> (Option<String>, Option<String>, String) {
    let line = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": update
        }
    })
    .to_string();
    let Some(SessionUpdate::ToolCall {
        title,
        command,
        output,
        ..
    }) = parse_session_update_notification(&line)
    else {
        panic!("expected parsed tool call");
    };
    (command, output, title)
}

#[test]
fn acp_tool_call_caps_command_and_title_from_head_and_output_from_tail() {
    let large_command = format!("cargo run --{}", "x".repeat(MAX_LIVE_TOOL_FIELD_BYTES + 2048));
    let large_title = format!("Title {}", "t".repeat(MAX_LIVE_TOOL_FIELD_BYTES + 1024));
    let large_output = format!(
        "{}fatal: the final error line must stay visible",
        "o".repeat(MAX_LIVE_TOOL_FIELD_BYTES + 4096)
    );
    let (command, output, title) = parse_tool_call_from_update(json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "tool-1",
        "title": large_title,
        "status": "completed",
        "rawInput": { "command": large_command },
        "rawOutput": large_output
    }));

    let command = command.expect("command");
    assert!(command.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(command.starts_with("cargo run --"));
    assert!(command.ends_with("\n... [truncated]"));

    let title = title;
    assert!(title.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(title.starts_with("Title "));
    assert!(title.ends_with("\n... [truncated]"));

    let output = output.expect("output");
    assert!(output.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(output.starts_with("... [truncated]\n"));
    assert!(output.ends_with("fatal: the final error line must stay visible"));
}

#[test]
fn acp_tool_call_stdout_stderr_output_keeps_stderr_tail() {
    let (_, output, _) = parse_tool_call_from_update(json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "tool-2",
        "status": "failed",
        "rawOutput": {
            "stdout": "s".repeat(MAX_LIVE_TOOL_FIELD_BYTES + 1024),
            "stderr": "[stderr] final compiler error"
        }
    }));

    let output = output.expect("output");
    assert!(output.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(output.starts_with("... [truncated]\n"));
    assert!(output.contains("[stderr] final compiler error"));
    assert!(output.ends_with("final compiler error"));
}

#[test]
fn acp_tool_call_truncation_respects_utf8_boundaries_in_both_directions() {
    let emoji_command = format!("cmd {}", "🚀".repeat(MAX_LIVE_TOOL_FIELD_BYTES / 4 + 256));
    let emoji_output = format!(
        "{}🚀end",
        "é".repeat(MAX_LIVE_TOOL_FIELD_BYTES / 2 + 512)
    );
    let (command, output, _) = parse_tool_call_from_update(json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "tool-utf8",
        "title": "utf8",
        "status": "completed",
        "rawInput": { "command": emoji_command },
        "rawOutput": emoji_output
    }));

    let command = command.expect("command");
    assert!(command.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(command.starts_with("cmd 🚀"));
    assert!(command.ends_with("\n... [truncated]"));

    let output = output.expect("output");
    assert!(output.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(output.starts_with("... [truncated]\n"));
    assert!(output.ends_with("🚀end"));
    // Every byte before the prefix was cut on a char boundary: re-slicing must stay valid.
    assert!(output.is_char_boundary(output.len()));
}

#[tokio::test]
async fn acp_session_manager_caps_coalesced_console_entry_text() {
    let mgr = AcpSessionManager::default();
    let sid = "session-large-console";
    let older = "a".repeat(MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    let newer = "newest-output";

    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:00Z".to_string(),
        source: "stdout".to_string(),
        title: Some("cargo test".to_string()),
        text: older,
    });
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:01Z".to_string(),
        source: "stdout".to_string(),
        title: Some("cargo test".to_string()),
        text: newer.to_string(),
    });

    let console = mgr.get_console_entries(sid);
    assert_eq!(console.len(), 1);
    let text = &console[0].text;
    assert!(text.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    assert!(text.starts_with("... [truncated]\n"));
    assert!(text.ends_with(newer));

    // Repeated coalescing must stay capped and keep the most recent output.
    for i in 0..8 {
        mgr.push_console_entry(AcpConsoleEvent {
            session_id: sid.to_string(),
            timestamp: "2026-01-01T00:00:02Z".to_string(),
            source: "stdout".to_string(),
            title: Some("cargo test".to_string()),
            text: format!("chunk-{}-{}", i, "z".repeat(16 * 1024)),
        });
    }
    let console = mgr.get_console_entries(sid);
    assert_eq!(console.len(), 1);
    let text = &console[0].text;
    assert!(text.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    assert!(text.starts_with("... [truncated]\n"));
    assert!(text.ends_with(&format!("chunk-7-{}", "z".repeat(16 * 1024))));
    assert_eq!(text.matches("... [truncated]").count(), 1);
}

#[tokio::test]
async fn acp_session_manager_caps_non_coalesced_console_entry_from_tail_utf8_safely() {
    let mgr = AcpSessionManager::default();
    let sid = "session-large-info";
    let marker = "🚀END-MARKER";
    let large = format!(
        "{}👀{}",
        "é".repeat(MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES / 2 + 1024),
        marker
    );
    mgr.push_console_entry(AcpConsoleEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:00Z".to_string(),
        source: "info".to_string(),
        title: Some("huge".to_string()),
        text: large,
    });

    let console = mgr.get_console_entries(sid);
    assert_eq!(console.len(), 1);
    let text = &console[0].text;
    assert!(text.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    assert!(text.starts_with("... [truncated]\n"));
    assert!(text.ends_with(marker));
    assert!(text.is_char_boundary(0));

    // Live-state hydration must expose the same capped text.
    let live = get_session_live_state(&mgr, sid.to_string())
        .await
        .expect("live state with buffered console output");
    assert!(live.console_entries[0].text.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    assert!(live.console_entries[0].text.ends_with(marker));
}
