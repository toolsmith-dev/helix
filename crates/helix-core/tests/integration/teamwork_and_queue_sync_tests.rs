use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::activity::{
    get_inbox_summary, get_project_activity_summary, ActionNeededKind,
    EVENT_PROJECT_ACTIVITY_UPDATED,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::notifications::EVENT_INBOX_UPDATED;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{
    create_queued_task, delete_queued_task, get_queued_task, retry_queued_task,
    sync_queued_task_for_teamwork_run, CreateQueuedTaskInput, TASK_STATUS_NEEDS_REVIEW,
    TASK_STATUS_QUEUED, TASK_STATUS_RUNNING,
};
use helix_core::teamwork;
use serde_json::Value;
use sqlx::query;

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

fn make_task_input(project_id: &str, title: &str, mode: &str) -> CreateQueuedTaskInput {
    CreateQueuedTaskInput {
        project_id: project_id.to_string(),
        title: title.to_string(),
        description: String::new(),
        prompt: format!("Do {}", title),
        priority: 1,
        execution_mode: mode.to_string(),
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

#[tokio::test]
async fn retry_queued_task_from_needs_review_emits_inbox_updated_and_clears_inbox() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = make_project(&db, "Retry Sync").await;
    let task = create_queued_task(&db, None, make_task_input(&project.id, "Fix bug", "prompt"))
        .await
        .unwrap();

    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    let before = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(before
        .action_needed
        .iter()
        .any(|i| i.kind == ActionNeededKind::TaskNeedsReview));

    sink.clear();
    let retried = retry_queued_task(&db, Some(&sink_dyn), &task.id)
        .await
        .unwrap();
    assert_eq!(retried.status, TASK_STATUS_QUEUED);

    let after = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(after.action_needed.is_empty());

    let evs = sink.events();
    assert!(
        evs.iter().any(|(name, _)| name == "task-queue-updated"),
        "retry_queued_task must emit task-queue-updated"
    );
    assert!(
        evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "retry_queued_task from needs_review must emit inbox:updated so Unified Inbox clears immediately"
    );
}

#[tokio::test]
async fn delete_queued_task_cancels_linked_active_teamwork_run() {
    let db = init_memory_db().await.unwrap();
    let project = make_project(&db, "Delete Task TW").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Linked TW Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let now = Utc::now();
    let run_id = "tw-run-del-1".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, 'Build feature', 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        make_task_input(&project.id, "TW Queued Task", "teamwork"),
    )
    .await
    .unwrap();
    query(
        "UPDATE queued_tasks SET status = ?, session_id = ?, teamwork_run_id = ? WHERE id = ?",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(&session.id)
    .bind(&run_id)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    delete_queued_task(&db, &task.id).await.unwrap();

    assert!(get_queued_task(&db, &task.id).await.is_err());
    let tw_run = teamwork::get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(
        tw_run.status, "cancelled",
        "deleting a queued task linked to an active teamwork run must cancel the teamwork run"
    );
}

#[tokio::test]
async fn teamwork_cancel_and_retry_emit_inbox_and_project_activity_updated() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = make_project(&db, "TW Events").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "TW Parent".to_string(),
        None,
    )
    .await
    .unwrap();

    let now = Utc::now();
    let run_id = "tw-run-ev-1".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, 'Goal', 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let tw_task_id = "tw-task-ev-1".to_string();
    query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, assigned_role, status, created_at, updated_at)
         VALUES (?, ?, 'T1', 'Blocked step', 'desc', 'developer', 'blocked', ?, ?)",
    )
    .bind(&tw_task_id)
    .bind(&run_id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Before retry: inbox should show TeamworkBlocked.
    let before_inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(before_inbox
        .action_needed
        .iter()
        .any(|i| i.kind == ActionNeededKind::TeamworkBlocked));

    // Retry the blocked task -> status becomes `pending`, must emit inbox:updated AND project:activity_updated.
    sink.clear();
    let retried = teamwork::engine::retry_teamwork_task(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        tw_task_id.clone(),
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(retried.status, "pending");

    let after_retry_inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(
        after_retry_inbox.action_needed.is_empty(),
        "retrying blocked teamwork task must clear TeamworkBlocked from inbox"
    );

    let retry_evs = sink.events();
    assert!(
        retry_evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "retry_teamwork_task must emit inbox:updated"
    );
    assert!(
        retry_evs
            .iter()
            .any(|(name, p)| name == EVENT_PROJECT_ACTIVITY_UPDATED
                && p.get("projectId").and_then(Value::as_str) == Some(project.id.as_str())),
        "retry_teamwork_task must emit project:activity_updated"
    );

    // Cancel the teamwork run -> must emit inbox:updated AND project:activity_updated.
    sink.clear();
    let cancelled = teamwork::engine::cancel_teamwork_run(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        run_id.clone(),
    )
    .await
    .unwrap();
    assert_eq!(cancelled.status, "cancelled");

    let cancel_evs = sink.events();
    assert!(
        cancel_evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "cancel_teamwork_run must emit inbox:updated"
    );
    assert!(
        cancel_evs
            .iter()
            .any(|(name, p)| name == EVENT_PROJECT_ACTIVITY_UPDATED
                && p.get("projectId").and_then(Value::as_str) == Some(project.id.as_str())),
        "cancel_teamwork_run must emit project:activity_updated"
    );

    let summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(summary.blocked_teamwork_count, 0);
    assert_eq!(summary.needs_attention_count, 0);

    // Verify emit_run_updated emits inbox:updated when transitioning to `running` / `planning` (resume recovery).
    sink.clear();
    let mut resumed_run = teamwork::get_teamwork_run(&db, &run_id).await.unwrap();
    resumed_run.status = "running".to_string();
    teamwork::emit_run_updated(Some(&sink_dyn), &resumed_run);
    assert!(
        sink.events()
            .iter()
            .any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "emit_run_updated for running must emit inbox:updated so resumed runs clear failed/paused inbox items"
    );

    // Verify emit_task_updated emits inbox:updated when transitioning to `pending` (retry recovery).
    sink.clear();
    let mut pending_task = teamwork::get_teamwork_task(&db, &tw_task_id).await.unwrap();
    pending_task.status = "pending".to_string();
    teamwork::emit_task_updated(Some(&sink_dyn), &pending_task);
    assert!(
        sink.events()
            .iter()
            .any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "emit_task_updated for pending must emit inbox:updated"
    );
    resumed_run.status = "planning".to_string();
    sink.clear();
    teamwork::emit_run_updated(Some(&sink_dyn), &resumed_run);
    assert!(
        sink.events()
            .iter()
            .any(|(name, _)| name == EVENT_INBOX_UPDATED),
        "emit_run_updated for planning must emit inbox:updated"
    );
}

#[tokio::test]
async fn linked_teamwork_completion_produces_single_needs_review_without_duplicate_teamwork_item() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let project = make_project(&db, "Linked Dedup").await;
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Linked Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let now = Utc::now();
    let run_id = "tw-run-dedup".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, 'Deliver feature', 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        make_task_input(&project.id, "Feature task", "teamwork"),
    )
    .await
    .unwrap();
    query(
        "UPDATE queued_tasks SET status = ?, session_id = ?, teamwork_run_id = ? WHERE id = ?",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(&session.id)
    .bind(&run_id)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    // Complete the teamwork run and sync the linked queued task.
    query("UPDATE teamwork_runs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?")
        .bind(&now)
        .bind(&now)
        .bind(&run_id)
        .execute(&db)
        .await
        .unwrap();

    let completed_run = teamwork::get_teamwork_run(&db, &run_id).await.unwrap();
    sync_queued_task_for_teamwork_run(&db, None, &completed_run)
        .await
        .unwrap();

    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(inbox.action_needed.len(), 1);
    assert_eq!(inbox.action_needed[0].kind, ActionNeededKind::TaskNeedsReview);
}
