use std::sync::Arc;
use std::time::Duration;

use chrono::{TimeDelta, Utc};
use helix_core::captain::{
    emit_captain_trace, CaptainChildEventKind, CaptainInternalTraceEvent, CaptainManager,
    CaptainPendingChildEvent, CaptainState, CaptainTurnKind, MAX_COALESCED_DELTA_BYTES,
    MAX_RECENT_TRACES_PER_SESSION, MAX_TRACE_PAYLOAD_STRING_BYTES, MAX_TRACE_SUMMARY_BYTES,
};
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpConsoleEvent, AcpLogEvent, AcpSessionManager};
use helix_core::terminal::TerminalManager;
use helix_core::worker::delegate::MAX_TERMINAL_DELEGATION_SNAPSHOTS;
use helix_core::worker::{RemoteDelegationSnapshot, RemoteDelegationTracker};
use serde_json::json;
use sqlx::query;

#[tokio::test]
async fn test_list_captain_internal_messages_pagination_and_payload_cap() {
    let db = init_memory_db().await.expect("init memory db");
    let proj = service::create_project(
        &db,
        "Perf Test Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Captain Thread".to_string(),
        None,
    )
    .await
    .unwrap();

    let base_ts = Utc::now() - TimeDelta::seconds(100);

    // Insert 2 visible messages that must NEVER appear in internal log pagination.
    for i in 0..2 {
        query(
            "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at)
             VALUES (?, ?, 'assistant', ?, '[]', 'visible', ?)",
        )
        .bind(format!("vis-{}", i))
        .bind(&sess.id)
        .bind(format!("Visible message {}", i))
        .bind(base_ts + TimeDelta::seconds(i))
        .execute(&db)
        .await
        .unwrap();
    }

    // Insert 5 internal messages:
    // - int-0 and int-1 share the EXACT same timestamp to test rowid tie-breaking.
    // - int-4 is an oversized 40 KB JSON tool message to test summary extraction & truncation.
    let big_output = "x".repeat(40_000);
    let big_tool_json = json!({
        "name": "app_create_session",
        "status": "completed",
        "output": big_output,
    })
    .to_string();

    let fixtures = vec![
        ("int-0", "thought", "Thought 0".to_string(), base_ts + TimeDelta::seconds(10)),
        ("int-1", "thought", "Thought 1".to_string(), base_ts + TimeDelta::seconds(10)),
        ("int-2", "system", "Wakeup 2".to_string(), base_ts + TimeDelta::seconds(20)),
        ("int-3", "assistant", "Raw 3".to_string(), base_ts + TimeDelta::seconds(30)),
        ("int-4", "tool", big_tool_json.clone(), base_ts + TimeDelta::seconds(40)),
    ];

    for (id, role, content, ts) in &fixtures {
        query(
            "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at)
             VALUES (?, ?, ?, ?, '[]', 'internal', ?)",
        )
        .bind(id)
        .bind(&sess.id)
        .bind(role)
        .bind(content)
        .bind(ts)
        .execute(&db)
        .await
        .unwrap();
    }

    // Page 1: newest 2 internal messages with 1024-byte content cap.
    let page1 = service::list_captain_internal_messages(
        &db,
        sess.id.clone(),
        Some(2),
        None,
        None,
        Some(1024),
    )
    .await
    .unwrap();

    assert_eq!(page1.total_count, 5);
    assert!(page1.has_more);
    assert_eq!(page1.items.len(), 2);
    assert_eq!(page1.items[0].id, "int-3");
    assert_eq!(page1.items[1].id, "int-4");
    assert!(page1.items[1].content_truncated);
    assert_eq!(page1.items[1].content.len(), 1024);
    assert_eq!(page1.items[1].content_bytes, big_tool_json.len());
    assert_eq!(
        page1.items[1].summary.as_deref(),
        Some("app_create_session (completed)")
    );
    assert_eq!(page1.next_before_id.as_deref(), Some("int-3"));
    assert!(page1.next_before_created_at.is_some());

    // Page 2: next 2 older messages (int-1, int-2) — tests stopping right on a tie timestamp.
    let page2 = service::list_captain_internal_messages(
        &db,
        sess.id.clone(),
        Some(2),
        page1.next_before_created_at.clone(),
        page1.next_before_id.clone(),
        Some(1024),
    )
    .await
    .unwrap();
    assert!(page2.has_more);
    assert_eq!(
        page2.items.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["int-1", "int-2"]
    );

    // Page 3: final oldest message (int-0), sharing timestamp with int-1.
    let page3 = service::list_captain_internal_messages(
        &db,
        sess.id.clone(),
        Some(2),
        page2.next_before_created_at.clone(),
        page2.next_before_id.clone(),
        Some(1024),
    )
    .await
    .unwrap();
    assert!(!page3.has_more);
    assert_eq!(
        page3.items.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["int-0"]
    );
    assert!(page3.next_before_id.is_none());

    // Lazy full fetch for truncated item returns full content.
    let full = service::get_captain_internal_message(&db, sess.id.clone(), "int-4".to_string())
        .await
        .unwrap()
        .expect("internal message should exist");
    assert_eq!(full.content.len(), big_tool_json.len());

    // Visible messages are NOT exposed by get_captain_internal_message.
    let vis = service::get_captain_internal_message(&db, sess.id.clone(), "vis-0".to_string())
        .await
        .unwrap();
    assert!(vis.is_none());
}

