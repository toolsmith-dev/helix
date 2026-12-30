use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Map, Value};
use tokio::sync::oneshot;

use helix_core::activity::{
    get_inbox_summary, get_project_activity_summary, ActionNeededKind,
    EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::app_control::mcp::{captain_tool_definitions, AppControlMcpServer};
use helix_core::app_control::workspace::{handle_start_teamwork, WorkspaceContext};
use helix_core::app_control::{AppControlManager, APP_CONTROL_CHANGED_EVENT};
use helix_core::captain::{
    build_captain_system_prompt, clear_completed_captain_workstreams, dismiss_captain_workstream,
    handle_captain_post_message, list_captain_workstreams, milestone_looks_like_needs_attention,
    restore_captain_workstream, set_captain_workstream_status, CaptainWorkstreamState,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::host_resources::HostResourceMetrics;
use helix_core::models::{
    SESSION_KIND_CAPTAIN, WORKSTREAM_STATUS_FAILED, WORKSTREAM_STATUS_MERGED,
    WORKSTREAM_STATUS_READY,
};
use helix_core::notifications::{
    dismiss_open_captain_milestone_notifications, list_notifications, ListNotificationsFilter,
    NOTIFICATION_KIND_CAPTAIN_MILESTONE, NOTIFICATION_URGENCY_ACTION_NEEDED,
    NOTIFICATION_URGENCY_INFO,
};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};
use helix_core::teamwork::engine::start_teamwork_run;
use helix_core::teamwork::StartTeamworkRunInput;
use helix_core::ui_preferences::UiSettings;

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: Arc::clone(&events),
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

fn make_active_turn_entry() -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    }
}

async fn insert_pending_permission(
    acp: &AcpSessionManager,
    req_id: &str,
    session_id: &str,
    project_id: Option<&str>,
) {
    let (tx, _rx) = oneshot::channel();
    let mut perms = acp.pending_permissions.lock().await;
    perms.insert(
        req_id.to_string(),
        PendingPermission {
            session_id: session_id.to_string(),
            project_id: project_id.map(str::to_string),
            tool_name: "bash".to_string(),
            tx,
            event_payload: json!({
                "requestId": req_id,
                "sessionId": session_id,
                "title": "Run shell command"
            }),
            created_at: Utc::now(),
        },
    );
}

async fn insert_pending_question(db: &helix_core::db::Db, session_id: &str, question: &str) {
    let payload = json!({
        "toolCallId": "q-1",
        "name": "ask_question",
        "title": "ask_question",
        "status": "in_progress",
        "rawInput": {
            "questions": [{
                "question": question,
                "header": "Confirm"
            }]
        }
    });
    service::create_message(
        db,
        session_id.to_string(),
        "tool".to_string(),
        payload.to_string(),
        None,
    )
    .await
    .unwrap();
}

async fn insert_teamwork_run(
    db: &helix_core::db::Db,
    run_id: &str,
    session_id: &str,
    status: &str,
) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at)
         VALUES (?, ?, NULL, 'Goal', ?, '{}', ?, NULL, ?, ?)",
    )
    .bind(run_id)
    .bind(session_id)
    .bind(status)
    .bind(now)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .unwrap();
}

async fn insert_teamwork_task(
    db: &helix_core::db::Db,
    task_id: &str,
    run_id: &str,
    task_key: &str,
    status: &str,
    worker_session_id: Option<&str>,
) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, assigned_role, status, worker_session_id, created_at, updated_at)
         VALUES (?, ?, ?, 'Task', 'Desc', 'engineer', ?, ?, ?, ?)",
    )
    .bind(task_id)
    .bind(run_id)
    .bind(task_key)
    .bind(status)
    .bind(worker_session_id)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .unwrap();
}

#[tokio::test]
async fn migration_adds_workstream_columns_cleanly() {
    let db = init_memory_db().await.unwrap();
    let cols: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('sessions')")
        .fetch_all(&db)
        .await
        .unwrap();
    assert!(cols.contains(&"workstream_status".to_string()));
    assert!(cols.contains(&"workstream_dismissed_at".to_string()));
    assert!(cols.contains(&"workstream_auto_merge_suppressed_at".to_string()));

    // Verify captain_post_message MCP tool definition includes the new parameters
    let defs = captain_tool_definitions();
    let post_def = defs
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d.get("name").and_then(Value::as_str) == Some("captain_post_message"))
        .expect("captain_post_message definition must exist");
    let props = post_def["inputSchema"]["properties"].as_object().unwrap();
    assert!(props.contains_key("needsAttention"));
    assert!(props.contains_key("suggestedActions"));
    assert!(props.contains_key("workstreamStatus"));

    let sess = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Fresh Session".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert!(sess.workstream_status.is_none());
    assert!(sess.workstream_dismissed_at.is_none());
    assert!(sess.workstream_auto_merge_suppressed_at.is_none());
}

