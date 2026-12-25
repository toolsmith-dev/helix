use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use chrono::Utc;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use helix_core::activity::{get_inbox_summary, get_project_activity_summary, ActionNeededKind};
use helix_core::app_control::mcp::captain_tool_definitions;
use helix_core::captain::{
    clear_completed_captain_workstreams, dismiss_captain_workstream, handle_captain_post_message,
    list_captain_workstreams, milestone_looks_like_needs_attention, restore_captain_workstream,
    set_captain_workstream_status, CaptainWorkstreamState,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    SESSION_KIND_CAPTAIN, WORKSTREAM_STATUS_FAILED, WORKSTREAM_STATUS_MERGED,
    WORKSTREAM_STATUS_READY,
};
use helix_core::notifications::{
    dismiss_open_captain_milestone_notifications, list_notifications, ListNotificationsFilter,
    NOTIFICATION_KIND_CAPTAIN_MILESTONE, NOTIFICATION_URGENCY_ACTION_NEEDED,
    NOTIFICATION_URGENCY_INFO,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};
use helix_core::teamwork::engine::start_teamwork_run;
use helix_core::teamwork::StartTeamworkRunInput;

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

    // Verify send_prompt on Captain also triggers auto-dismiss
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
    let _ = service::send_prompt(
        Some(Arc::clone(&sink_dyn)),
        &db,
        &acp,
        captain.id.clone(),
        "Looks good, please merge!".to_string(),
        None,
    )
    .await;
    let n4_after = helix_core::notifications::get_notification(&db, &notif4_id)
        .await
        .unwrap();
    assert!(
        n4_after.dismissed_at.is_some(),
        "send_prompt user reply in Captain session must auto-dismiss open action_needed milestones"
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
