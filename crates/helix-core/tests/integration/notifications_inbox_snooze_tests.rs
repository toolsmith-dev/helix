use std::sync::Arc;

use chrono::{Duration as ChronoDuration, Utc};
use helix_core::activity::{
    answer_session_question, get_inbox_summary, get_project_activity_summary,
    list_action_needed_items, reply_to_notification, resolve_permission_action, ActionNeededKind,
    ProjectHealthState, EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::db::init_memory_db;
use helix_core::events::{EventHub, EventSink};
use helix_core::notifications::mcp::NotificationsMcpServer;
use helix_core::notifications::{
    auto_wake_snoozed_session_on_permission, create_notification, dismiss_all_notifications,
    dismiss_notification, list_notifications, mark_all_notifications_read, mark_notification_read,
    process_due_snoozes_tick, snooze_session, unsnooze_session, CreateNotificationInput,
    ListNotificationsFilter, EVENT_INBOX_UPDATED, EVENT_NOTIFICATION_CREATED,
    EVENT_NOTIFICATION_UPDATED, EVENT_SESSION_SNOOZE_UPDATED, NOTIFICATION_URGENCY_ACTION_NEEDED,
    NOTIFICATION_URGENCY_INFO,
};
use helix_core::service::{self, AcpSessionManager, PendingPermission};
use helix_core::task_queue::{create_queued_task, CreateQueuedTaskInput, TASK_STATUS_NEEDS_REVIEW};
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::oneshot;
use uuid::Uuid;

fn parse_hub_event(raw: &str) -> (String, Value) {
    let val: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let event = val
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = val.get("payload").cloned().unwrap_or(Value::Null);
    (event, payload)
}

async fn make_project(db: &helix_core::db::Db, name: &str) -> helix_core::models::Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn notifications_crud_filtering_read_dismiss_and_events() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Notif Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Alpha Chat".to_string(), None)
        .await
        .unwrap();

    // Auto-resolves project_id from session_id when project_id is omitted
    let n1 = create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: None,
            session_id: Some(sess.id.clone()),
            kind: None,
            urgency: Some("info".to_string()),
            title: "Build finished".to_string(),
            body: Some("All 42 tests passed".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(n1.project_id.as_deref(), Some(proj.id.as_str()));
    assert_eq!(n1.urgency, NOTIFICATION_URGENCY_INFO);
    assert!(n1.read_at.is_none());
    assert!(n1.dismissed_at.is_none());

    let n2 = create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("notify_user".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Approve migration?".to_string(),
            body: Some("Need sign-off before running ALTER TABLE".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(n2.urgency, NOTIFICATION_URGENCY_ACTION_NEEDED);

    // Verify events emitted
    let mut events = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        events.push(parse_hub_event(&raw).0);
    }
    assert!(events.iter().any(|e| e == EVENT_NOTIFICATION_CREATED));
    assert!(events.iter().any(|e| e == EVENT_INBOX_UPDATED));

    // Filter by urgency
    let action_only = list_notifications(
        &db,
        ListNotificationsFilter {
            urgency: Some("action_needed".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(action_only.len(), 1);
    assert_eq!(action_only[0].id, n2.id);

    // Mark n1 read
    let n1_read = mark_notification_read(&db, Some(&sink), &n1.id).await.unwrap();
    assert!(n1_read.read_at.is_some());

    let unread = list_notifications(
        &db,
        ListNotificationsFilter {
            unread_only: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(unread.len(), 1);
    assert_eq!(unread[0].id, n2.id);

    // Mark all read
    let updated_read = mark_all_notifications_read(&db, Some(&sink), Some(&proj.id))
        .await
        .unwrap();
    assert_eq!(updated_read, 1);

    // Dismiss n2
    let n2_dismissed = dismiss_notification(&db, Some(&acp), Some(&sink), &n2.id)
        .await
        .unwrap();
    assert!(n2_dismissed.dismissed_at.is_some());

    let active = list_notifications(&db, ListNotificationsFilter::default())
        .await
        .unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, n1.id);

    // Dismiss all remaining
    let dismissed_rest = dismiss_all_notifications(&db, Some(&acp), Some(&sink), None)
        .await
        .unwrap();
    assert_eq!(dismissed_rest, 1);

    let all_incl_dismissed = list_notifications(
        &db,
        ListNotificationsFilter {
            include_dismissed: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(all_incl_dismissed.len(), 2);

    let mut post_events = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        post_events.push(parse_hub_event(&raw).0);
    }
    assert!(post_events.iter().any(|e| e == EVENT_NOTIFICATION_UPDATED));
}

#[tokio::test]
async fn notify_user_mcp_tool_persists_and_emits_events() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "MCP Notif Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Worker Chat".to_string(), None)
        .await
        .unwrap();

    let srv = NotificationsMcpServer::start(db.clone(), Arc::downgrade(&acp), Some(sink))
        .await
        .unwrap();
    let url = srv.url_for_context(Some(&proj.id), Some(&sess.id));
    let client = reqwest::Client::new();

    // Unauthorized request is rejected
    let unauth = client
        .post(&url)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    // tools/list returns notify_user
    let list_resp: Value = client
        .post(&url)
        .bearer_auth(srv.bearer_token())
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "notify_user"));

    // Call notify_user with urgency = action_needed
    let call_resp: Value = client
        .post(&url)
        .bearer_auth(srv.bearer_token())
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "notify_user",
                "arguments": {
                    "title": "Need API key decision",
                    "message": "Should I use staging or prod endpoint?",
                    "urgency": "action_needed"
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(call_resp["result"]["isError"], false);
    let content_text = call_resp["result"]["content"][0]["text"].as_str().unwrap();
    let parsed_result: Value = serde_json::from_str(content_text).unwrap();
    assert_eq!(parsed_result["delivered"], true);
    assert_eq!(parsed_result["urgency"], "action_needed");
    assert_eq!(parsed_result["projectId"], proj.id);
    assert_eq!(parsed_result["sessionId"], sess.id);

    // Persisted in notifications table & surfaced in Inbox Action Needed
    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(inbox.action_needed_count, 1);
    assert_eq!(inbox.action_needed[0].kind, ActionNeededKind::AgentNotification);
    assert_eq!(inbox.action_needed[0].title, "Need API key decision");

    // Verify real-time events emitted
    let mut emitted = Vec::new();
    while let Ok(raw) = rx.try_recv() {
        emitted.push(parse_hub_event(&raw).0);
    }
    assert!(emitted.iter().any(|e| e == EVENT_NOTIFICATION_CREATED));
    assert!(emitted.iter().any(|e| e == EVENT_INBOX_UPDATED));
    assert!(emitted.iter().any(|e| e == EVENT_PROJECT_ACTIVITY_UPDATED));
}

#[tokio::test]
async fn inbox_aggregation_collects_all_five_action_needed_sources_and_inline_resolution() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Attention Hub").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Main Session".to_string(), None)
        .await
        .unwrap();

    // 1. Pending tool permission
    let (perm_tx, perm_rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "perm-1".to_string(),
        PendingPermission {
            session_id: sess.id.clone(),
            project_id: Some(proj.id.clone()),
            tool_name: "run_shell".to_string(),
            event_payload: json!({
                "requestId": "perm-1",
                "sessionId": sess.id,
                "title": "Run cargo test",
                "toolName": "run_shell",
                "options": [
                    { "optionId": "allow_once_id", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_once_id", "name": "Deny", "kind": "reject_once" }
                ]
            }),
            created_at: chrono::Utc::now(),
            tx: perm_tx,
        },
    );

    // 2. Pending QuestionChoiceCard (ask_question tool message with no following user message)
    let ask_content = json!({
        "name": "ask_question",
        "title": "ask_question",
        "command": json!({
            "questions": [{
                "question": "Which database migration strategy?",
                "options": ["Additive", "Rebuild"]
            }]
        }).to_string()
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), ask_content, None)
        .await
        .unwrap();

    // 3. Blocked / failed Teamwork task
    let run_id = Uuid::new_v4().to_string();
    let tw_task_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES (?, ?, 'Ship Phase 2', 'paused', '{}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO teamwork_tasks
            (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
             depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries,
             position, result_summary, created_at, updated_at)
         VALUES (?, ?, 'T2', 'Backend worker failed', '', '', 'backend', '[]', 'failed', 0, 0, 1, 3, 0, 'Compilation error', ?, ?)",
    )
    .bind(&tw_task_id)
    .bind(&run_id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    // 4. TaskQueue needs_review item
    let qt_input: CreateQueuedTaskInput = serde_json::from_value(json!({
        "projectId": proj.id,
        "title": "Refactor auth middleware",
        "prompt": "Refactor auth"
    }))
    .unwrap();
    let qt = create_queued_task(&db, None, qt_input).await.unwrap();
    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&sess.id)
        .bind(&qt.id)
        .execute(&db)
        .await
        .unwrap();

    // 5. Unresolved notify_user(action_needed) + 1 unread info notification
    let action_notif = create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("notify_user".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Confirm deployment window".to_string(),
            body: Some("Ready to deploy at 17:00 UTC?".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    let _info_notif = create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("completion".to_string()),
            urgency: Some("info".to_string()),
            title: "Lint passed".to_string(),
            body: Some("0 warnings".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 5);
    assert_eq!(summary.unread_notifications_count, 2);
    // total_badge_count avoids double-counting action_notif: 5 action_needed + 1 unread info = 6
    assert_eq!(summary.total_badge_count, 6);

    let kinds: Vec<ActionNeededKind> = summary.action_needed.iter().map(|i| i.kind).collect();
    assert_eq!(
        kinds,
        vec![
            ActionNeededKind::PendingPermission,
            ActionNeededKind::PendingQuestion,
            ActionNeededKind::TeamworkBlocked,
            ActionNeededKind::AgentNotification,
            ActionNeededKind::TaskNeedsReview,
        ]
    );

    // Project activity summary reflects all 5 items
    let proj_summary = get_project_activity_summary(&db, &acp, &proj.id).await.unwrap();
    assert_eq!(proj_summary.pending_permissions_count, 1);
    assert_eq!(proj_summary.pending_questions_count, 1);
    assert_eq!(proj_summary.blocked_teamwork_count, 1);
    assert_eq!(proj_summary.needs_review_tasks_count, 1);
    assert_eq!(proj_summary.action_notifications_count, 1);
    assert_eq!(proj_summary.needs_attention_count, 5);
    assert_eq!(proj_summary.health_state, ProjectHealthState::NeedsYou);

    // Inline resolve permission (allow_session)
    resolve_permission_action(&db, &acp, Some(&sink), "perm-1", "allow_session")
        .await
        .unwrap();
    assert_eq!(perm_rx.await.unwrap().as_deref(), Some("allow_once_id"));
    assert!(acp
        .session_allowed_tools
        .lock()
        .await
        .get(&sess.id)
        .map(|s| s.contains("run_shell"))
        .unwrap_or(false));

    // Inline answer question
    let ans = answer_session_question(&db, &acp, Some(sink.clone()), &sess.id, "Additive")
        .await
        .unwrap();
    assert!(ans.answered);

    // Inline reply to action_needed notification (dismisses it + appends user message)
    let reply = reply_to_notification(&db, &acp, Some(sink.clone()), &action_notif.id, "Yes, go ahead")
        .await
        .unwrap();
    assert!(reply.notification.dismissed_at.is_some());
    let human_msgs = service::list_messages_for_session(&db, sess.id.clone())
        .await
        .unwrap();
    for expected in ["Additive", "Yes, go ahead"] {
        let msg = human_msgs
            .iter()
            .find(|m| m.role == "user" && m.content == expected)
            .unwrap_or_else(|| panic!("missing human inbox reply '{}'", expected));
        assert!(
            msg.metadata_json.is_none(),
            "human inbox reply '{}' must stay plain, got {:?}",
            expected,
            msg.metadata_json
        );
    }

    // Remaining action_needed items: only TeamworkBlocked + TaskNeedsReview
    let remaining = list_action_needed_items(&db, &acp, Some(&proj.id))
        .await
        .unwrap();
    assert_eq!(remaining.len(), 2);
    assert!(remaining.iter().any(|i| i.kind == ActionNeededKind::TeamworkBlocked));
    assert!(remaining.iter().any(|i| i.kind == ActionNeededKind::TaskNeedsReview));
}

#[tokio::test]
async fn snooze_excludes_from_inbox_and_wakes_on_timer_and_blocking_permission() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let mut rx = hub.subscribe();
    let sink: Arc<dyn EventSink> = hub.clone();

    let proj = make_project(&db, "Snooze Project").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Snoozable Chat".to_string(), None)
        .await
        .unwrap();

    // Add an action_needed notification + an info notification on the session
    create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("notify_user".to_string()),
            urgency: Some("action_needed".to_string()),
            title: "Ping while working".to_string(),
            body: Some("Check this later".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();
    create_notification(
        &db,
        Some(&sink),
        CreateNotificationInput {
            project_id: Some(proj.id.clone()),
            session_id: Some(sess.id.clone()),
            kind: Some("completion".to_string()),
            urgency: Some("info".to_string()),
            title: "Minor update".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Before snooze: 1 action_needed, 2 unread, project is NeedsYou
    let before = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(before.action_needed_count, 1);
    assert_eq!(before.unread_notifications_count, 2);
    assert_eq!(before.total_badge_count, 2);
    assert_eq!(before.snoozed_sessions_count, 0);

    // Snooze session for 1 hour
    let future = Utc::now() + ChronoDuration::hours(1);
    let snoozed = snooze_session(&db, &acp, Some(&sink), &sess.id, future)
        .await
        .unwrap();
    assert!(snoozed.snoozed_until.is_some());

    // While snoozed: excluded from action_needed, unread counts, and project needs_attention_count
    let while_snoozed = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(while_snoozed.action_needed_count, 0);
    assert_eq!(while_snoozed.unread_notifications_count, 0);
    assert_eq!(while_snoozed.total_badge_count, 0);
    assert_eq!(while_snoozed.snoozed_sessions_count, 1);
    assert_eq!(while_snoozed.snoozed_sessions[0].session_id, sess.id);

    let proj_while_snoozed = get_project_activity_summary(&db, &acp, &proj.id)
        .await
        .unwrap();
    assert_eq!(proj_while_snoozed.needs_attention_count, 0);
    assert_eq!(proj_while_snoozed.health_state, ProjectHealthState::Idle);

    // Simulate snooze timer expiring (set snoozed_until in the past)
    let past = Utc::now() - ChronoDuration::seconds(5);
    query("UPDATE sessions SET snoozed_until = ? WHERE id = ?")
        .bind(past)
        .bind(&sess.id)
        .execute(&db)
        .await
        .unwrap();

    // Drain prior events
    while rx.try_recv().is_ok() {}

    let woken = process_due_snoozes_tick(&db, &acp, Some(&sink)).await.unwrap();
    assert_eq!(woken.len(), 1);
    assert_eq!(woken[0].id, sess.id);
    assert!(woken[0].snoozed_until.is_none());

    // Verify wake event emitted with wakeReason == "timer_due"
    let mut saw_timer_wake = false;
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_SESSION_SNOOZE_UPDATED
            && payload.get("wakeReason").and_then(Value::as_str) == Some("timer_due")
        {
            saw_timer_wake = true;
        }
    }
    assert!(saw_timer_wake);

    // Items resurface after timer wake
    let after_timer = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(after_timer.action_needed_count, 1);
    assert_eq!(after_timer.unread_notifications_count, 2);
    assert_eq!(after_timer.snoozed_sessions_count, 0);

    // Re-snooze into the future, then simulate an arriving blocking tool permission auto-wake
    snooze_session(&db, &acp, Some(&sink), &sess.id, Utc::now() + ChronoDuration::hours(2))
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}

    let woke_by_perm =
        auto_wake_snoozed_session_on_permission(&db, Some(&sink), &sess.id, None)
            .await
            .unwrap();
    assert!(woke_by_perm);

    let mut saw_perm_wake = false;
    while let Ok(raw) = rx.try_recv() {
        let (event, payload) = parse_hub_event(&raw);
        if event == EVENT_SESSION_SNOOZE_UPDATED
            && payload.get("wakeReason").and_then(Value::as_str) == Some("blocking_permission")
        {
            saw_perm_wake = true;
        }
    }
    assert!(saw_perm_wake);

    let after_perm_wake = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(after_perm_wake.snoozed_sessions_count, 0);
    assert_eq!(after_perm_wake.action_needed_count, 1);

    // Explicit unsnooze works cleanly even when not snoozed
    let unsnoozed = unsnooze_session(&db, &acp, Some(&sink), &sess.id)
        .await
        .unwrap();
    assert!(unsnoozed.snoozed_until.is_none());
}

#[tokio::test]
async fn pending_session_questions_triggers_track_and_clear_without_scanning_messages() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let proj = make_project(&db, "Fast MC").await;
    let sess = service::create_session(&db, Some(proj.id.clone()), "Q&A Session".to_string(), None)
        .await
        .unwrap();

    // Non-ask_question tool call whose output happens to contain "ask_question" must be ignored
    let noise_payload = json!({
        "name": "read_file",
        "title": "Read activity.rs",
        "output": "fn parse_ask_question_payload() { /* ask_question */ }"
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), noise_payload, None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);

    // Real ask_question tool call is tracked immediately
    let ask_payload = json!({
        "name": "ask_question",
        "title": "ask_question",
        "command": json!({
            "questions": [{
                "question": "Which transport should we use?",
                "options": ["WebSocket", "HTTP"]
            }]
        }).to_string()
    })
    .to_string();
    let ask_msg = service::create_message(&db, sess.id.clone(), "tool".to_string(), ask_payload.clone(), None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 1);

    let summary = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(summary.action_needed_count, 1);
    assert_eq!(summary.action_needed[0].kind, ActionNeededKind::PendingQuestion);
    assert_eq!(summary.action_needed[0].title, "Which transport should we use?");

    // Deleting the ask_question message cleans up pending_session_questions
    query("DELETE FROM messages WHERE id = ?")
        .bind(&ask_msg.id)
        .execute(&db)
        .await
        .unwrap();
    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);

    // Re-insert ask_question, then answer with a user message -> automatically cleared
    service::create_message(&db, sess.id.clone(), "tool".to_string(), ask_payload.clone(), None)
        .await
        .unwrap();
    service::create_message(&db, sess.id.clone(), "user".to_string(), "Use WebSocket".to_string(), None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    // Out-of-order historical ask_question inserted with an earlier timestamp than the user reply is NOT tracked
    let older_time = Utc::now() - ChronoDuration::hours(2);
    query("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'tool', ?, ?)")
        .bind("historical-q")
        .bind(&sess.id)
        .bind(&ask_payload)
        .bind(older_time)
        .execute(&db)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
}

#[tokio::test]
async fn pending_session_questions_ignores_title_substrings_completed_updates_and_superseded_tools() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let proj = make_project(&db, "No False Positives").await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "[T2] Search for ask_question".to_string(),
        None,
    )
    .await
    .unwrap();

    // 1. A run_command whose title contains "ask_question" must NOT be tracked as a pending question.
    let grep_payload = json!({
        "toolCallId": "call_grep_1",
        "name": "run_command",
        "title": "Select-String -Path crates/helix-core/src/*.rs -Pattern \"ask_question|request_permission\"",
        "status": "completed",
        "kind": "execute",
        "command": "Select-String -Path crates/helix-core/src/*.rs -Pattern \"ask_question|request_permission\"",
        "output": "Command exited with code 0."
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), grep_payload, None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    // 2. Turn 1 pending ask_question IS tracked, user replies, Turn 2 completion update (status=completed) must NOT re-add it.
    let pending_q = json!({
        "toolCallId": "call_q_1",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "kind": "other",
        "command": json!({
            "questions": [{
                "question": "How should the switch UX work?",
                "options": ["Modal", "Inline"]
            }]
        }).to_string()
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), pending_q, None)
        .await
        .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 1);

    service::create_message(&db, sess.id.clone(), "user".to_string(), "Modal".to_string(), None)
        .await
        .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    let completed_q = json!({
        "toolCallId": "call_q_1",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "completed",
        "kind": "other",
        "command": json!({
            "questions": [{
                "question": "How should the switch UX work?",
                "options": ["Modal", "Inline"]
            }]
        }).to_string()
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), completed_q, None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    // 3. A pending ask_question followed by another tool call in the same session is cleared automatically.
    let pending_q2 = json!({
        "toolCallId": "call_q_2",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({
            "questions": [{
                "question": "Proceed with deployment?",
                "options": ["Yes", "No"]
            }]
        }).to_string()
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), pending_q2, None)
        .await
        .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 1);

    let next_tool = json!({
        "toolCallId": "call_read_1",
        "name": "read_file",
        "title": "File /crates/helix-core/src/activity.rs",
        "status": "completed"
    })
    .to_string();
    service::create_message(&db, sess.id.clone(), "tool".to_string(), next_tool, None)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);

    // 4. Updating an existing pending ask_question message to status=completed clears it.
    let pending_q3 = json!({
        "toolCallId": "call_q_3",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({
            "questions": [{
                "question": "Pick a color",
                "options": ["Blue", "Green"]
            }]
        }).to_string()
    })
    .to_string();
    let q3_msg = service::create_message(&db, sess.id.clone(), "tool".to_string(), pending_q3, None)
        .await
        .unwrap();
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 1);

    let q3_completed = json!({
        "toolCallId": "call_q_3",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "completed",
        "command": json!({
            "questions": [{
                "question": "Pick a color",
                "options": ["Blue", "Green"]
            }]
        }).to_string()
    })
    .to_string();
    query("UPDATE messages SET content = ? WHERE id = ?")
        .bind(&q3_completed)
        .bind(&q3_msg.id)
        .execute(&db)
        .await
        .unwrap();

    let (tracked_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM pending_session_questions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(tracked_count, 0);
    assert_eq!(get_inbox_summary(&db, &acp).await.unwrap().action_needed_count, 0);
}