#[tokio::test]
async fn workstream_state_derivation_priority_and_teamwork_rollups() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "Alpha".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/alpha".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let mk_child = |title: &str| {
        let db = db.clone();
        let pid = project.id.clone();
        let cap_id = captain.id.clone();
        let title = title.to_string();
        async move {
            let s = service::create_session_with_worker_and_kind(
                &db,
                Some(pid),
                title,
                None,
                None,
                None,
            )
            .await
            .unwrap();
            sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                .bind(&cap_id)
                .bind(&s.id)
                .execute(&db)
                .await
                .unwrap();
            s
        }
    };

    // 1. Idle fallback
    let ws_idle = mk_child("Idle WS").await;

    // 2. Ready via assistant output
    let ws_ready_output = mk_child("Ready Output WS").await;
    service::create_message(
        &db,
        ws_ready_output.id.clone(),
        "assistant".to_string(),
        "Implemented feature and all tests pass.".to_string(),
        None,
    )
    .await
    .unwrap();

    // 3. Ready via completed Teamwork run (no assistant message)
    let ws_ready_tw = mk_child("Ready Teamwork WS").await;
    insert_teamwork_run(&db, "run-completed", &ws_ready_tw.id, "completed").await;

    // 4. Ready via Captain milestone reference (no assistant message)
    let ws_ready_milestone = mk_child("Ready Milestone WS").await;
    let milestone_args = json!({
        "content": "Milestone completed.",
        "kind": "milestone",
        "needsAttention": false,
        "relatedSessionIds": [ws_ready_milestone.id]
    });
    handle_captain_post_message(
        &db,
        &acp,
        None,
        &captain.id,
        milestone_args.as_object().unwrap(),
    )
    .await
    .unwrap();

    // 5. Merged overrides ready
    let ws_merged = mk_child("Merged WS").await;
    service::create_message(
        &db,
        ws_merged.id.clone(),
        "assistant".to_string(),
        "Merged cleanly.".to_string(),
        None,
    )
    .await
    .unwrap();
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_merged.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // 6. Failed via Teamwork run failed
    let ws_failed_tw = mk_child("Failed Teamwork WS").await;
    insert_teamwork_run(&db, "run-failed", &ws_failed_tw.id, "failed").await;

    // 7. Failed via explicit workstream_status = 'failed'
    let ws_failed_explicit = mk_child("Failed Explicit WS").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_failed_explicit.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .unwrap();

    // 8. Running via active ACP turn (overrides explicit failed!)
    let ws_running_acp = mk_child("Running ACP WS").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_running_acp.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .unwrap();
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_running_acp.id.clone(), make_active_turn_entry());

    // 9. Running via active Teamwork run
    let ws_running_tw = mk_child("Running Teamwork WS").await;
    insert_teamwork_run(&db, "run-active", &ws_running_tw.id, "running").await;

    // 10. NeedsYou via pending permission on active Teamwork worker (overrides running!)
    let ws_needs_you_worker_perm = mk_child("NeedsYou Worker Perm WS").await;
    let worker_sess = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Worker 1".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    insert_teamwork_run(&db, "run-worker-perm", &ws_needs_you_worker_perm.id, "running").await;
    insert_teamwork_task(
        &db,
        "task-perm",
        "run-worker-perm",
        "T1",
        "in_progress",
        Some(&worker_sess.id),
    )
    .await;
    insert_pending_permission(&acp, "req-worker-1", &worker_sess.id, Some(&project.id)).await;

    // 11. NeedsYou via pending question on workstream (overrides active turn!)
    let ws_needs_you_q = mk_child("NeedsYou Question WS").await;
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_needs_you_q.id.clone(), make_active_turn_entry());
    insert_pending_question(&db, &ws_needs_you_q.id, "Which DB engine?").await;

    let list = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = list
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();

    assert_eq!(by_id[&ws_idle.id].state, CaptainWorkstreamState::Idle);
    assert_eq!(by_id[&ws_ready_output.id].state, CaptainWorkstreamState::Ready);
    assert_eq!(by_id[&ws_ready_tw.id].state, CaptainWorkstreamState::Ready);
    assert_eq!(
        by_id[&ws_ready_milestone.id].state,
        CaptainWorkstreamState::Ready
    );
    assert_eq!(by_id[&ws_merged.id].state, CaptainWorkstreamState::Merged);
    assert_eq!(
        by_id[&ws_merged.id].workstream_status.as_deref(),
        Some("merged")
    );
    assert_eq!(by_id[&ws_failed_tw.id].state, CaptainWorkstreamState::Failed);
    assert_eq!(
        by_id[&ws_failed_explicit.id].state,
        CaptainWorkstreamState::Failed
    );
    assert_eq!(
        by_id[&ws_running_acp.id].state,
        CaptainWorkstreamState::Running
    );
    assert!(by_id[&ws_running_acp.id].is_running);
    assert_eq!(
        by_id[&ws_running_tw.id].state,
        CaptainWorkstreamState::Running
    );
    assert!(by_id[&ws_running_tw.id].is_running);
    assert_eq!(
        by_id[&ws_needs_you_worker_perm.id].state,
        CaptainWorkstreamState::NeedsYou
    );
    assert!(by_id[&ws_needs_you_worker_perm.id].has_pending_permission);
    assert_eq!(
        by_id[&ws_needs_you_q.id].state,
        CaptainWorkstreamState::NeedsYou
    );
    assert!(by_id[&ws_needs_you_q.id].has_pending_question);
}

#[tokio::test]
async fn explicit_merged_status_overrides_needs_you_running_and_failed() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "Merged Precedence".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/merged-precedence".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let mk_child = |title: &str| {
        let db = db.clone();
        let pid = project.id.clone();
        let cap_id = captain.id.clone();
        let title = title.to_string();
        async move {
            let s = service::create_session_with_worker_and_kind(
                &db,
                Some(pid),
                title,
                None,
                None,
                None,
            )
            .await
            .unwrap();
            sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                .bind(&cap_id)
                .bind(&s.id)
                .execute(&db)
                .await
                .unwrap();
            s
        }
    };

    // Merged + pending permission (needs_you) stays Merged while retaining the flag.
    let ws_perm = mk_child("Merged Pending Permission").await;
    insert_pending_permission(&acp, "req-merged-perm", &ws_perm.id, Some(&project.id)).await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_perm.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // Merged + pending question + active turn stays Merged with both raw flags.
    let ws_question = mk_child("Merged Pending Question").await;
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_question.id.clone(), make_active_turn_entry());
    insert_pending_question(&db, &ws_question.id, "Which branch?").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_question.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // Merged + active ACP turn (running) stays Merged.
    let ws_running_acp = mk_child("Merged Running ACP").await;
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_running_acp.id.clone(), make_active_turn_entry());
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_running_acp.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // Merged + active Teamwork run (running) stays Merged.
    let ws_running_tw = mk_child("Merged Running Teamwork").await;
    insert_teamwork_run(&db, "run-merged-active", &ws_running_tw.id, "running").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_running_tw.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // Merged + failed Teamwork run stays Merged.
    let ws_failed_tw = mk_child("Merged Failed Teamwork").await;
    insert_teamwork_run(&db, "run-merged-failed", &ws_failed_tw.id, "failed").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_failed_tw.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();

    // Merged + dismissed + pending question keeps dismissed_at and pending flag.
    let ws_dismissed = mk_child("Merged Dismissed").await;
    insert_pending_question(&db, &ws_dismissed.id, "Still pending?").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_dismissed.id,
        Some(WORKSTREAM_STATUS_MERGED),
    )
    .await
    .unwrap();
    dismiss_captain_workstream(&db, &acp, None, &ws_dismissed.id)
        .await
        .unwrap();

    // Non-merged precedence is unchanged: running / needs_you still beat explicit failed.
    let ws_failed_running = mk_child("Failed Running").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_failed_running.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .unwrap();
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_failed_running.id.clone(), make_active_turn_entry());

    let ws_failed_pending = mk_child("Failed Pending").await;
    set_captain_workstream_status(
        &db,
        &acp,
        None,
        &ws_failed_pending.id,
        Some(WORKSTREAM_STATUS_FAILED),
    )
    .await
    .unwrap();
    insert_pending_question(&db, &ws_failed_pending.id, "Blocked?").await;

    let list = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = list
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();

    for (
        id,
        expect_pending_permission,
        expect_pending_question,
        expect_running,
        expect_dismissed,
    ) in [
        (&ws_perm.id, true, false, false, false),
        (&ws_question.id, false, true, true, false),
        (&ws_running_acp.id, false, false, true, false),
        (&ws_running_tw.id, false, false, true, false),
        (&ws_failed_tw.id, false, false, false, false),
        (&ws_dismissed.id, false, true, false, true),
    ] {
        let summary = &by_id[id];
        assert_eq!(summary.state, CaptainWorkstreamState::Merged, "state for {id}");
        assert_eq!(
            summary.workstream_status.as_deref(),
            Some(WORKSTREAM_STATUS_MERGED)
        );
        assert_eq!(
            summary.has_pending_permission, expect_pending_permission,
            "pending permission for {id}"
        );
        assert_eq!(
            summary.has_pending_question, expect_pending_question,
            "pending question for {id}"
        );
        assert_eq!(summary.is_running, expect_running, "running for {id}");
        assert_eq!(
            summary.dismissed_at.is_some(),
            expect_dismissed,
            "dismissed for {id}"
        );
    }
    assert_eq!(
        by_id[&ws_failed_running.id].state,
        CaptainWorkstreamState::Running
    );
    assert_eq!(
        by_id[&ws_failed_pending.id].state,
        CaptainWorkstreamState::NeedsYou
    );
}

