use std::sync::{Arc, Mutex};

use chrono::{Duration as ChronoDuration, Utc};
use helix_core::activity::{
    get_inbox_summary, get_project_activity_rollup, reply_to_notification,
    resolve_permission_action, ActionNeededKind, ProjectHealthState,
    EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{Project, PROJECT_LIFECYCLE_ARCHIVED};
use helix_core::notifications::{
    auto_wake_snoozed_session_on_permission_with_activity, create_notification,
    dismiss_all_notifications, list_notifications, mark_all_notifications_read,
    process_due_snoozes_tick, snooze_session, unsnooze_session, CreateNotificationInput,
    ListNotificationsFilter, EVENT_INBOX_UPDATED, EVENT_SESSION_SNOOZE_UPDATED,
    NOTIFICATION_URGENCY_ACTION_NEEDED, NOTIFICATION_URGENCY_INFO,
};
use helix_core::service::{
    self, finalize_turn_tool_calls, AcpSessionManager, PendingPermission, PersistedToolCall,
};
use helix_core::task_queue::{
    approve_queued_task, cancel_queued_task, create_queued_task, CreateQueuedTaskInput,
    TASK_STATUS_NEEDS_REVIEW,
};
use helix_core::teamwork::{self, TeamworkRun, TeamworkTask};
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::oneshot;

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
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

async fn make_project(db: &helix_core::db::Db, name: &str) -> Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap()
}

fn make_ask_question_json(question: &str, status: &str) -> String {
    json!({
        "toolCallId": format!("call_{}", uuid::Uuid::new_v4()),
        "name": "ask_question",
        "title": "Run ask_question",
        "status": status,
        "command": json!({
            "questions": [{
                "question": question,
                "options": ["Yes", "No"]
            }]
        }).to_string()
    })
    .to_string()
}

