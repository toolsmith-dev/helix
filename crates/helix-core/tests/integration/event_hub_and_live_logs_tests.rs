use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{
    parse_session_update_notification, PlanEntry, SessionUpdate, MAX_LIVE_TOOL_FIELD_BYTES,
};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink, FanoutEventSink};
use helix_core::service::{
    create_agent_connection, create_project, create_session, disconnect_session_acp,
    get_session_live_state, list_messages_for_session, list_pending_permission_events,
    normalize_plan_entries, send_prompt, AcpConsoleEvent, AcpLogEvent, AcpSessionManager,
    ActiveTurnEntry, CachedAcpSession, FileChangeEntry, PendingPermission, PersistedSubagent,
    MAX_ACP_LOG_SUMMARY_BYTES, MAX_LIVE_SUBAGENT_FIELD_BYTES, MAX_PLAN_ENTRY_CONTENT_BYTES,
    MAX_PLAN_ENTRIES, MAX_SESSION_ACP_LOGS, MAX_SESSION_CONSOLE_ENTRIES,
    MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES,
};
use helix_core::storage::{MAX_CHANGES_SNAPSHOT_BYTES, MAX_SINGLE_FILE_DIFF_BYTES};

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
    let suffix = "\n... [truncated]";
    let prefix = "... [truncated]\n";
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
    let command_budget = MAX_LIVE_TOOL_FIELD_BYTES - suffix.len();
    let mut expected_command = String::from("cmd ");
    while expected_command.len() + "🚀".len() <= command_budget {
        expected_command.push_str("🚀");
    }
    expected_command.push_str(suffix);
    assert_eq!(command, expected_command);
    assert!(command.len() <= MAX_LIVE_TOOL_FIELD_BYTES);

    let output = output.expect("output");
    let output_budget = MAX_LIVE_TOOL_FIELD_BYTES - prefix.len();
    let mut start = emoji_output.len() - output_budget;
    while start < emoji_output.len() && !emoji_output.is_char_boundary(start) {
        start += 1;
    }
    let expected_output = format!("{}{}", prefix, &emoji_output[start..]);
    assert_eq!(output, expected_output);
    assert!(output.len() <= MAX_LIVE_TOOL_FIELD_BYTES);
    assert!(output.ends_with("🚀end"));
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
        text: large.clone(),
    });

    let console = mgr.get_console_entries(sid);
    assert_eq!(console.len(), 1);
    let text = &console[0].text;
    let prefix = "... [truncated]\n";
    let tail_budget = MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES - prefix.len();
    let mut start = large.len() - tail_budget;
    while start < large.len() && !large.is_char_boundary(start) {
        start += 1;
    }
    let expected = format!("{}{}", prefix, &large[start..]);
    assert_eq!(text, &expected);
    assert!(text.len() <= MAX_SESSION_CONSOLE_ENTRY_TEXT_BYTES);
    assert!(text.ends_with(marker));
    assert_eq!(text.matches("... [truncated]").count(), 1);

    // Live-state hydration must expose the same capped text.
    let live = get_session_live_state(&mgr, sid.to_string())
        .await
        .expect("live state with buffered console output");
    assert_eq!(live.console_entries[0].text, *text);
}