#[tokio::test]
async fn dismiss_restore_clear_completed_and_auto_restore_lifecycle() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let project = service::create_project(
        &db,
        "Beta".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/beta".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain Beta".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let mk_child = |title: &str| {
        let db = db.clone();
        let pid = project.id.clone();
        let cap_id = captain.id.clone();
        let title = title.to_string();
        async move {
            let s = service::create_session_with_worker_and_kind(
                &db,
                Some(pid),
                title,
                None,
                None,
                None,
            )
            .await
            .unwrap();
            sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                .bind(&cap_id)
                .bind(&s.id)
                .execute(&db)
                .await
                .unwrap();
            s
        }
    };

    let ws_ready = mk_child("Ready WS").await;
    set_captain_workstream_status(&db, &acp, Some(&sink_dyn), &ws_ready.id, Some(WORKSTREAM_STATUS_READY))
        .await
        .unwrap();

    let ws_merged = mk_child("Merged WS").await;
    set_captain_workstream_status(&db, &acp, Some(&sink_dyn), &ws_merged.id, Some(WORKSTREAM_STATUS_MERGED))
        .await
        .unwrap();

    let ws_running = mk_child("Running WS").await;
    acp.active_turns
        .lock()
        .unwrap()
        .insert(ws_running.id.clone(), make_active_turn_entry());

    let ws_failed = mk_child("Failed WS").await;
    set_captain_workstream_status(&db, &acp, Some(&sink_dyn), &ws_failed.id, Some(WORKSTREAM_STATUS_FAILED))
        .await
        .unwrap();

    // Dismiss & restore single workstream
    let dismissed = dismiss_captain_workstream(&db, &acp, Some(&sink_dyn), &ws_ready.id)
        .await
        .unwrap();
    assert!(dismissed.workstream_dismissed_at.is_some());

    let restored = restore_captain_workstream(&db, &acp, Some(&sink_dyn), &ws_ready.id)
        .await
        .unwrap();
    assert!(restored.workstream_dismissed_at.is_none());

    // Bulk clear completed: should dismiss ONLY ws_ready and ws_merged
    let cleared_ids =
        clear_completed_captain_workstreams(&db, &acp, Some(&sink_dyn), &captain.id)
            .await
            .unwrap();
    assert_eq!(cleared_ids.len(), 2);
    assert!(cleared_ids.contains(&ws_ready.id));
    assert!(cleared_ids.contains(&ws_merged.id));

    let list = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = list
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();
    assert!(by_id[&ws_ready.id].dismissed_at.is_some());
    assert!(by_id[&ws_merged.id].dismissed_at.is_some());
    assert!(by_id[&ws_running.id].dismissed_at.is_none());
    assert!(by_id[&ws_failed.id].dismissed_at.is_none());

    // Auto-restore on new ACP turn (send_prompt clears workstream_dismissed_at even before agent connection check)
    let _ = service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        ws_ready.id.clone(),
        "Please make one more tweak".to_string(),
        None,
    )
    .await;
    let reloaded_ready = service::get_session(&db, ws_ready.id.clone())
        .await
        .unwrap();
    assert!(
        reloaded_ready.workstream_dismissed_at.is_none(),
        "Starting a new ACP turn should auto-restore a dismissed workstream"
    );

    // Auto-restore on new Teamwork run
    let tw_input: StartTeamworkRunInput = serde_json::from_value(json!({
        "sessionId": ws_merged.id,
        "goalPrompt": "Follow-up teamwork pass"
    }))
    .unwrap();
    let _ = start_teamwork_run(
        Some(Arc::clone(&sink_dyn)),
        db.clone(),
        Arc::clone(&acp),
        tw_input,
    )
    .await;
    let reloaded_merged = service::get_session(&db, ws_merged.id.clone())
        .await
        .unwrap();
    assert!(
        reloaded_merged.workstream_dismissed_at.is_none(),
        "Starting a new Teamwork run should auto-restore a dismissed workstream"
    );
}