#[tokio::test]
async fn archived_projects_are_excluded_from_inbox_notifications_and_attention_counts() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let active_proj = make_project(&db, "Active Project").await;
    let archived_proj = make_project(&db, "Archived Project").await;
    query("UPDATE projects SET lifecycle_status = ? WHERE id = ?")
        .bind(PROJECT_LIFECYCLE_ARCHIVED)
        .bind(&archived_proj.id)
        .execute(&db)
        .await
        .unwrap();

    let arch_sess = service::create_session(
        &db,
        Some(archived_proj.id.clone()),
        "Archived Session".to_string(),
        None,
    )
    .await
    .unwrap();
    let active_sess = service::create_session(
        &db,
        Some(active_proj.id.clone()),
        "Active Session".to_string(),
        None,
    )
    .await
    .unwrap();

    // Seed all 5 action-needed sources + unread info notification + snooze on the archived project
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "arch-perm-1".to_string(),
        PendingPermission {
            session_id: arch_sess.id.clone(),
            project_id: Some(archived_proj.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({ "requestId": "arch-perm-1", "sessionId": arch_sess.id }),
            created_at: Utc::now(),
            tx,
        },
    );

    service::create_message(
        &db,
        arch_sess.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Archived question?", "pending"),
        None,
    )
    .await
    .unwrap();

    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('arch-run-1', ?, 'Archived goal', 'paused', '{}', ?, ?)",
    )
    .bind(&arch_sess.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries,
             position, created_at, updated_at)
         VALUES ('arch-task-1', 'arch-run-1', 'T1', 'Blocked archived task', '', '', 'dev', '[]', 'blocked', 0, 0, 0, 2, 0, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    let arch_qt_input: CreateQueuedTaskInput = serde_json::from_value(json!({
        "projectId": archived_proj.id,
        "title": "Archived review task",
        "prompt": "Do work",
        "priority": 1,
        "useWorktree": false
    }))
    .unwrap();
    let arch_qt = create_queued_task(&db, None, arch_qt_input).await.unwrap();
    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&arch_qt.id)
        .execute(&db)
        .await
        .unwrap();

    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(archived_proj.id.clone()),
            session_id: Some(arch_sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Archived action ping".to_string(),
            body: Some("Should be hidden".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(archived_proj.id.clone()),
            session_id: Some(arch_sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
            title: "Archived info ping".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Add 1 active unread notification for contrast
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(active_proj.id.clone()),
            session_id: Some(active_sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
            title: "Active info ping".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Also snooze archived session
    snooze_session(&db, &acp, None, &arch_sess.id, Utc::now() + ChronoDuration::hours(2))
        .await
        .unwrap();

    // Global inbox summary must completely exclude archived project items, counts, and snoozes
    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 0);
    assert_eq!(summary.unread_notifications_count, 1);
    assert_eq!(summary.total_badge_count, 1);
    assert_eq!(summary.snoozed_sessions_count, 0);

    // Global list_notifications excludes archived project notifications
    let global_notifs = list_notifications(&db, ListNotificationsFilter::default())
        .await
        .unwrap();
    assert_eq!(global_notifs.len(), 1);
    assert_eq!(global_notifs[0].title, "Active info ping");

    // Global mark_all_notifications_read & dismiss_all_notifications only affect active project
    let marked = mark_all_notifications_read(&db, None, None).await.unwrap();
    assert_eq!(marked, 1);
    let dismissed = dismiss_all_notifications(&db, Some(&acp), None, None)
        .await
        .unwrap();
    assert_eq!(dismissed, 1);

    // Archived project rollup must report Archived health state and 0 needs_attention_count
    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    let arch_summary = rollup
        .iter()
        .find(|r| r.project_id == archived_proj.id)
        .unwrap();
    assert_eq!(arch_summary.health_state, ProjectHealthState::Archived);
    assert_eq!(arch_summary.needs_attention_count, 0);
    assert_eq!(arch_summary.pending_permissions_count, 0);
    assert_eq!(arch_summary.pending_questions_count, 0);
    assert_eq!(arch_summary.blocked_teamwork_count, 0);
    assert_eq!(arch_summary.needs_review_tasks_count, 0);
    assert_eq!(arch_summary.action_notifications_count, 0);
}

#[test]
fn finalize_turn_tool_calls_handles_cancelled_failed_and_run_ask_question_title() {
    let make_call = |name: Option<&str>, title: &str| PersistedToolCall {
        tool_call_id: "tc-1".to_string(),
        name: name.map(str::to_string),
        title: title.to_string(),
        status: "pending".to_string(),
        kind: None,
        command: None,
        output: None,
        pruned: None,
    };

    // Normal "completed" turn preserves both `name = "ask_question"` and `name = None, title = "Run ask_question"`
    let mut completed_calls = vec![
        make_call(Some("ask_question"), "ask_question"),
        make_call(None, "Run ask_question"),
        make_call(Some("run_command"), "Run ask_question"),
    ];
    let changed = finalize_turn_tool_calls(&mut completed_calls, "completed");
    assert_eq!(changed.len(), 1);
    assert_eq!(completed_calls[0].status, "pending");
    assert_eq!(completed_calls[1].status, "pending");
    assert_eq!(completed_calls[2].status, "completed");

    // "cancelled" turn finalizes ask_question calls too
    let mut cancelled_calls = vec![
        make_call(Some("ask_question"), "ask_question"),
        make_call(None, "Run ask_question"),
    ];
    let changed = finalize_turn_tool_calls(&mut cancelled_calls, "cancelled");
    assert_eq!(changed.len(), 2);
    assert_eq!(cancelled_calls[0].status, "cancelled");
    assert_eq!(cancelled_calls[1].status, "cancelled");

    // "failed" turn finalizes ask_question calls too
    let mut failed_calls = vec![
        make_call(Some("ask_question"), "ask_question"),
        make_call(None, "Run ask_question"),
    ];
    let changed = finalize_turn_tool_calls(&mut failed_calls, "failed");
    assert_eq!(changed.len(), 2);
    assert_eq!(failed_calls[0].status, "failed");
    assert_eq!(failed_calls[1].status, "failed");
}

#[tokio::test]
async fn ask_question_excludes_killed_stopped_recorded_answers_empty_questions_and_mixed_timestamps() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = make_project(&db, "Question Edge Cases").await;

    // 1. status = "killed" and status = "stopped" must not be tracked
    let s1 = service::create_session(&db, Some(proj.id.clone()), "Killed/Stopped".to_string(), None)
        .await
        .unwrap();
    service::create_message(
        &db,
        s1.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Killed Q?", "killed"),
        None,
    )
    .await
    .unwrap();
    service::create_message(
        &db,
        s1.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Stopped Q?", "stopped"),
        None,
    )
    .await
    .unwrap();
    let (tracked,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&s1.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(tracked, 0);

    // 2. Recorded answer in `output` ("A1: ...") or JSON `{"answers": ...}` must not surface
    let s2 = service::create_session(&db, Some(proj.id.clone()), "Recorded A1".to_string(), None)
        .await
        .unwrap();
    let answered_a1 = json!({
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({ "questions": [{ "question": "Pick one", "options": ["A", "B"] }] }).to_string(),
        "output": "A1: B"
    })
    .to_string();
    service::create_message(&db, s2.id.clone(), "tool".to_string(), answered_a1, None)
        .await
        .unwrap();

    let s3 = service::create_session(&db, Some(proj.id.clone()), "Recorded JSON".to_string(), None)
        .await
        .unwrap();
    let answered_json = json!({
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({ "questions": [{ "question": "Confirm?", "options": ["Yes", "No"] }] }).to_string(),
        "output": json!({ "answers": ["Yes"] }).to_string()
    })
    .to_string();
    service::create_message(&db, s3.id.clone(), "tool".to_string(), answered_json, None)
        .await
        .unwrap();

    // 3. Empty/unparseable `questions` payload must not surface phantom "Agent asked a question"
    let s4 = service::create_session(&db, Some(proj.id.clone()), "Empty Questions".to_string(), None)
        .await
        .unwrap();
    let empty_q = json!({
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({ "questions": [] }).to_string()
    })
    .to_string();
    service::create_message(&db, s4.id.clone(), "tool".to_string(), empty_q, None)
        .await
        .unwrap();

    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    // 4. Mixed timestamp formats: RFC3339 ask_question at 10:00:00Z followed by legacy CURRENT_TIMESTAMP
    //    user message at "2026-12-23 10:05:00" (ASCII ' ' < 'T', so raw text comparison would FAIL!)
    let s5 = service::create_session(&db, Some(proj.id.clone()), "Mixed Timestamps".to_string(), None)
        .await
        .unwrap();
    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES ('mixed-q-1', ?, 'tool', ?, '2026-12-23T10:00:00Z')",
    )
    .bind(&s5.id)
    .bind(make_ask_question_json("Mixed timestamp Q?", "pending"))
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 1);

    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES ('mixed-u-1', ?, 'user', 'My answer', '2026-12-23 10:05:00')",
    )
    .bind(&s5.id)
    .execute(&db)
    .await
    .unwrap();
    let (tracked_s5,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&s5.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(tracked_s5, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);
}