#[tokio::test]
async fn live_state_normalizes_oversized_subagent_fields_and_pending_permission_raw_input() {
    let mgr = AcpSessionManager::default();
    let sid = "session-live-payload-caps";
    let huge_output = format!(
        "{}🚀SUBAGENT-END",
        "o".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 2048)
    );
    let huge_prompt = format!(
        "PROMPT-START {}",
        "p".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 2048)
    );
    let subagent = PersistedSubagent {
        session_id: "child-live".to_string(),
        parent_session_id: Some(sid.to_string()),
        title: Some("Child".to_string()),
        description: Some(format!(
            "DESC-START {}",
            "d".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 1024)
        )),
        status: "running".to_string(),
        stop_reason: None,
        error: Some(format!(
            "ERR-START {}",
            "e".repeat(MAX_LIVE_SUBAGENT_FIELD_BYTES + 1024)
        )),
        cwd: Some("/repo".to_string()),
        prompt: Some(huge_prompt),
        output: Some(huge_output),
    };

    mgr.active_turns.lock().unwrap().insert(
        sid.to_string(),
        ActiveTurnEntry {
            turn_id: 1,
            started_at_ms: 1,
            streaming_text: Arc::new(Mutex::new(String::new())),
            streaming_thought: Arc::new(Mutex::new(String::new())),
            tool_calls: Arc::new(Mutex::new(Vec::new())),
            plan: Arc::new(Mutex::new(Vec::new())),
            subagents: Arc::new(Mutex::new(vec![subagent])),
            compactions: Arc::new(Mutex::new(Vec::new())),
        },
    );

    let (tx, _rx) = tokio::sync::oneshot::channel();
    mgr.pending_permissions.lock().await.insert(
        "perm-1".to_string(),
        PendingPermission {
            session_id: sid.to_string(),
            project_id: None,
            tool_name: "write_file".to_string(),
            event_payload: json!({
                "requestId": "perm-1",
                "sessionId": sid,
                "title": "Permission".repeat(100),
                "toolName": "write_file",
                "rawInput": {
                    "path": "/repo/file.txt",
                    "content": "z".repeat(32 * 1024),
                    "nested": ["q".repeat(20 * 1024)]
                }
            }),
            created_at: chrono::Utc::now(),
            tx,
        },
    );

    let live = get_session_live_state(&mgr, sid.to_string())
        .await
        .expect("active turn live state");
    let subagent = &live.subagents[0];
    let output = subagent.output.as_deref().expect("output");
    assert!(output.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(output.starts_with("... [truncated]\n"));
    assert!(output.ends_with("🚀SUBAGENT-END"));
    let prompt = subagent.prompt.as_deref().expect("prompt");
    assert!(prompt.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(prompt.starts_with("PROMPT-START "));
    assert!(prompt.ends_with("\n... [truncated]"));
    let description = subagent.description.as_deref().expect("description");
    assert!(description.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(description.starts_with("DESC-START "));
    assert!(description.ends_with("\n... [truncated]"));
    let error = subagent.error.as_deref().expect("error");
    assert!(error.len() <= MAX_LIVE_SUBAGENT_FIELD_BYTES);
    assert!(error.starts_with("ERR-START "));
    assert!(error.ends_with("\n... [truncated]"));

    let raw_input = &live.pending_permissions[0]["rawInput"];
    let content = raw_input["content"].as_str().expect("content string");
    assert!(content.len() <= 16 * 1024);
    assert!(content.starts_with('z'));
    assert!(content.ends_with("\n... [truncated]"));
    let nested = raw_input["nested"][0].as_str().expect("nested string");
    assert!(nested.len() <= 16 * 1024);
    assert!(nested.ends_with("\n... [truncated]"));
}

#[tokio::test]
async fn acp_log_summary_is_capped_and_pending_permission_containers_are_truncated() {
    let mgr = AcpSessionManager::default();
    let sid = "session-log-summary-cap";
    let huge_summary = format!(
        "ERROR-START {}",
        "e".repeat(MAX_ACP_LOG_SUMMARY_BYTES + 1024)
    );
    mgr.push_acp_log(AcpLogEvent {
        session_id: sid.to_string(),
        timestamp: "2026-01-01T00:00:00Z".to_string(),
        direction: "in".to_string(),
        summary: huge_summary,
        raw: "{}".to_string(),
    });
    let logs = mgr.get_acp_logs(sid);
    assert_eq!(logs.len(), 1);
    let summary = &logs[0].summary;
    assert!(summary.len() <= MAX_ACP_LOG_SUMMARY_BYTES);
    assert!(summary.starts_with("ERROR-START "));
    assert!(summary.ends_with("\n... [truncated]"));
    assert_eq!(summary.matches("... [truncated]").count(), 1);

    let arr: Vec<Value> = (0..300).map(|i| json!(i)).collect();
    let mut obj = serde_json::Map::new();
    for i in 0..300 {
        obj.insert(format!("key_{}", i), json!({ "value": i }));
    }
    let (tx, _rx) = tokio::sync::oneshot::channel();
    mgr.pending_permissions.lock().await.insert(
        "perm-containers".to_string(),
        PendingPermission {
            session_id: sid.to_string(),
            project_id: None,
            tool_name: "write_file".to_string(),
            event_payload: json!({
                "requestId": "perm-containers",
                "sessionId": sid,
                "title": "Permission",
                "toolName": "write_file",
                "rawInput": {
                    "arr": arr,
                    "obj": obj,
                    "deep": { "text": "q".repeat(20 * 1024) }
                }
            }),
            created_at: chrono::Utc::now(),
            tx,
        },
    );

    let live = get_session_live_state(&mgr, sid.to_string())
        .await
        .expect("live state with pending permission");
    let raw_input = &live.pending_permissions[0]["rawInput"];
    assert_eq!(raw_input["arr"].as_array().expect("arr").len(), 256);
    assert_eq!(raw_input["obj"].as_object().expect("obj").len(), 256);
    let deep_text = raw_input["deep"]["text"].as_str().expect("deep text");
    assert!(deep_text.len() <= 16 * 1024);
    assert!(deep_text.ends_with("\n... [truncated]"));

    let listed = list_pending_permission_events(&mgr).await;
    assert_eq!(listed.len(), 1);
    let listed_input = &listed[0]["rawInput"];
    assert_eq!(listed_input["arr"].as_array().expect("arr").len(), 256);
    assert_eq!(listed_input["obj"].as_object().expect("obj").len(), 256);
    let listed_text = listed_input["deep"]["text"]
        .as_str()
        .expect("listed deep text");
    assert!(listed_text.len() <= 16 * 1024);
    assert!(listed_text.ends_with("\n... [truncated]"));
}

#[test]
fn plan_entries_are_bounded_and_content_is_capped_from_head_utf8_safely() {
    let mut entries: Vec<PlanEntry> = (0..300)
        .map(|i| PlanEntry {
            content: format!("step {}", i),
            status: "pending".to_string(),
            priority: None,
        })
        .collect();
    let suffix = "\n... [truncated]";
    let body_budget = MAX_PLAN_ENTRY_CONTENT_BYTES - suffix.len();
    let mut expected = String::from("PLAN-START ");
    while expected.len() + "🚀".len() <= body_budget {
        expected.push_str("🚀");
    }
    expected.push_str(suffix);
    entries[0].content = format!(
        "PLAN-START {}IGNORED",
        "🚀".repeat(MAX_PLAN_ENTRY_CONTENT_BYTES / 4 + 64)
    );

    normalize_plan_entries(&mut entries);
    assert_eq!(entries.len(), MAX_PLAN_ENTRIES);
    assert_eq!(entries[0].content, expected);
    assert!(entries[0].content.len() <= MAX_PLAN_ENTRY_CONTENT_BYTES);
}

fn assert_capped_file_changes_value(changes: &Value) -> Vec<FileChangeEntry> {
    let entries: Vec<FileChangeEntry> =
        serde_json::from_value(changes.clone()).expect("file changes payload");
    assert!(!entries.is_empty());
    for entry in &entries {
        assert!(
            entry.diff.len() <= MAX_SINGLE_FILE_DIFF_BYTES,
            "file {} diff len {} exceeds cap",
            entry.path,
            entry.diff.len()
        );
    }
    assert!(
        entries.iter().any(|e| e.diff_omitted_reason.as_deref() == Some("truncated")),
        "expected at least one truncated diff in oversized fixture"
    );
    let serialized = serde_json::to_string(&entries).expect("serialize capped changes");
    assert!(
        serialized.len() <= MAX_CHANGES_SNAPSHOT_BYTES,
        "snapshot len {} exceeds {}",
        serialized.len(),
        MAX_CHANGES_SNAPSHOT_BYTES
    );
    entries
}

struct FileChangesMockTransport {
    dir: PathBuf,
    wrote: AtomicBool,
}

impl FileChangesMockTransport {
    fn new(dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            dir,
            wrote: AtomicBool::new(false),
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
impl Transport for FileChangesMockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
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
        let id = Self::extract_id(&request);
        let method = serde_json::from_str::<Value>(&request)
            .ok()
            .and_then(|v| v.get("method").and_then(|m| m.as_str()).map(str::to_string))
            .unwrap_or_default();
        if method == "session/prompt" {
            if !self.wrote.swap(true, Ordering::SeqCst) {
                for i in 0..20 {
                    std::fs::write(
                        self.dir.join(format!("big_{}.txt", i)),
                        "x".repeat(100 * 1024),
                    )?;
                }
            }
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-file-changes-cap",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-mutate",
                            "title": "bash",
                            "name": "bash",
                            "kind": "execute",
                            "status": "completed"
                        }
                    }
                })
                .to_string(),
            );
        }
        Ok(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "end_turn" }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn live_turn_file_changes_are_capped_before_emit_and_persist() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let dir = std::env::temp_dir().join(format!(
        "helix-file-changes-cap-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp workspace");

    let project = create_project(
        &db,
        "FileChangesCapProj".to_string(),
        String::new(),
        String::new(),
        dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent = create_agent_connection(
        &db,
        "Mock".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "File changes cap".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let transport = FileChangesMockTransport::new(dir.clone());
    let client = Arc::new(AcpClient::from_transport(transport));
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        CachedAcpSession {
            agent_id: agent.id.clone(),
            client,
            acp_session_id: "acp-file-changes-cap".to_string(),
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
            working_dir: dir.to_string_lossy().to_string(),
            last_activity: Arc::new(std::sync::Mutex::new(std::time::Instant::now())),
        },
    );

    let (sink, recorded) = RecordingSink::new();
    send_prompt(
        Some(Arc::new(sink) as Arc<dyn EventSink>),
        &db,
        &acp_manager,
        session.id.clone(),
        "modify many files".to_string(),
        None,
    )
    .await
    .expect("send prompt");

    let events = recorded.lock().unwrap().clone();
    let event_changes = events
        .iter()
        .find(|(e, p)| e == "prompt-update" && p["type"] == "fileChanges")
        .map(|(_, p)| p["changes"].clone())
        .expect("expected emitted fileChanges prompt-update");
    let capped_entries = assert_capped_file_changes_value(&event_changes);
    assert_eq!(capped_entries.len(), 20);

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let persisted = msgs
        .iter()
        .find(|m| m.role == "changes")
        .expect("persisted changes message");
    let persisted_value: Value =
        serde_json::from_str(&persisted.content).expect("persisted changes json");
    assert_eq!(event_changes, persisted_value);

    let _ = std::fs::remove_dir_all(&dir);
}