#[tokio::test]
async fn captain_post_message_routing_heuristics_and_auto_dismiss_on_reply() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let project = service::create_project(
        &db,
        "Gamma".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/gamma".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Workspace-wide Captain (project_id = None) to test fallback project_id resolution from relatedSessionIds
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let child = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Auth Refactor".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // 1. Routine kind="update" does NOT create a Notification
    let update_args = json!({
        "content": "Kicked off Auth Refactor workstream.",
        "kind": "update",
        "relatedSessionIds": [child.id]
    });
    let update_res = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        update_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    assert!(update_res.get("notificationId").is_none());
    let notifs_after_update = list_notifications(&db, ListNotificationsFilter::default())
        .await
        .unwrap();
    assert!(notifs_after_update.is_empty());

    // 2. Explicit milestone with needsAttention: true + suggestedActions + workstreamStatus: "ready"
    let milestone_action_args = json!({
        "content": "Auth refactor is complete and all 42 tests pass.",
        "kind": "milestone",
        "title": "Auth Refactor Ready",
        "relatedSessionIds": [child.id],
        "needsAttention": true,
        "workstreamStatus": "ready",
        "suggestedActions": [
            { "label": "Merge to main", "prompt": "Merge the Auth Refactor branch into main." },
            { "label": "Open PR", "prompt": "Open a pull request for Auth Refactor." }
        ]
    });
    let res1 = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        milestone_action_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let notif1_id = res1
        .get("notificationId")
        .and_then(Value::as_str)
        .expect("milestone should return notificationId")
        .to_string();

    // Verify workstream_status persisted on child session
    let reloaded_child = service::get_session(&db, child.id.clone()).await.unwrap();
    assert_eq!(reloaded_child.workstream_status.as_deref(), Some("ready"));

    // Verify Notification fields & Inbox routing
    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    let item = inbox
        .action_needed
        .iter()
        .find(|i| i.kind == ActionNeededKind::AgentNotification && i.id == format!("notif:{}", notif1_id))
        .expect("action_needed captain milestone should appear in Inbox");
    assert_eq!(item.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(item.session_id.as_deref(), Some(captain.id.as_str()));
    assert_eq!(
        item.payload.get("kind").and_then(Value::as_str),
        Some(NOTIFICATION_KIND_CAPTAIN_MILESTONE)
    );
    let action_payload: Value = serde_json::from_str(
        item.payload
            .get("actionPayloadJson")
            .and_then(Value::as_str)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        action_payload
            .get("captainSessionId")
            .and_then(Value::as_str),
        Some(captain.id.as_str())
    );
    assert_eq!(
        action_payload
            .get("suggestedActions")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(2)
    );

    // 3. Heuristic fallback: needsAttention omitted, asks a question / offers PR handoff -> action_needed
    assert!(milestone_looks_like_needs_attention(
        None,
        "Work is done and ready to merge into main.",
        false
    ));
    assert!(!milestone_looks_like_needs_attention(
        Some("Nightly Sync"),
        "All cache tables refreshed cleanly.",
        false
    ));
    let heuristic_args = json!({
        "content": "Tests are green. Would you like me to open a PR?",
        "kind": "milestone",
        "relatedSessionIds": [child.id]
    });
    let res2 = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        heuristic_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let notif2_id = res2["notificationId"].as_str().unwrap().to_string();
    let notif2 = helix_core::notifications::get_notification(&db, &notif2_id)
        .await
        .unwrap();
    assert_eq!(notif2.urgency, NOTIFICATION_URGENCY_ACTION_NEEDED);

    // 4. FYI milestone: needsAttention: false -> urgency: "info"
    let fyi_args = json!({
        "content": "Background index rebuild finished cleanly.",
        "kind": "milestone",
        "title": "Index Rebuilt",
        "needsAttention": false,
        "relatedSessionIds": [child.id]
    });
    let res3 = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        fyi_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let notif3_id = res3["notificationId"].as_str().unwrap().to_string();
    let notif3 = helix_core::notifications::get_notification(&db, &notif3_id)
        .await
        .unwrap();
    assert_eq!(notif3.urgency, NOTIFICATION_URGENCY_INFO);

    // 5. Auto-resolve: user reply in Captain session dismisses open action_needed milestones, NOT info milestones
    events.lock().unwrap().clear();
    let dismissed = dismiss_open_captain_milestone_notifications(
        &db,
        Some(&acp),
        Some(&sink_dyn),
        &captain.id,
    )
    .await
    .unwrap();
    assert_eq!(dismissed.len(), 2);

    let n1_after = helix_core::notifications::get_notification(&db, &notif1_id)
        .await
        .unwrap();
    let n2_after = helix_core::notifications::get_notification(&db, &notif2_id)
        .await
        .unwrap();
    let n3_after = helix_core::notifications::get_notification(&db, &notif3_id)
        .await
        .unwrap();
    assert!(n1_after.dismissed_at.is_some());
    assert!(n2_after.dismissed_at.is_some());
    assert!(
        n3_after.dismissed_at.is_none(),
        "FYI info milestone should remain undismissed on reply"
    );

    {
        let emitted = events.lock().unwrap();
        assert!(emitted.iter().any(|(name, _)| name == "notification:updated"));
        assert!(emitted.iter().any(|(name, _)| name == "inbox:updated"));
    }

    // Verify send_prompt on Captain does NOT bulk-dismiss open action_needed milestones
    // (each milestone card is acknowledged independently so unrelated messages or acting on
    // Card A does not falsely acknowledge Card B).
    let res4 = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        milestone_action_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let notif4_id = res4["notificationId"].as_str().unwrap().to_string();
    let res5 = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        milestone_action_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let notif5_id = res5["notificationId"].as_str().unwrap().to_string();

    let _ = service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "Looks good, please merge PR #1!".to_string(),
        None,
    )
    .await;
    let n4_after_prompt = helix_core::notifications::get_notification(&db, &notif4_id)
        .await
        .unwrap();
    let n5_after_prompt = helix_core::notifications::get_notification(&db, &notif5_id)
        .await
        .unwrap();
    assert!(
        n4_after_prompt.dismissed_at.is_none(),
        "send_prompt user message in Captain session must NOT bulk-dismiss open milestone notifications"
    );
    assert!(
        n5_after_prompt.dismissed_at.is_none(),
        "send_prompt user message in Captain session must NOT bulk-dismiss other open milestone notifications"
    );

    // Dismissing a single milestone notification (e.g. clicking a suggested action or Acknowledge on Card A)
    // must ONLY dismiss that notification and leave Card B's notification open.
    helix_core::notifications::dismiss_notification(
        &db,
        Some(&acp),
        Some(&sink_dyn),
        &notif4_id,
    )
    .await
    .unwrap();
    let n4_after_dismiss = helix_core::notifications::get_notification(&db, &notif4_id)
        .await
        .unwrap();
    let n5_after_dismiss = helix_core::notifications::get_notification(&db, &notif5_id)
        .await
        .unwrap();
    assert!(n4_after_dismiss.dismissed_at.is_some());
    assert!(
        n5_after_dismiss.dismissed_at.is_none(),
        "dismissing Card A notification must leave Card B notification active"
    );
}

#[tokio::test]
async fn mission_control_project_activity_rollup_includes_ready_workstreams() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let project = service::create_project(
        &db,
        "Delta".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/delta".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain Delta".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let ws_ready = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Ready Deliverable".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE sessions SET parent_session_id = ?, worktree_branch = 'feat/ready', worktree_path = '/tmp/wt/ready', workstream_status = 'ready' WHERE id = ?",
    )
    .bind(&captain.id)
    .bind(&ws_ready.id)
    .execute(&db)
    .await
    .unwrap();

    let ws_dismissed = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Dismissed Deliverable".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE sessions SET parent_session_id = ?, workstream_status = 'ready' WHERE id = ?",
    )
    .bind(&captain.id)
    .bind(&ws_dismissed.id)
    .execute(&db)
    .await
    .unwrap();
    dismiss_captain_workstream(&db, &acp, None, &ws_dismissed.id)
        .await
        .unwrap();

    let ws_idle = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Idle WS".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&ws_idle.id)
        .execute(&db)
        .await
        .unwrap();

    let summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(summary.ready_workstreams_count, 1);
    assert_eq!(summary.ready_workstreams.len(), 1);
    assert_eq!(summary.ready_workstreams[0].session_id, ws_ready.id);
    assert_eq!(summary.ready_workstreams[0].parent_session_id, captain.id);
    assert_eq!(summary.ready_workstreams[0].title, "Ready Deliverable");
    assert_eq!(
        summary.ready_workstreams[0].worktree_branch.as_deref(),
        Some("feat/ready")
    );
    assert_eq!(
        summary.ready_workstreams[0].worktree_path.as_deref(),
        Some("/tmp/wt/ready")
    );

    // Dismissing the ready workstream removes it from Mission Control rollup
    dismiss_captain_workstream(&db, &acp, None, &ws_ready.id)
        .await
        .unwrap();
    let summary_after = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(summary_after.ready_workstreams_count, 0);
    assert!(summary_after.ready_workstreams.is_empty());
}