#[tokio::test]
async fn snooze_validation_notification_consistency_reply_unsnooze_and_updated_at_preservation() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink_rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_rec.clone();

    let proj = make_project(&db, "Snooze Consistency").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Main".to_string(), None)
        .await
        .unwrap();
    let original_updated_at = sess.updated_at;

    // 1. Past snooze timestamp is rejected
    let past_err = snooze_session(
        &db,
        &acp,
        Some(&sink),
        &sess.id,
        Utc::now() - ChronoDuration::minutes(5),
    )
    .await
    .unwrap_err();
    assert!(past_err.to_lowercase().contains("future"));

    // Seed PendingQuestion + AgentNotification + Info notification
    service::create_message(
        &db,
        sess.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Snoozable Q?", "pending"),
        None,
    )
    .await
    .unwrap();
    let action_notif = create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Need decision".to_string(),
            body: Some("Choose option".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
            title: "Info update".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Refresh updated_at after create_message
    let before_snooze = service::get_session(&db, sess.id.clone()).await.unwrap();
    assert!(before_snooze.updated_at >= original_updated_at);

    // 2. Snooze session -> updated_at NOT bumped, list_notifications matches get_inbox_summary (0 unread)
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let snoozed = snooze_session(
        &db,
        &acp,
        Some(&sink),
        &sess.id,
        Utc::now() + ChronoDuration::hours(1),
    )
    .await
    .unwrap();
    assert_eq!(snoozed.updated_at, before_snooze.updated_at);

    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 0);
    assert_eq!(summary.unread_notifications_count, 0);

    let default_list = list_notifications(
        &db,
        ListNotificationsFilter {
            unread_only: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(default_list.len(), 0);

    let with_snoozed = list_notifications(
        &db,
        ListNotificationsFilter {
            unread_only: Some(true),
            include_snoozed: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(with_snoozed.len(), 2);

    // 3. mark_all_notifications_read & dismiss_all_notifications must NOT touch snoozed session's notifications
    assert_eq!(mark_all_notifications_read(&db, None, None).await.unwrap(), 0);
    assert_eq!(
        dismiss_all_notifications(&db, Some(&acp), None, None)
            .await
            .unwrap(),
        0
    );

    // 4. reply_to_notification clears snooze on the session
    reply_to_notification(&db, &acp, Some(sink.clone()), &action_notif.id, "Go with A")
        .await
        .unwrap();
    let after_reply = service::get_session(&db, sess.id.clone()).await.unwrap();
    assert!(after_reply.snoozed_until.is_none());

    // 5. unsnooze_session and process_due_snoozes_tick preserve updated_at
    let snoozed2 = snooze_session(
        &db,
        &acp,
        None,
        &sess.id,
        Utc::now() + ChronoDuration::hours(1),
    )
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let unsnoozed = unsnooze_session(&db, &acp, None, &sess.id).await.unwrap();
    assert_eq!(unsnoozed.updated_at, snoozed2.updated_at);

    // Set past snooze directly in DB to test process_due_snoozes_tick & auto_wake
    let past_ts = Utc::now() - ChronoDuration::seconds(30);
    query("UPDATE sessions SET snoozed_until = ? WHERE id = ?")
        .bind(past_ts)
        .bind(&sess.id)
        .execute(&db)
        .await
        .unwrap();

    // auto_wake ignores already-expired snoozed_until <= now
    let woke_expired = auto_wake_snoozed_session_on_permission_with_activity(
        &db,
        Some(&acp),
        Some(&sink),
        &sess.id,
        None,
    )
    .await
    .unwrap();
    assert!(!woke_expired);

    // process_due_snoozes_tick wakes it without bumping updated_at
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let woken = process_due_snoozes_tick(&db, &acp, Some(&sink))
        .await
        .unwrap();
    assert_eq!(woken.len(), 1);
    assert_eq!(woken[0].updated_at, unsnoozed.updated_at);

    // 6. Worker -> parent auto_wake emits session:snooze_updated, inbox:updated, AND project:activity_updated
    let worker_sess = service::create_session(&db, Some(proj.id.clone()), "Worker".to_string(), None)
        .await
        .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&sess.id)
        .bind(&worker_sess.id)
        .execute(&db)
        .await
        .unwrap();
    snooze_session(&db, &acp, None, &sess.id, Utc::now() + ChronoDuration::hours(1))
        .await
        .unwrap();
    sink_rec.clear();
    let woke = auto_wake_snoozed_session_on_permission_with_activity(
        &db,
        Some(&acp),
        Some(&sink),
        &worker_sess.id,
        None,
    )
    .await
    .unwrap();
    assert!(woke);
    let events = sink_rec.events();
    assert!(events.iter().any(|(e, _)| e == EVENT_SESSION_SNOOZE_UPDATED));
    assert!(events.iter().any(|(e, _)| e == EVENT_INBOX_UPDATED));
    assert!(events.iter().any(|(e, _)| e == EVENT_PROJECT_ACTIVITY_UPDATED));
}

#[tokio::test]
async fn delete_session_delete_project_and_fork_session_prevent_orphans_and_duplicates() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let proj = make_project(&db, "Lifecycle Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Source".to_string(), None)
        .await
        .unwrap();

    // Seed ask_question, pending permission, and action_needed notification (on snoozed session)
    service::create_message(
        &db,
        sess.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Forkable question?", "pending"),
        None,
    )
    .await
    .unwrap();

    // 1. fork_session must NOT duplicate pending_session_questions
    let forked = service::fork_session(&db, &acp, sess.id.clone(), None, None)
        .await
        .unwrap();
    let (q_count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(q_count, 1);
    let (fork_q_count,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(&forked.session.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(fork_q_count, 0);

    // 2. delete_session clears pending permissions & dismisses notifications (even if snoozed)
    let (tx1, rx1) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "del-sess-perm".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({ "requestId": "del-sess-perm" }),
            created_at: Utc::now(),
            tx: tx1,
        },
    );
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Session action".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    snooze_session(&db, &acp, None, &sess.id, Utc::now() + ChronoDuration::hours(1))
        .await
        .unwrap();

    service::delete_session(&db, &acp, sess.id.clone())
        .await
        .unwrap();
    assert_eq!(rx1.await.unwrap(), None);
    assert!(acp.pending_permissions.lock().await.is_empty());
    let summary_after_sess_del = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_after_sess_del.action_needed_count, 0);
    assert_eq!(summary_after_sess_del.unread_notifications_count, 0);

    // 3. delete_project clears pending permissions & dismisses notifications for the project
    let (tx2, rx2) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "del-proj-perm".to_string(),
        PendingPermission {
            session_id: forked.session.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "write_file".to_string(),
            event_payload: json!({ "requestId": "del-proj-perm" }),
            created_at: Utc::now(),
            tx: tx2,
        },
    );
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: None,
            kind: None,
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Project action".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    service::delete_project(&db, &acp, proj.id.clone())
        .await
        .unwrap();
    assert_eq!(rx2.await.unwrap(), None);
    assert!(acp.pending_permissions.lock().await.is_empty());
    let summary_after_proj_del = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_after_proj_del.action_needed_count, 0);
    assert_eq!(summary_after_proj_del.unread_notifications_count, 0);
}

