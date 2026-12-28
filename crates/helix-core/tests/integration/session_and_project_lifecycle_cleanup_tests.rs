use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::activity::{
    get_inbox_summary, get_project_activity_rollup, get_project_activity_summary,
    list_all_queued_tasks, ProjectHealthState, EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::{
    PROJECT_LIFECYCLE_ACTIVE, PROJECT_LIFECYCLE_ARCHIVED, PROJECT_LIFECYCLE_PAUSED,
};
use helix_core::notifications::{
    create_notification, list_notifications, CreateNotificationInput, ListNotificationsFilter,
    EVENT_INBOX_UPDATED, NOTIFICATION_URGENCY_ACTION_NEEDED,
};
use helix_core::service::{self, AcpSessionManager, ActiveTurnEntry, PendingPermission};
use helix_core::task_queue::{
    create_queued_task, get_queued_task, CreateQueuedTaskInput, TASK_STATUS_CANCELLED,
    TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_RUNNING,
};
use helix_core::teamwork;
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

async fn make_project(db: &helix_core::db::Db, name: &str) -> helix_core::models::Project {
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

fn make_task_input(project_id: &str, title: &str) -> CreateQueuedTaskInput {
    CreateQueuedTaskInput {
        project_id: project_id.to_string(),
        title: title.to_string(),
        description: String::new(),
        prompt: format!("Work on {}", title),
        priority: 1,
        execution_mode: "prompt".to_string(),
        agent_connection_id: None,
        config_options_json: "{}".to_string(),
        team_preset_id: None,
        target_node_id: None,
        use_worktree: Some(false),
        max_retries: 1,
        source_provider: None,
        source_issue_key: None,
        source_issue_url: None,
        source_issue_title: None,
        origin_connector_id: None,
        origin_platform: None,
        render_markdown: false,
    }
}

fn insert_active_turn(acp: &AcpSessionManager, session_id: &str) {
    let entry = ActiveTurnEntry {
        turn_id: 0,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(Mutex::new("streaming...".to_string())),
        streaming_thought: Arc::new(Mutex::new(String::new())),
        tool_calls: Arc::new(Mutex::new(Vec::new())),
        plan: Arc::new(Mutex::new(Vec::new())),
        subagents: Arc::new(Mutex::new(Vec::new())),
        compactions: Arc::new(Mutex::new(Vec::new())),
    };
    acp.active_turns
        .lock()
        .unwrap()
        .insert(session_id.to_string(), entry);
}

#[tokio::test]
async fn delete_session_in_all_states_leaves_zero_ghosts() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = make_project(&db, "Lifecycle Ghosts").await;
    let now = Utc::now();

    // 1. Session with a `needs_review` queued task
    let s_review = service::create_session(
        &db,
        Some(project.id.clone()),
        "Needs Review Session".to_string(),
        None,
    )
    .await
    .unwrap();
    let t_review = create_queued_task(&db, None, make_task_input(&project.id, "Review task"))
        .await
        .unwrap();
    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&s_review.id)
        .bind(&t_review.id)
        .execute(&db)
        .await
        .unwrap();

    // 2. Active streaming session (present in acp.active_turns)
    let s_streaming = service::create_session(
        &db,
        Some(project.id.clone()),
        "Streaming Session".to_string(),
        None,
    )
    .await
    .unwrap();
    insert_active_turn(&acp, &s_streaming.id);

    // 3. Teamwork worker session with `in_progress` teamwork_task
    let s_tw_parent = service::create_session(
        &db,
        Some(project.id.clone()),
        "TW Parent".to_string(),
        None,
    )
    .await
    .unwrap();
    let s_tw_worker = service::create_session(
        &db,
        Some(project.id.clone()),
        "TW Worker".to_string(),
        None,
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&s_tw_parent.id)
        .bind(&s_tw_worker.id)
        .execute(&db)
        .await
        .unwrap();
    let run_id = "tw-run-worker-del".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, 'Worker test', 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&s_tw_parent.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    let tw_task_id = "tw-task-worker-del".to_string();
    query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, assigned_role, status, worker_session_id, created_at, updated_at)
         VALUES (?, ?, 'T1', 'Worker step', 'desc', 'developer', 'in_progress', ?, ?, ?)",
    )
    .bind(&tw_task_id)
    .bind(&run_id)
    .bind(&s_tw_worker.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // 4. Session with pending permission + unanswered ask_question + unread action notification
    let s_combo = service::create_session(
        &db,
        Some(project.id.clone()),
        "Perm+Question+Notif".to_string(),
        None,
    )
    .await
    .unwrap();
    let (tx, _rx) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        "req-c7-1".to_string(),
        PendingPermission {
            session_id: s_combo.id.clone(),
            project_id: Some(project.id.clone()),
            tool_name: "run_command".to_string(),
            event_payload: json!({"requestId": "req-c7-1", "title": "Run shell"}),
            created_at: now,
            tx,
        },
    );
    let q_json = json!({
        "toolCallId": "call_c7_q1",
        "name": "ask_question",
        "title": "Run ask_question",
        "status": "pending",
        "command": json!({"questions": [{"question": "Continue?", "options": ["Yes", "No"]}]}).to_string()
    })
    .to_string();
    service::create_message(&db, s_combo.id.clone(), "tool".to_string(), q_json, None)
        .await
        .unwrap();
    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(project.id.clone()),
            session_id: Some(s_combo.id.clone()),
            kind: Some("agent_mcp".to_string()),
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Action required".to_string(),
            body: Some("Please respond".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // Delete `s_review` -> linked `needs_review` queued task must be cancelled, NOT orphaned!
    service::delete_session_with_events(&db, &acp, Some(&sink_dyn), s_review.id.clone())
        .await
        .unwrap();
    let updated_review = get_queued_task(&db, &t_review.id).await.unwrap();
    assert_eq!(
        updated_review.status, TASK_STATUS_CANCELLED,
        "deleting a session linked to a needs_review task must cancel the task instead of orphaning it"
    );

    // Delete `s_streaming` -> active_turns must be cleared immediately!
    service::delete_session_with_events(&db, &acp, Some(&sink_dyn), s_streaming.id.clone())
        .await
        .unwrap();
    assert!(
        !acp.active_turns.lock().unwrap().contains_key(&s_streaming.id),
        "deleting an active streaming session must remove it from active_turns"
    );

    // Delete `s_tw_worker` -> linked `in_progress` teamwork_task must be marked failed/cancelled, NOT left `in_progress`!
    service::delete_session_with_events(&db, &acp, Some(&sink_dyn), s_tw_worker.id.clone())
        .await
        .unwrap();
    let updated_tw_task = teamwork::get_teamwork_task(&db, &tw_task_id).await.unwrap();
    assert_ne!(
        updated_tw_task.status, "in_progress",
        "deleting a teamwork worker session must not leave its teamwork_task stuck in_progress"
    );

    // Delete `s_tw_parent` and `s_combo`
    service::delete_session_with_events(&db, &acp, Some(&sink_dyn), s_tw_parent.id.clone())
        .await
        .unwrap();
    service::delete_session_with_events(&db, &acp, Some(&sink_dyn), s_combo.id.clone())
        .await
        .unwrap();

    // Zero ghosts anywhere!
    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(
        inbox.action_needed.is_empty(),
        "expected zero action items after deleting all sessions, got {:?}",
        inbox.action_needed
    );
    assert_eq!(inbox.total_badge_count, 0);

    let summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(summary.running_sessions_count, 0);
    assert_eq!(summary.running_tasks_count, 0);
    assert_eq!(summary.needs_review_tasks_count, 0);
    assert_eq!(summary.pending_permissions_count, 0);
    assert_eq!(summary.pending_questions_count, 0);
    assert_eq!(summary.blocked_teamwork_count, 0);
    assert_eq!(summary.action_notifications_count, 0);
    assert_eq!(summary.needs_attention_count, 0);
    assert_eq!(summary.health_state, ProjectHealthState::Idle);
}