async fn post_mcp(port: u16, token: &str, session_id: Option<&str>, body: Value) -> Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let target = match session_id {
        Some(sid) => format!("/mcp?session_id={}", sid),
        None => "/mcp".to_string(),
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        port,
        token,
        body_str.len(),
        body_str
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8(resp).unwrap();
    let (_, json_body) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(json_body).expect("valid json-rpc response")
}

fn parse_mcp_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("tool text must be json")
}

#[tokio::test]
async fn captain_manage_workstream_single_and_batch_dismiss_restore_status_and_preservation() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let app_control = Arc::new(AppControlManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        app_control,
        Arc::downgrade(&acp),
        Some(Arc::clone(&sink_dyn)),
    )
    .await
    .expect("start mcp server");

    let project = service::create_project(
        &db,
        "Epsilon".to_string(),
        String::new(),
        String::new(),
        "/tmp/epsilon".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain Epsilon".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let mk_child_with_history = |title: &str, msg_text: &str| {
        let db = db.clone();
        let pid = project.id.clone();
        let cap_id = captain.id.clone();
        let title = title.to_string();
        let msg_text = msg_text.to_string();
        async move {
            let s = service::create_session_with_worker_and_kind(
                &db,
                Some(pid),
                title,
                None,
                None,
                None,
            )
            .await
            .unwrap();
            sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                .bind(&cap_id)
                .bind(&s.id)
                .execute(&db)
                .await
                .unwrap();
            service::create_message(
                &db,
                s.id.clone(),
                "user".to_string(),
                format!("Start {}", msg_text),
                None,
            )
            .await
            .unwrap();
            service::create_message(
                &db,
                s.id.clone(),
                "assistant".to_string(),
                format!("Completed {}", msg_text),
                None,
            )
            .await
            .unwrap();
            s
        }
    };

    let ws1 = mk_child_with_history("PR #101 Auth", "auth refactor").await;
    let ws2 = mk_child_with_history("PR #102 Billing", "billing webhooks").await;
    let ws3 = mk_child_with_history("PR #103 Metrics", "metrics pipeline").await;

    // 1. tools/list exposes captain_manage_workstream to Captain, hides it from non-Captain
    let cap_tools = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let cap_tool_names: Vec<&str> = cap_tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(cap_tool_names.contains(&"captain_manage_workstream"));

    let child_tools = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&ws1.id),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let child_tool_names: Vec<&str> = child_tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(!child_tool_names.contains(&"captain_manage_workstream"));

    // 2. Single set_workstream_status: ready -> merged
    events.lock().unwrap().clear();
    let set_ready = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "set_workstream_status",
                    "sessionId": ws1.id,
                    "status": "ready"
                }
            }
        }),
    )
    .await;
    assert!(set_ready["result"].get("isError").is_none());
    let ready_body = parse_mcp_tool_text(&set_ready);
    assert_eq!(ready_body["ok"], true);
    assert_eq!(ready_body["data"]["action"], "set_workstream_status");
    assert_eq!(ready_body["data"]["status"], "ready");
    assert_eq!(ready_body["data"]["updatedCount"], 1);
    assert_eq!(ready_body["data"]["workstreams"][0]["sessionId"], ws1.id);
    assert_eq!(
        ready_body["data"]["workstreams"][0]["workstreamStatus"],
        "ready"
    );

    let set_merged = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "set_workstream_status",
                    "sessionId": ws1.id,
                    "status": "merged"
                }
            }
        }),
    )
    .await;
    assert!(set_merged["result"].get("isError").is_none());
    let merged_body = parse_mcp_tool_text(&set_merged);
    assert_eq!(merged_body["data"]["status"], "merged");
    assert_eq!(
        merged_body["data"]["workstreams"][0]["workstreamStatus"],
        "merged"
    );

    // 3. Batch set_workstream_status: failed on ws2 + ws3
    let set_failed = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "set_workstream_status",
                    "sessionIds": [ws2.id, ws3.id],
                    "status": "failed"
                }
            }
        }),
    )
    .await;
    assert!(set_failed["result"].get("isError").is_none());
    let failed_body = parse_mcp_tool_text(&set_failed);
    assert_eq!(failed_body["data"]["updatedCount"], 2);
    assert_eq!(failed_body["data"]["status"], "failed");

    let list_after_status = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id: HashMap<String, _> = list_after_status
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();
    assert_eq!(by_id[&ws1.id].state, CaptainWorkstreamState::Merged);
    assert_eq!(by_id[&ws2.id].state, CaptainWorkstreamState::Failed);
    assert_eq!(by_id[&ws3.id].state, CaptainWorkstreamState::Failed);

    // Verify events emitted
    {
        let emitted = events.lock().unwrap();
        assert!(emitted
            .iter()
            .any(|(name, p)| name == APP_CONTROL_CHANGED_EVENT && p["scope"] == "sessions"));
        assert!(emitted
            .iter()
            .any(|(name, _)| name == EVENT_PROJECT_ACTIVITY_UPDATED));
    }

    // 4. Single dismiss_workstream on ws1 (non-destructive)
    let dismiss_one = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": ws1.id
                }
            }
        }),
    )
    .await;
    assert!(dismiss_one["result"].get("isError").is_none());
    let dismiss_one_body = parse_mcp_tool_text(&dismiss_one);
    assert_eq!(dismiss_one_body["data"]["action"], "dismiss_workstream");
    assert_eq!(dismiss_one_body["data"]["dismissedCount"], 1);
    assert!(dismiss_one_body["data"]["workstreams"][0]["dismissedAt"].is_string());

    // 5. Batch dismiss_workstream on ws2 + ws3 with duplicate ID dedup
    let dismiss_batch = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionIds": [ws2.id, ws3.id, ws2.id]
                }
            }
        }),
    )
    .await;
    assert!(dismiss_batch["result"].get("isError").is_none());
    let dismiss_batch_body = parse_mcp_tool_text(&dismiss_batch);
    assert_eq!(dismiss_batch_body["data"]["dismissedCount"], 2);
    assert_eq!(
        dismiss_batch_body["data"]["sessionIds"],
        json!([ws2.id, ws3.id])
    );

    // Non-destructive verification: all 3 sessions and their full message history are preserved
    for (ws, expected_status, expected_snippet) in [
        (&ws1, "merged", "auth refactor"),
        (&ws2, "failed", "billing webhooks"),
        (&ws3, "failed", "metrics pipeline"),
    ] {
        let reloaded = service::get_session(&db, ws.id.clone())
            .await
            .expect("dismissed workstream session must never be deleted");
        assert!(reloaded.workstream_dismissed_at.is_some());
        assert_eq!(reloaded.workstream_status.as_deref(), Some(expected_status));
        let msgs = service::list_messages_for_session(&db, ws.id.clone())
            .await
            .unwrap();
        assert_eq!(msgs.len(), 2, "chat history must be fully preserved");
        assert!(msgs[0].content.contains(expected_snippet));
        assert!(msgs[1].content.contains(expected_snippet));
    }

    // 6. Single restore_workstream on ws1 and batch restore_workstream on ws2 + ws3
    let restore_one = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "restore_workstream",
                    "sessionId": ws1.id
                }
            }
        }),
    )
    .await;
    assert!(restore_one["result"].get("isError").is_none());
    let restore_one_body = parse_mcp_tool_text(&restore_one);
    assert_eq!(restore_one_body["data"]["action"], "restore_workstream");
    assert_eq!(restore_one_body["data"]["restoredCount"], 1);
    assert!(restore_one_body["data"]["workstreams"][0]["dismissedAt"].is_null());

    let restore_batch = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "restore_workstream",
                    "sessionIds": [ws2.id, ws3.id]
                }
            }
        }),
    )
    .await;
    assert!(restore_batch["result"].get("isError").is_none());
    let restore_batch_body = parse_mcp_tool_text(&restore_batch);
    assert_eq!(restore_batch_body["data"]["restoredCount"], 2);

    let list_after_restore = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    let by_id_restored: HashMap<String, _> = list_after_restore
        .into_iter()
        .map(|w| (w.session_id.clone(), w))
        .collect();
    assert!(by_id_restored[&ws1.id].dismissed_at.is_none());
    assert!(by_id_restored[&ws2.id].dismissed_at.is_none());
    assert!(by_id_restored[&ws3.id].dismissed_at.is_none());
    assert_eq!(
        by_id_restored[&ws1.id].state,
        CaptainWorkstreamState::Merged
    );
}