#[tokio::test]
async fn teamwork_blocked_filters_running_needs_rework_surfaces_failed_runs_and_emits_events() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink_rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_rec.clone();

    let proj = make_project(&db, "Teamwork Project").await;
    let sess1 = service::create_session(&db, Some(proj.id.clone()), "TW Running".to_string(), None)
        .await
        .unwrap();
    let sess2 = service::create_session(&db, Some(proj.id.clone()), "TW Failed".to_string(), None)
        .await
        .unwrap();
    let now = Utc::now();

    // 1. Active `running` run with transient `needs_rework` task must NOT appear in Needs You
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-active', ?, 'Active rework run', 'running', '{}', ?, ?)",
    )
    .bind(&sess1.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries,
             position, created_at, updated_at)
         VALUES ('task-rework', 'run-active', 'T1', 'Transient rework', '', '', 'dev', '[]', 'needs_rework', 0, 0, 0, 2, 0, ?, ?)",
    )
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 0);

    // 2. Adding a worktree_merge_error DOES surface it
    query("UPDATE teamwork_tasks SET worktree_merge_error = 'CONFLICT in src/lib.rs' WHERE id = 'task-rework'")
        .execute(&db)
        .await
        .unwrap();
    let summary_merge = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_merge.action_needed_count, 1);
    assert_eq!(summary_merge.action_needed[0].kind, ActionNeededKind::TeamworkBlocked);
    assert_eq!(
        summary_merge.action_needed[0].subtitle.as_deref(),
        Some("CONFLICT in src/lib.rs")
    );

    // Clear merge error
    query("UPDATE teamwork_tasks SET worktree_merge_error = NULL WHERE id = 'task-rework'")
        .execute(&db)
        .await
        .unwrap();

    // 3. Failed run with 0 failed tasks (e.g., planner failure / deadlock) DOES surface
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, error, config_json, created_at, updated_at)
         VALUES ('run-deadlock', ?, 'Plan complex migration', 'failed', 'No runnable tasks remaining (dependency deadlock).', '{}', ?, ?)",
    )
    .bind(&sess2.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    let summary_failed_run = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary_failed_run.action_needed_count, 1);
    let item = &summary_failed_run.action_needed[0];
    assert_eq!(item.id, "teamwork:run:run-deadlock");
    assert_eq!(item.kind, ActionNeededKind::TeamworkBlocked);
    assert_eq!(item.payload["canRetry"], false);
    assert_eq!(item.payload["canResume"], true);

    // 4. teamwork::emit_run_updated & emit_task_updated emit inbox:updated on escalation/resolution
    sink_rec.clear();
    let sample_run = TeamworkRun {
        id: "run-deadlock".to_string(),
        session_id: sess2.id.clone(),
        preset_id: None,
        goal_prompt: "Plan complex migration".to_string(),
        status: "failed".to_string(),
        config_json: "{}".to_string(),
        error: Some("Deadlock".to_string()),
        worker_node_id: None,
        remote_run_id: None,
        remote_session_id: None,
        integration_worktree_path: None,
        integration_branch: None,
        workflow_id: None,
        workflow_slug: None,
        workflow_version: None,
        workflow_inputs_json: None,
        execution_mode: "auto_dag".to_string(),
        started_at: None,
        completed_at: None,
        created_at: now,
        updated_at: now,
    };
    teamwork::emit_run_updated(Some(&sink), &sample_run);
    assert!(sink_rec
        .events()
        .iter()
        .any(|(e, p)| e == EVENT_INBOX_UPDATED && p["reason"] == "teamwork_run_updated"));

    sink_rec.clear();
    let sample_task = TeamworkTask {
        id: "task-rework".to_string(),
        run_id: "run-active".to_string(),
        task_key: "T1".to_string(),
        title: "Blocked".to_string(),
        description: String::new(),
        acceptance_criteria: String::new(),
        assigned_role: "dev".to_string(),
        agent_connection_id: None,
        config_options_json: "{}".to_string(),
        depends_on_json: "[]".to_string(),
        status: "blocked".to_string(),
        use_worktree: false,
        worker_session_id: Some(sess1.id.clone()),
        worktree_branch: None,
        worktree_merged: false,
        worktree_merge_error: None,
        retry_count: 0,
        max_retries: 2,
        result_summary: None,
        rework_feedback: None,
        position: 0,
        target_node_id: None,
        remote_task_id: None,
        resolved_os: None,
        node_kind: "agent".to_string(),
        node_config_json: None,
        outputs_json: None,
        output_schema_json: None,
        loop_group_id: None,
        loop_iteration: 0,
        loop_max_iterations: None,
        gate_payload_json: None,
        started_at: None,
        completed_at: None,
        created_at: now,
        updated_at: now,
        resolved_title: None,
        resolved_description: None,
        resolved_acceptance_criteria: None,
    };
    teamwork::emit_task_updated(Some(&sink), &sample_task);
    assert!(sink_rec
        .events()
        .iter()
        .any(|(e, p)| e == EVENT_INBOX_UPDATED && p["reason"] == "teamwork_task_updated"));

    // 5. TaskQueue approve/cancel emit inbox:updated
    let qt_input: CreateQueuedTaskInput = serde_json::from_value(json!({
        "projectId": proj.id,
        "title": "Task queue event test",
        "prompt": "Run",
        "priority": 1,
        "useWorktree": false
    }))
    .unwrap();
    let qt = create_queued_task(&db, None, qt_input).await.unwrap();
    sink_rec.clear();
    approve_queued_task(&db, Some(&sink), &qt.id, false)
        .await
        .unwrap();
    assert!(sink_rec
        .events()
        .iter()
        .any(|(e, p)| e == EVENT_INBOX_UPDATED && p["reason"] == "task_queue_updated"));

    let qt2_input: CreateQueuedTaskInput = serde_json::from_value(json!({
        "projectId": proj.id,
        "title": "Task queue cancel test",
        "prompt": "Run",
        "priority": 1,
        "useWorktree": false
    }))
    .unwrap();
    let qt2 = create_queued_task(&db, None, qt2_input).await.unwrap();
    sink_rec.clear();
    cancel_queued_task(&db, Some(&sink), &qt2.id).await.unwrap();
    assert!(sink_rec
        .events()
        .iter()
        .any(|(e, p)| e == EVENT_INBOX_UPDATED && p["reason"] == "task_queue_updated"));
}