#[test]
fn test_captain_trace_coalescing_and_payload_truncation() {
    let mgr = CaptainManager::default();
    let sid = "cap-trace-test";

    // Record a tool_call trace first.
    emit_captain_trace(
        None,
        &mgr,
        CaptainInternalTraceEvent {
            session_id: sid.to_string(),
            turn_id: "turn-1".to_string(),
            turn_kind: CaptainTurnKind::UserInitiated,
            trace_type: "tool_call".to_string(),
            summary: "s".repeat(MAX_TRACE_SUMMARY_BYTES + 200),
            payload: json!({
                "output": "o".repeat(MAX_TRACE_PAYLOAD_STRING_BYTES + 5000),
            }),
            timestamp: Utc::now().to_rfc3339(),
        },
    );

    // Stream 300 consecutive text_delta tokens in the same turn — they should
    // coalesce into a single trace entry and NOT evict the earlier tool_call.
    for _ in 0..300 {
        emit_captain_trace(
            None,
            &mgr,
            CaptainInternalTraceEvent {
                session_id: sid.to_string(),
                turn_id: "turn-1".to_string(),
                turn_kind: CaptainTurnKind::UserInitiated,
                trace_type: "text_delta".to_string(),
                summary: "hello ".to_string(),
                payload: json!({ "delta": "hello " }),
                timestamp: Utc::now().to_rfc3339(),
            },
        );
    }

    let live = mgr.get_live_state(sid, 0);
    assert_eq!(live.recent_traces.len(), 2);
    assert_eq!(live.recent_traces[0].trace_type, "tool_call");
    assert!(live.recent_traces[0].summary.len() <= MAX_TRACE_SUMMARY_BYTES);
    let tool_out = live.recent_traces[0].payload["output"].as_str().unwrap();
    assert!(tool_out.len() <= MAX_TRACE_PAYLOAD_STRING_BYTES);
    assert!(tool_out.ends_with("…[truncated]"));

    assert_eq!(live.recent_traces[1].trace_type, "text_delta");
    let coalesced = live.recent_traces[1].payload["delta"].as_str().unwrap();
    assert!(coalesced.len() <= MAX_COALESCED_DELTA_BYTES);
    assert!(coalesced.starts_with("hello hello "));

    // Pushing more than MAX_RECENT_TRACES_PER_SESSION distinct tool_call traces
    // remains strictly capped.
    for i in 0..(MAX_RECENT_TRACES_PER_SESSION + 25) {
        mgr.record_trace(
            sid,
            CaptainInternalTraceEvent {
                session_id: sid.to_string(),
                turn_id: format!("turn-{}", i),
                turn_kind: CaptainTurnKind::AutonomousWakeup,
                trace_type: "tool_call".to_string(),
                summary: format!("tool {}", i),
                payload: json!({}),
                timestamp: Utc::now().to_rfc3339(),
            },
        );
    }
    let live2 = mgr.get_live_state(sid, 0);
    assert_eq!(live2.recent_traces.len(), MAX_RECENT_TRACES_PER_SESSION);

    // clear_recent_traces drops trace memory while preserving runtime entry.
    mgr.clear_recent_traces(sid);
    let live3 = mgr.get_live_state(sid, 0);
    assert!(live3.recent_traces.is_empty());

    // remove_session removes all maps for the session.
    mgr.remove_session(sid);
    assert!(!mgr.has_session_runtime(sid));
}