#[tokio::test]
async fn captain_manage_workstream_scoping_authorization_and_fail_fast_batch() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let app_control = Arc::new(AppControlManager::default());

    let srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        app_control,
        Arc::downgrade(&acp),
        None,
    )
    .await
    .expect("start mcp server");

    let project = service::create_project(
        &db,
        "Zeta".to_string(),
        String::new(),
        String::new(),
        "/tmp/zeta".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let captain_a = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain A".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let captain_b = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain B".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let child_a = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Child of A".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_a.id)
        .bind(&child_a.id)
        .execute(&db)
        .await
        .unwrap();

    let child_b = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Child of B".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_b.id)
        .bind(&child_b.id)
        .execute(&db)
        .await
        .unwrap();

    let standalone = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Standalone".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Non-Captain caller (standard session) rejected with PERMISSION_DENIED
    let non_captain_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&standalone.id),
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": child_a.id
                }
            }
        }),
    )
    .await;
    assert_eq!(non_captain_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&non_captain_resp)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 2. Missing caller session_id rejected with PERMISSION_DENIED
    let no_caller_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        None,
        json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": child_a.id
                }
            }
        }),
    )
    .await;
    assert_eq!(no_caller_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&no_caller_resp)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 3. Captain targeting itself rejected with PERMISSION_DENIED
    let self_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": captain_a.id
                }
            }
        }),
    )
    .await;
    assert_eq!(self_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&self_resp)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 4. Captain targeting unrelated standalone session rejected with PERMISSION_DENIED
    let standalone_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "set_workstream_status",
                    "sessionId": standalone.id,
                    "status": "merged"
                }
            }
        }),
    )
    .await;
    assert_eq!(standalone_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&standalone_resp)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 5. Captain A targeting Captain B's child rejected with PERMISSION_DENIED
    let cross_captain_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": child_b.id
                }
            }
        }),
    )
    .await;
    assert_eq!(cross_captain_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&cross_captain_resp)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 6. Nonexistent session rejected with NOT_FOUND
    let missing_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 15,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionId": "does-not-exist"
                }
            }
        }),
    )
    .await;
    assert_eq!(missing_resp["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&missing_resp)["error"]["code"],
        "NOT_FOUND"
    );

    // 7. Fail-fast batch: [child_a, child_b] fails before mutating child_a
    let mixed_batch = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain_a.id),
        json!({
            "jsonrpc": "2.0",
            "id": 16,
            "method": "tools/call",
            "params": {
                "name": "captain_manage_workstream",
                "arguments": {
                    "action": "dismiss_workstream",
                    "sessionIds": [child_a.id, child_b.id]
                }
            }
        }),
    )
    .await;
    assert_eq!(mixed_batch["result"]["isError"], true);
    assert_eq!(
        parse_mcp_tool_text(&mixed_batch)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // Verify child_a and child_b were NOT mutated
    let child_a_reloaded = service::get_session(&db, child_a.id.clone()).await.unwrap();
    let child_b_reloaded = service::get_session(&db, child_b.id.clone()).await.unwrap();
    assert!(
        child_a_reloaded.workstream_dismissed_at.is_none(),
        "fail-fast batch must not dismiss valid items when another item is unauthorized"
    );
    assert!(child_b_reloaded.workstream_dismissed_at.is_none());

    // 8. System prompt documents captain_manage_workstream non-destructive lifecycle
    let prompt = build_captain_system_prompt(&captain_a, Some(&project));
    assert!(prompt.contains("captain_manage_workstream"));
    assert!(prompt.contains("dismiss_workstream"));
    assert!(prompt.contains("set_workstream_status"));
    assert!(prompt.contains("restore_workstream"));
}