#[tokio::test]
async fn pending_permission_ordering_project_fallback_and_cancel_prompt_cleanup() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink_rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = sink_rec.clone();

    let proj = make_project(&db, "Perm Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Perm Session".to_string(), None)
        .await
        .unwrap();

    let older = Utc::now() - ChronoDuration::seconds(30);
    let newer = Utc::now() - ChronoDuration::seconds(5);
    let (tx_old, _rx_old) = oneshot::channel();
    let (tx_new, rx_new) = oneshot::channel();

    // Insert with project_id = None to test session.project_id fallback
    acp.pending_permissions.lock().await.insert(
        "perm-old".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: None,
            tool_name: "read_file".to_string(),
            event_payload: json!({ "requestId": "perm-old", "title": "Older perm" }),
            created_at: older,
            tx: tx_old,
        },
    );
    acp.pending_permissions.lock().await.insert(
        "perm-new".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: None,
            tool_name: "write_file".to_string(),
            event_payload: json!({
                "requestId": "perm-new",
                "title": "Newer perm",
                "options": [{ "optionId": "allow_once", "kind": "allow_once" }]
            }),
            created_at: newer,
            tx: tx_new,
        },
    );

    // Deterministic ordering: newest first
    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 2);
    assert_eq!(summary.action_needed[0].id, "perm:perm-new");
    assert_eq!(summary.action_needed[1].id, "perm:perm-old");

    // resolve_permission_action resolves project_id via session fallback and emits both events
    sink_rec.clear();
    resolve_permission_action(&db, &acp, Some(&sink), "perm-new", "allow_once")
        .await
        .unwrap();
    assert_eq!(rx_new.await.unwrap().as_deref(), Some("allow_once"));
    let events = sink_rec.events();
    assert!(events.iter().any(|(e, p)| {
        e == EVENT_INBOX_UPDATED
            && p["projectId"] == proj.id
            && p["sessionId"] == sess.id
    }));
    assert!(events.iter().any(|(e, _)| e == EVENT_PROJECT_ACTIVITY_UPDATED));

    // cancel_prompt_for_session clears remaining pending permission and emits inbox:updated
    sink_rec.clear();
    service::cancel_prompt_for_session(Some(sink.clone()), Some(&db), &acp, sess.id.clone())
        .await
        .unwrap();
    assert!(acp.pending_permissions.lock().await.is_empty());
    let cancel_events = sink_rec.events();
    assert!(cancel_events.iter().any(|(e, p)| {
        e == EVENT_INBOX_UPDATED
            && p["reason"] == "permission_cancelled"
            && p["projectId"] == proj.id
            && p["sessionId"] == sess.id
    }));
}