#[tokio::test]
async fn delete_project_cleans_up_active_turns_teamwork_and_permissions() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let project = make_project(&db, "Doomed Project").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Doomed Session".to_string(),
        None,
    )
    .await
    .unwrap();
    insert_active_turn(&acp, &session.id);

    // Register a teamwork cancel token to verify delete_project signals it.
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    let now = Utc::now();
    let run_id = "tw-run-doomed".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, 'Doomed goal', 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();
    acp.teamwork_cancel_tokens
        .lock()
        .await
        .insert(run_id.clone(), cancel_tx);

    let task = create_queued_task(&db, None, make_task_input(&project.id, "Doomed Task"))
        .await
        .unwrap();
    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_RUNNING)
        .bind(&session.id)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    service::delete_project(&db, &acp, project.id.clone())
        .await
        .unwrap();

    assert!(
        !acp.active_turns.lock().unwrap().contains_key(&session.id),
        "delete_project must clear active_turns for project sessions"
    );
    assert!(
        *cancel_rx.borrow(),
        "delete_project must signal active teamwork cancellation tokens"
    );
    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(inbox.action_needed.is_empty());
    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    assert!(rollup.is_empty());
}

#[tokio::test]
async fn archive_and_pause_project_suppress_items_emit_inbox_updated_and_restore_on_reactivate() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = make_project(&db, "Toggle Lifecycle").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Lifecycle Session".to_string(),
        None,
    )
    .await
    .unwrap();
    insert_active_turn(&acp, &session.id);

    let task = create_queued_task(&db, None, make_task_input(&project.id, "Lifecycle Task"))
        .await
        .unwrap();
    query("UPDATE queued_tasks SET status = ?, session_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&session.id)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    create_notification(
        &db,
        None,
        CreateNotificationInput {
            project_id: Some(project.id.clone()),
            session_id: Some(session.id.clone()),
            kind: Some("agent_mcp".to_string()),
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Attention".to_string(),
            body: None,
            action_payload_json: None,
        },
    )
    .await
    .unwrap();

    // 1. Pause the project: must emit inbox:updated + project:activity_updated, suppress Inbox & attention counts, health == Paused.
    sink.clear();
    service::set_project_lifecycle_status(
        &db,
        &acp,
        Some(&sink_dyn),
        project.id.clone(),
        PROJECT_LIFECYCLE_PAUSED.to_string(),
    )
    .await
    .unwrap();

    let pause_evs = sink.events();
    assert!(
        pause_evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "pausing a project must emit inbox:updated"
    );
    assert!(
        pause_evs
            .iter()
            .any(|(name, _)| name == EVENT_PROJECT_ACTIVITY_UPDATED),
        "pausing a project must emit project:activity_updated"
    );

    let paused_inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(
        paused_inbox.action_needed.is_empty(),
        "paused project items must not appear in Unified Inbox"
    );
    let paused_notifs = list_notifications(&db, ListNotificationsFilter::default())
        .await
        .unwrap();
    assert!(
        paused_notifs.is_empty(),
        "paused project notifications must be excluded from unfiltered notifications"
    );
    let paused_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(paused_summary.needs_attention_count, 0);
    assert_eq!(paused_summary.health_state, ProjectHealthState::Paused);

    // 2. Archive the project: list_all_queued_tasks (unfiltered) must exclude archived project tasks,
    // and summary must zero active_sessions / running_tasks / queued_tasks_count.
    sink.clear();
    service::set_project_lifecycle_status(
        &db,
        &acp,
        Some(&sink_dyn),
        project.id.clone(),
        PROJECT_LIFECYCLE_ARCHIVED.to_string(),
    )
    .await
    .unwrap();
    assert!(
        sink.events()
            .iter()
            .any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "archiving a project must emit inbox:updated"
    );

    let all_tasks = list_all_queued_tasks(&db, None, None).await.unwrap();
    assert!(
        all_tasks.is_empty(),
        "unfiltered list_all_queued_tasks must exclude archived project tasks"
    );
    let arch_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(arch_summary.running_sessions_count, 0);
    assert_eq!(arch_summary.running_tasks_count, 0);
    assert_eq!(arch_summary.queued_tasks_count, 0);
    assert_eq!(arch_summary.needs_attention_count, 0);
    assert_eq!(arch_summary.health_state, ProjectHealthState::Archived);

    // 3. Re-activate the project -> items and counts restore cleanly!
    sink.clear();
    service::set_project_lifecycle_status(
        &db,
        &acp,
        Some(&sink_dyn),
        project.id.clone(),
        PROJECT_LIFECYCLE_ACTIVE.to_string(),
    )
    .await
    .unwrap();
    assert!(
        sink.events()
            .iter()
            .any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "reactivating a project must emit inbox:updated"
    );

    let restored_inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(restored_inbox.action_needed.len(), 2); // task_needs_review + action notification
    let restored_tasks = list_all_queued_tasks(&db, None, None).await.unwrap();
    assert_eq!(restored_tasks.len(), 1);
    let restored_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(restored_summary.needs_attention_count, 2);
    assert_eq!(restored_summary.health_state, ProjectHealthState::NeedsYou);
}