#[tokio::test]
async fn captain_milestone_and_alert_persist_notification_id_and_clear_inbox_on_dismiss() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let project = service::create_project(
        &db,
        "Helix Ack".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/helix-ack".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain Ack".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Milestone message persists notificationId in DB metadata_json AND emitted captain-message
    let milestone_args = json!({
        "content": "All release checks passed and PR #117 is ready.",
        "kind": "milestone",
        "title": "Release Ready",
        "needsAttention": true
    });
    let m_res = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        milestone_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let m_msg_id = m_res["messageId"].as_str().unwrap().to_string();
    let m_notif_id = m_res["notificationId"]
        .as_str()
        .expect("milestone should return notificationId")
        .to_string();

    let messages = service::list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    let saved_milestone = messages.iter().find(|m| m.id == m_msg_id).unwrap();
    let saved_meta: Value =
        serde_json::from_str(saved_milestone.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(
        saved_meta.get("notificationId").and_then(Value::as_str),
        Some(m_notif_id.as_str()),
        "persisted milestone metadata_json must include notificationId"
    );

    {
        let emitted = events.lock().unwrap();
        let cap_event = emitted
            .iter()
            .rev()
            .find(|(name, payload)| {
                name == "captain-message"
                    && payload["message"]["id"].as_str() == Some(m_msg_id.as_str())
            })
            .expect("captain-message event should be emitted for milestone");
        let emitted_meta: Value = serde_json::from_str(
            cap_event.1["message"]["metadata_json"]
                .as_str()
                .expect("emitted captain-message should have metadata_json"),
        )
        .unwrap();
        assert_eq!(
            emitted_meta.get("notificationId").and_then(Value::as_str),
            Some(m_notif_id.as_str()),
            "emitted captain-message metadata_json must include notificationId"
        );
    }

    // 2. Alert message also creates a linked Inbox notification and persists notificationId
    let alert_args = json!({
        "content": "Staging deployment failed health check.",
        "kind": "alert",
        "title": "Deploy Alert"
    });
    let a_res = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        alert_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let a_msg_id = a_res["messageId"].as_str().unwrap().to_string();
    let a_notif_id = a_res["notificationId"]
        .as_str()
        .expect("alert should return notificationId")
        .to_string();

    let messages_after = service::list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    let saved_alert = messages_after.iter().find(|m| m.id == a_msg_id).unwrap();
    let saved_alert_meta: Value =
        serde_json::from_str(saved_alert.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(
        saved_alert_meta.get("notificationId").and_then(Value::as_str),
        Some(a_notif_id.as_str()),
        "persisted alert metadata_json must include notificationId"
    );

    let alert_notif = helix_core::notifications::get_notification(&db, &a_notif_id)
        .await
        .unwrap();
    assert_eq!(alert_notif.urgency, NOTIFICATION_URGENCY_ACTION_NEEDED);

    // Verify both notifications appear in Inbox summary before dismissal
    let inbox_before = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(inbox_before.action_needed_count, 2);
    assert_eq!(inbox_before.total_badge_count, 2);

    // 3. Dismissing both linked notifications clears Inbox badges and emits inbox:updated
    events.lock().unwrap().clear();
    helix_core::notifications::dismiss_notification(&db, Some(&acp), Some(&sink_dyn), &m_notif_id)
        .await
        .unwrap();
    helix_core::notifications::dismiss_notification(&db, Some(&acp), Some(&sink_dyn), &a_notif_id)
        .await
        .unwrap();

    let inbox_after = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(inbox_after.action_needed_count, 0);
    assert_eq!(inbox_after.unread_notifications_count, 0);
    assert_eq!(inbox_after.total_badge_count, 0);

    {
        let emitted = events.lock().unwrap();
        let inbox_events = emitted
            .iter()
            .filter(|(name, payload)| {
                name == "inbox:updated"
                    && payload.get("reason").and_then(Value::as_str)
                        == Some("notification_dismissed")
            })
            .count();
        assert_eq!(inbox_events, 2);
    }
}

#[tokio::test]
async fn captain_post_message_persists_suggested_actions_in_chat_message_and_event() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let project = service::create_project(
        &db,
        "SuggestedActionsProj".to_string(),
        "".to_string(),
        "".to_string(),
        "/tmp/suggested-actions".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Milestone with suggestedActions + linked notification
    let milestone_args = json!({
        "content": "PR #163 is ready for review. Should I approve & merge?",
        "kind": "milestone",
        "title": "PR #163 Ready",
        "needsAttention": true,
        "suggestedActions": [
            { "label": "Approve & merge", "prompt": "Approve and merge PR #163 into main." },
            { "label": "Hold off", "prompt": "Hold off on merging PR #163 for now." }
        ]
    });
    let m_res = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        milestone_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let m_msg_id = m_res["messageId"].as_str().unwrap().to_string();
    let m_notif_id = m_res["notificationId"].as_str().unwrap().to_string();

    // 2. Routine update with suggestedActions (no notification)
    let update_args = json!({
        "content": "CI is green on staging. Want me to deploy?",
        "kind": "update",
        "title": "Staging Ready",
        "suggestedActions": [
            { "label": "Deploy now", "prompt": "Deploy the latest build to staging." },
            { "label": "Wait", "prompt": "Hold off on deploying to staging." }
        ]
    });
    let u_res = handle_captain_post_message(
        &db,
        &acp,
        Some(&sink_dyn),
        &captain.id,
        update_args.as_object().unwrap(),
    )
    .await
    .unwrap();
    let u_msg_id = u_res["messageId"].as_str().unwrap().to_string();

    // Verify SQLite reload preserves suggestedActions on both messages (and notificationId on milestone)
    let reloaded = service::list_messages_for_session(&db, captain.id.clone())
        .await
        .unwrap();
    let saved_milestone = reloaded.iter().find(|m| m.id == m_msg_id).unwrap();
    let saved_milestone_meta: Value =
        serde_json::from_str(saved_milestone.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(
        saved_milestone_meta
            .get("notificationId")
            .and_then(Value::as_str),
        Some(m_notif_id.as_str())
    );
    let m_actions = saved_milestone_meta
        .get("suggestedActions")
        .and_then(Value::as_array)
        .expect("milestone metadata_json must persist suggestedActions");
    assert_eq!(m_actions.len(), 2);
    assert_eq!(m_actions[0]["label"], "Approve & merge");
    assert_eq!(m_actions[0]["prompt"], "Approve and merge PR #163 into main.");
    assert_eq!(m_actions[1]["label"], "Hold off");

    let saved_update = reloaded.iter().find(|m| m.id == u_msg_id).unwrap();
    let saved_update_meta: Value =
        serde_json::from_str(saved_update.metadata_json.as_deref().unwrap()).unwrap();
    let u_actions = saved_update_meta
        .get("suggestedActions")
        .and_then(Value::as_array)
        .expect("update metadata_json must persist suggestedActions");
    assert_eq!(u_actions.len(), 2);
    assert_eq!(u_actions[0]["label"], "Deploy now");
    assert_eq!(u_actions[1]["label"], "Wait");

    // Verify live captain-message events also include suggestedActions
    let emitted = events.lock().unwrap();
    let cap_events: Vec<&Value> = emitted
        .iter()
        .filter(|(name, _)| name == "captain-message")
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(cap_events.len(), 2);
    for (event_payload, expected_first_label) in [
        (cap_events[0], "Approve & merge"),
        (cap_events[1], "Deploy now"),
    ] {
        let meta_str = event_payload["message"]["metadata_json"]
            .as_str()
            .expect("live captain-message event must carry metadata_json");
        let meta: Value = serde_json::from_str(meta_str).unwrap();
        let actions = meta
            .get("suggestedActions")
            .and_then(Value::as_array)
            .expect("live captain-message event must carry suggestedActions");
        assert_eq!(actions[0]["label"], expected_first_label);
    }
}

#[tokio::test]
async fn workstream_lifecycle_mutations_emit_session_updated_even_without_project_id() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // Workspace-level Captain and child workstream (project_id = None)
    let captain = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
        None,
    )
    .await
    .unwrap();
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        None,
        "Workspace Workstream".to_string(),
        None,
        None,
        None,
        Some(captain.id.clone()),
    )
    .await
    .unwrap();

    // 1) set_captain_workstream_status -> ready
    set_captain_workstream_status(
        &db,
        &acp,
        Some(&sink_dyn),
        &child.id,
        Some(WORKSTREAM_STATUS_READY),
    )
    .await
    .unwrap();

    // 2) dismiss_captain_workstream
    dismiss_captain_workstream(&db, &acp, Some(&sink_dyn), &child.id)
        .await
        .unwrap();

    // 3) restore_captain_workstream
    restore_captain_workstream(&db, &acp, Some(&sink_dyn), &child.id)
        .await
        .unwrap();

    // 4) clear_completed_captain_workstreams (child is still status=ready, not dismissed)
    let cleared = clear_completed_captain_workstreams(&db, &acp, Some(&sink_dyn), &captain.id)
        .await
        .unwrap();
    assert_eq!(cleared, vec![child.id.clone()]);

    let emitted = events.lock().unwrap();
    let session_updates: Vec<&Value> = emitted
        .iter()
        .filter(|(name, _)| name == "session-updated")
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(
        session_updates.len(),
        4,
        "expected 4 session-updated events (status, dismiss, restore, clear_completed), got {:?}",
        session_updates
    );
    assert_eq!(session_updates[0]["id"], child.id);
    assert_eq!(session_updates[0]["workstream_status"], WORKSTREAM_STATUS_READY);
    assert!(session_updates[1]["workstream_dismissed_at"].is_string());
    assert!(session_updates[2]["workstream_dismissed_at"].is_null());
    assert!(session_updates[3]["workstream_dismissed_at"].is_string());
}