#[tokio::test]
async fn pending_session_questions_migration_backfill_rebuilds_cleanly() {
    let db = init_memory_db().await.unwrap();
    let proj = make_project(&db, "Migration Backfill").await;
    let s_valid = service::create_session(&db, Some(proj.id.clone()), "Valid".to_string(), None)
        .await
        .unwrap();
    let s_noise = service::create_session(&db, Some(proj.id.clone()), "Noise".to_string(), None)
        .await
        .unwrap();

    // Insert mixed rows (valid pending, run_command noise, killed, completed, superseded)
    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES ('m-valid', ?, 'tool', ?, '2026-12-23T12:00:00Z')",
    )
    .bind(&s_valid.id)
    .bind(make_ask_question_json("Real pending Q?", "pending"))
    .execute(&db)
    .await
    .unwrap();

    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES ('m-noise', ?, 'tool', ?, '2026-12-23T12:00:00Z')",
    )
    .bind(&s_noise.id)
    .bind(
        json!({
            "name": "run_command",
            "title": "grep ask_question src/",
            "status": "pending"
        })
        .to_string(),
    )
    .execute(&db)
    .await
    .unwrap();

    query(
        "INSERT INTO messages (id, session_id, role, content, created_at)
         VALUES ('m-killed', ?, 'tool', ?, '2026-12-23T12:01:00Z')",
    )
    .bind(&s_noise.id)
    .bind(make_ask_question_json("Killed Q?", "killed"))
    .execute(&db)
    .await
    .unwrap();

    // Corrupt pending_session_questions manually to simulate a pre-migration DB
    query(
        "INSERT OR REPLACE INTO pending_session_questions (message_id, session_id, content, created_at, message_rowid)
         VALUES ('m-noise', ?, 'stale', '2026-12-23T12:00:00Z', 999)",
    )
    .bind(&s_noise.id)
    .execute(&db)
    .await
    .unwrap();

    // Re-execute the 20261224000000 migration SQL to verify backfill rebuilds cleanly
    let migration_sql = include_str!("../../migrations/20261224000000_harden_pending_session_questions.sql");
    sqlx::raw_sql(migration_sql).execute(&db).await.unwrap();

    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT message_id, session_id FROM pending_session_questions ORDER BY message_id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(rows, vec![("m-valid".to_string(), s_valid.id)]);
}