#[tokio::test]
async fn test_delete_session_and_project_clean_all_in_memory_maps() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());

    let proj = service::create_project(
        &db,
        "Cleanup Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess1 = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Captain 1".to_string(),
        None,
    )
    .await
    .unwrap();
    let sess2 = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Captain 2".to_string(),
        None,
    )
    .await
    .unwrap();

    for sid in [&sess1.id, &sess2.id] {
        acp.captain_manager.set_status(
            sid,
            CaptainState::Thinking,
            "Working".to_string(),
            1,
        );
        acp.captain_manager.enqueue_child_event(
            db.clone(),
            Arc::downgrade(&acp),
            None,
            CaptainPendingChildEvent {
                captain_session_id: sid.clone(),
                child_session_id: "child-x".to_string(),
                child_title: "Child".to_string(),
                project_id: Some(proj.id.clone()),
                project_name: Some(proj.name.clone()),
                worktree_branch: None,
                event_kind: CaptainChildEventKind::TurnCompleted,
                summary: Some("Done".to_string()),
                timestamp: Utc::now().to_rfc3339(),
                requeue_on_loop_guard: false,
            },
        );
        acp.push_console_entry(AcpConsoleEvent {
            session_id: sid.clone(),
            timestamp: Utc::now().to_rfc3339(),
            source: "log".to_string(),
            title: Some("test".to_string()),
            text: "detail".to_string(),
        });
        acp.push_acp_log(AcpLogEvent {
            session_id: sid.clone(),
            timestamp: Utc::now().to_rfc3339(),
            direction: "in".to_string(),
            summary: "msg".to_string(),
            raw: "{}".to_string(),
        });
        acp.remote_delegations
            .upsert(RemoteDelegationSnapshot {
                remote_task_id: format!("rt-{}", sid),
                session_id: sid.clone(),
                parent_session_id: "parent-0".to_string(),
                node_id: "node-1".to_string(),
                node_name: "Worker".to_string(),
                node_kind: "peer".to_string(),
                title: "Delegated".to_string(),
                status: "completed".to_string(),
                error: None,
                keep_alive: false,
                remote_session_id: None,
                remote_working_dir: None,
                output: String::new(),
                started_at: Utc::now().to_rfc3339(),
                updated_at: Utc::now().to_rfc3339(),
            })
            .await;
    }

    assert!(acp.captain_manager.has_session_runtime(&sess1.id));
    assert!(acp.captain_manager.has_session_runtime(&sess2.id));
    assert_eq!(acp.remote_delegations.len().await, 2);

    // Delete sess1 via delete_session_with_events.
    service::delete_session_with_events(&db, &acp, None, sess1.id.clone())
        .await
        .unwrap();

    assert!(!acp.captain_manager.has_session_runtime(&sess1.id));
    assert!(acp.get_console_entries(&sess1.id).is_empty());
    assert!(acp.get_acp_logs(&sess1.id).is_empty());
    assert!(acp
        .session_config_override_locks
        .lock()
        .await
        .get(&sess1.id)
        .is_none());
    assert_eq!(acp.remote_delegations.len().await, 1);

    // Delete project (which owns sess2) via delete_project.
    service::delete_project(&db, &acp, proj.id.clone())
        .await
        .unwrap();

    assert!(!acp.captain_manager.has_session_runtime(&sess2.id));
    assert!(acp.get_console_entries(&sess2.id).is_empty());
    assert!(acp.get_acp_logs(&sess2.id).is_empty());
    assert!(acp
        .session_config_override_locks
        .lock()
        .await
        .get(&sess2.id)
        .is_none());
    assert_eq!(acp.remote_delegations.len().await, 0);
}