#[tokio::test]
async fn captain_teamwork_session_creation_emits_captain_child_event_created() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let gib: u64 = 1024 * 1024 * 1024;
    acp.workstream_governor
        .set_metrics_override(Some(HostResourceMetrics::from_raw(
            20.0,
            8,
            32 * gib,
            10 * gib,
            22 * gib,
        )));
    acp.workstream_governor
        .set_poll_interval(Duration::from_secs(60));

    // Occupy the single local workstream slot so handle_start_teamwork takes the
    // queue path after creating and parenting the child session.
    service::update_ui_settings(
        &db,
        UiSettings {
            max_concurrent_local_workstreams: 1,
            resource_guard_max_ram_percent: 85,
            resource_guard_max_cpu_percent: 90,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    let busy = service::create_session(&db, None, "Busy Local".to_string(), None)
        .await
        .unwrap();
    acp.active_turns
        .lock()
        .unwrap()
        .insert(busy.id.clone(), make_active_turn_entry());

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let (sink, events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink_dyn),
        calling_session_id: Some(captain.id.as_str()),
    };
    let mut args = Map::new();
    args.insert("goal".to_string(), json!("Build feature X"));
    args.insert("title".to_string(), json!("Captain Teamwork Run"));

    let res = handle_start_teamwork(&ctx, &args)
        .await
        .expect("handle_start_teamwork");
    assert_eq!(res["ok"], json!(true));
    assert_eq!(res["queued"], json!(true));
    let child_id = res["sessionId"].as_str().unwrap().to_string();

    let child = service::get_session(&db, child_id.clone()).await.unwrap();
    assert_eq!(
        child.parent_session_id.as_deref(),
        Some(captain.id.as_str())
    );

    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();
    assert!(workstreams.iter().any(|w| w.session_id == child_id));

    let evs = events.lock().unwrap();
    let created: Vec<_> = evs
        .iter()
        .filter(|(name, payload)| {
            name == "captain-child-event"
                && payload["captainSessionId"] == json!(captain.id)
                && payload["childSessionId"] == json!(child_id)
                && payload["eventKind"] == json!("created")
        })
        .collect();
    assert_eq!(
        created.len(),
        1,
        "expected one captain-child-event created for Captain Teamwork session, events: {:?}",
        &*evs
    );
    assert_eq!(created[0].1["childTitle"], json!("Captain Teamwork Run"));
}

#[tokio::test]
async fn workstream_summary_populates_started_at_and_completed_at_accurately() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Timing Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // 1. Running child with an explicit active turn started_at_ms
    let running_child = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Running workstream".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&running_child.id)
        .execute(&db)
        .await
        .unwrap();
    let turn_started_ms = 1_760_000_000_000_i64;
    {
        let mut turns = acp.active_turns.lock().unwrap();
        let mut entry = make_active_turn_entry();
        entry.started_at_ms = turn_started_ms;
        turns.insert(running_child.id.clone(), entry);
    }

    // 2. Completed (ready + dismissed) child
    let done_child = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Completed workstream".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&done_child.id)
        .execute(&db)
        .await
        .unwrap();
    set_captain_workstream_status(&db, &acp, None, &done_child.id, Some(WORKSTREAM_STATUS_READY))
        .await
        .unwrap();
    dismiss_captain_workstream(&db, &acp, None, &done_child.id)
        .await
        .unwrap();

    let workstreams = list_captain_workstreams(&db, &acp, &captain.id)
        .await
        .unwrap();

    let running_ws = workstreams
        .iter()
        .find(|w| w.session_id == running_child.id)
        .expect("running workstream present");
    assert_eq!(running_ws.state, CaptainWorkstreamState::Running);
    let expected_turn_started = chrono::DateTime::<Utc>::from_timestamp_millis(turn_started_ms)
        .unwrap()
        .to_rfc3339();
    assert_eq!(
        running_ws.started_at.as_deref(),
        Some(expected_turn_started.as_str())
    );
    assert_eq!(running_ws.completed_at, None);

    let done_ws = workstreams
        .iter()
        .find(|w| w.session_id == done_child.id)
        .expect("completed workstream present");
    assert_eq!(
        done_ws.started_at.as_deref(),
        Some(done_ws.created_at.as_str())
    );
    assert_eq!(
        done_ws.completed_at.as_deref(),
        Some(done_ws.updated_at.as_str())
    );

    // Backwards-compatible deserialization when startedAt / completedAt are absent
    let mut val = serde_json::to_value(done_ws).unwrap();
    let obj = val.as_object_mut().unwrap();
    obj.remove("startedAt");
    obj.remove("completedAt");
    let decoded: helix_core::captain::CaptainWorkstreamSummary =
        serde_json::from_value(val).expect("deserializes without optional timing fields");
    assert_eq!(decoded.started_at, None);
    assert_eq!(decoded.completed_at, None);
}