#[tokio::test]
async fn creating_user_message_marks_prior_pending_ask_question_tool_calls_completed() {
    let db = init_memory_db().await.unwrap();
    let proj = make_project(&db, "Ask Question Completion").await;
    let session = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Multi-question session".to_string(),
        None,
    )
    .await
    .unwrap();

    // Persist an in_progress ask_question tool call and an unrelated completed tool call
    let q1 = service::create_message(
        &db,
        session.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Question 1?", "in_progress"),
        None,
    )
    .await
    .unwrap();
    let other_tool = service::create_message(
        &db,
        session.id.clone(),
        "tool".to_string(),
        json!({
            "toolCallId": "tc-other",
            "name": "read_file",
            "title": "Read file",
            "status": "in_progress"
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    // User answers Question 1
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "(Recommended) Option A".to_string(),
        None,
    )
    .await
    .unwrap();

    // Verify q1 was marked completed while unrelated tool call was left untouched
    let q1_content: String =
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
            .bind(&q1.id)
            .fetch_one(&db)
            .await
            .unwrap();
    let q1_json: serde_json::Value = serde_json::from_str(&q1_content).unwrap();
    assert_eq!(q1_json["status"], "completed");

    let other_content: String =
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
            .bind(&other_tool.id)
            .fetch_one(&db)
            .await
            .unwrap();
    let other_json: serde_json::Value = serde_json::from_str(&other_content).unwrap();
    assert_eq!(other_json["status"], "in_progress");

    // Second question in turn 2 stays pending until answered
    let q2 = service::create_message(
        &db,
        session.id.clone(),
        "tool".to_string(),
        make_ask_question_json("Question 2?", "pending"),
        None,
    )
    .await
    .unwrap();
    let q2_before: String =
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
            .bind(&q2.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&q2_before).unwrap()["status"],
        "pending"
    );

    // User answers Question 2 -> q2 is also marked completed
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Option B".to_string(),
        None,
    )
    .await
    .unwrap();
    let q2_after: String =
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
            .bind(&q2.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&q2_after).unwrap()["status"],
        "completed"
    );
}