#[tokio::test]
async fn test_terminal_manager_prunes_exited_terminals() {
    let mgr = TerminalManager::default();
    let mut ids = Vec::new();

    for _ in 0..3 {
        #[cfg(windows)]
        let id = mgr
            .create(
                "cmd.exe".to_string(),
                vec!["/C".to_string(), "echo".to_string(), "ok".to_string()],
                vec![],
                None,
                None,
                None,
            )
            .unwrap();
        #[cfg(not(windows))]
        let id = mgr
            .create(
                "sh".to_string(),
                vec!["-c".to_string(), "echo ok".to_string()],
                vec![],
                None,
                None,
                None,
            )
            .unwrap();
        let _ = mgr.wait_for_exit(&id).await.unwrap();
        ids.push(id);
    }

    assert_eq!(mgr.len(), 3);

    // Enforce max_exited = 1 with a long TTL.
    let removed_cap = mgr.prune_exited_with_policy(Duration::from_secs(3600), 1);
    assert_eq!(removed_cap, 2);
    assert_eq!(mgr.len(), 1);

    // Enforce 0s TTL to reap the remaining exited terminal.
    let removed_ttl = mgr.prune_exited_with_policy(Duration::from_secs(0), 64);
    assert_eq!(removed_ttl, 1);
    assert!(mgr.is_empty());
}

#[tokio::test]
async fn test_remote_delegation_tracker_caps_terminal_snapshots() {
    let tracker = RemoteDelegationTracker::default();

    // Insert 2 active (running) delegations that must never be evicted.
    for i in 0..2 {
        tracker
            .upsert(RemoteDelegationSnapshot {
                remote_task_id: format!("active-{}", i),
                session_id: format!("sess-active-{}", i),
                parent_session_id: "parent-1".to_string(),
                node_id: "node-1".to_string(),
                node_name: "Node".to_string(),
                node_kind: "peer".to_string(),
                title: "Running".to_string(),
                status: "running".to_string(),
                error: None,
                keep_alive: false,
                remote_session_id: None,
                remote_working_dir: None,
                output: String::new(),
                started_at: format!("2026-01-01T00:00:{:02}Z", i),
                updated_at: format!("2026-01-01T00:00:{:02}Z", i),
            })
            .await;
    }

    // Insert MAX + 10 completed delegations.
    for i in 0..(MAX_TERMINAL_DELEGATION_SNAPSHOTS + 10) {
        tracker
            .upsert(RemoteDelegationSnapshot {
                remote_task_id: format!("done-{:04}", i),
                session_id: format!("sess-done-{}", i),
                parent_session_id: "parent-1".to_string(),
                node_id: "node-1".to_string(),
                node_name: "Node".to_string(),
                node_kind: "peer".to_string(),
                title: "Done".to_string(),
                status: "completed".to_string(),
                error: None,
                keep_alive: false,
                remote_session_id: None,
                remote_working_dir: None,
                output: String::new(),
                started_at: format!("2026-01-01T01:{:02}:{:02}Z", i / 60, i % 60),
                updated_at: format!("2026-01-01T01:{:02}:{:02}Z", i / 60, i % 60),
            })
            .await;
    }

    assert_eq!(tracker.len().await, MAX_TERMINAL_DELEGATION_SNAPSHOTS + 2);
    // Active entries remain intact.
    assert!(tracker.get("active-0").await.is_some());
    assert!(tracker.get("active-1").await.is_some());
    // Oldest completed entries were evicted.
    assert!(tracker.get("done-0000").await.is_none());
    // Newest completed entry remains.
    assert!(tracker
        .get(&format!("done-{:04}", MAX_TERMINAL_DELEGATION_SNAPSHOTS + 9))
        .await
        .is_some());
}
