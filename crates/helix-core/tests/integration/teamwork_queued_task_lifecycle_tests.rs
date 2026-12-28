use std::process::Command;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::activity::{
    get_inbox_summary, get_project_activity_rollup, list_action_needed_items, ActionNeededKind,
};
use helix_core::automations::{EXECUTION_MODE_PROMPT, EXECUTION_MODE_TEAMWORK};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{
    approve_queued_task, cancel_queued_task, claim_next_queued_task, create_queued_task,
    get_queued_task, prepare_task_worktree, reconcile_interrupted_queued_tasks,
    reconcile_terminal_teamwork_queued_tasks, retry_queued_task,
    sync_queued_task_for_teamwork_run, CreateQueuedTaskInput, TaskDiffSummary,
    TASK_STATUS_CANCELLED, TASK_STATUS_DONE, TASK_STATUS_FAILED, TASK_STATUS_NEEDS_REVIEW,
    TASK_STATUS_QUEUED, TASK_STATUS_RUNNING,
};
use helix_core::teamwork::{self, TeamworkRun};
use serde_json::Value;
use sqlx::query;
use uuid::Uuid;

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
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

fn git(dir: &std::path::Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("git command failed to spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

async fn insert_teamwork_run(
    db: &Db,
    run_id: &str,
    session_id: &str,
    status: &str,
    error: Option<&str>,
) -> TeamworkRun {
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (
            id, session_id, preset_id, goal_prompt, status, config_json, error,
            created_at, updated_at
        ) VALUES (?, ?, NULL, 'Test goal', ?, '{}', ?, ?, ?)",
    )
    .bind(run_id)
    .bind(session_id)
    .bind(status)
    .bind(error)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
    teamwork::get_teamwork_run(db, run_id).await.unwrap()
}

async fn make_running_teamwork_queued_task(
    db: &Db,
    project_id: &str,
    title: &str,
    max_retries: i64,
) -> (String, String) {
    let task = create_queued_task(
        db,
        None,
        CreateQueuedTaskInput {
            project_id: project_id.to_string(),
            title: title.to_string(),
            description: String::new(),
            prompt: "Implement feature".to_string(),
            priority: 1,
            execution_mode: EXECUTION_MODE_TEAMWORK.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();

    let claimed = claim_next_queued_task(db, project_id, "test-worker", 10)
        .await
        .unwrap()
        .expect("task should be claimed");
    assert_eq!(claimed.id, task.id);
    assert_eq!(claimed.status, TASK_STATUS_RUNNING);

    let session = service::create_session(
        db,
        Some(project_id.to_string()),
        format!("[Task] {}", title),
        None,
    )
    .await
    .unwrap();

    query("UPDATE queued_tasks SET session_id = ? WHERE id = ?")
        .bind(&session.id)
        .bind(&claimed.id)
        .execute(db)
        .await
        .unwrap();

    (claimed.id, session.id)
}

#[tokio::test]
async fn sync_queued_task_stays_running_for_non_terminal_and_transitions_on_completed() {
    let tmp = std::env::temp_dir().join(format!(
        "helix_tw_qt_sync_test_{}",
        Uuid::new_v4()
    ));
    std::fs::create_dir_all(&tmp).unwrap();
    git(&tmp, &["init", "-b", "main"]);
    git(&tmp, &["config", "user.email", "test@helix.local"]);
    git(&tmp, &["config", "user.name", "Helix Test"]);
    std::fs::write(tmp.join("README.md"), "# Initial\n").unwrap();
    git(&tmp, &["add", "."]);
    git(&tmp, &["commit", "-m", "initial commit"]);

    let db = init_memory_db().await.unwrap();
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "TW Lifecycle Repo".to_string(),
        String::new(),
        String::new(),
        tmp.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (task_id, session_id) =
        make_running_teamwork_queued_task(&db, &project.id, "Implement issue #57", 1).await;

    let (wt_path, wt_branch) =
        prepare_task_worktree(&project.working_dir, &task_id, "Implement issue #57").unwrap();
    let run_id = format!("tw-run-{}", Uuid::new_v4());
    let run = insert_teamwork_run(&db, &run_id, &session_id, "planning", None).await;

    query(
        "UPDATE queued_tasks SET teamwork_run_id = ?, worktree_path = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&run_id)
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&task_id)
    .execute(&db)
    .await
    .unwrap();

    // Non-terminal statuses must leave the queued task in `running`
    for non_terminal in ["planning", "awaiting_approval", "running", "synthesizing", "paused"] {
        let mut r = run.clone();
        r.status = non_terminal.to_string();
        let res = sync_queued_task_for_teamwork_run(&db, Some(&sink_dyn), &r)
            .await
            .unwrap();
        assert!(res.is_none(), "non-terminal '{}' must not transition task", non_terminal);
        let current = get_queued_task(&db, &task_id).await.unwrap();
        assert_eq!(current.status, TASK_STATUS_RUNNING);
    }

    // Worker writes changes in the task worktree and final synthesis posts an assistant summary
    std::fs::write(std::path::Path::new(&wt_path).join("feature.rs"), "pub fn ok() -> bool { true }\n")
        .unwrap();
    query("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)")
        .bind(Uuid::new_v4().to_string())
        .bind(&session_id)
        .bind("Implemented issue #57 cleanly with unit tests.")
        .bind(Utc::now())
        .execute(&db)
        .await
        .unwrap();

    // Transition teamwork run to completed
    let mut completed_run = run.clone();
    completed_run.status = "completed".to_string();
    query("UPDATE teamwork_runs SET status = 'completed' WHERE id = ?")
        .bind(&run_id)
        .execute(&db)
        .await
        .unwrap();

    let updated = sync_queued_task_for_teamwork_run(&db, Some(&sink_dyn), &completed_run)
        .await
        .unwrap()
        .expect("completed teamwork run should transition queued task");

    assert_eq!(updated.status, TASK_STATUS_NEEDS_REVIEW);
    assert!(updated.claimed_by.is_none());
    assert!(updated.completed_at.is_some());
    assert_eq!(
        updated.result_summary.as_deref(),
        Some("Implemented issue #57 cleanly with unit tests.")
    );
    let diff_summary: TaskDiffSummary =
        serde_json::from_str(updated.diff_summary_json.as_deref().expect("diff summary json"))
            .unwrap();
    assert_eq!(diff_summary.files_changed, 1);
    assert_eq!(diff_summary.branch.as_deref(), Some(wt_branch.as_str()));

    assert!(sink
        .events()
        .iter()
        .any(|(evt, payload)| evt == "task-queue-updated" && payload["status"] == "needs_review"));

    let _ = helix_core::worktree::remove_worktree_and_prune(
        &project.working_dir,
        &wt_path,
        Some(&wt_branch),
        true,
        true,
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn sync_queued_task_handles_failed_retry_failed_exhausted_and_cancelled() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "TW Failures".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Failed with retries remaining (attempt_count=1 <= max_retries=2 -> re-queued)
    let (retry_task_id, s1) =
        make_running_teamwork_queued_task(&db, &project.id, "Retryable task", 2).await;
    let r1 = insert_teamwork_run(&db, "run-fail-retry", &s1, "failed", Some("Worker timed out")).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r1.id)
        .bind(&retry_task_id)
        .execute(&db)
        .await
        .unwrap();

    let updated1 = sync_queued_task_for_teamwork_run(&db, None, &r1)
        .await
        .unwrap()
        .expect("should sync retryable failure");
    assert_eq!(updated1.status, TASK_STATUS_QUEUED);
    assert_eq!(updated1.error.as_deref(), Some("Worker timed out"));
    assert!(updated1.claimed_by.is_none());

    // Remove the re-queued task from the queue before creating/claiming the next test task
    cancel_queued_task(&db, None, &retry_task_id).await.unwrap();

    // 2. Failed with retries exhausted (attempt_count=1 > max_retries=0 -> failed)
    let (exhausted_task_id, s2) =
        make_running_teamwork_queued_task(&db, &project.id, "No-retry task", 0).await;
    let r2 = insert_teamwork_run(&db, "run-fail-final", &s2, "failed", Some("Fatal error")).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r2.id)
        .bind(&exhausted_task_id)
        .execute(&db)
        .await
        .unwrap();

    let updated2 = sync_queued_task_for_teamwork_run(&db, None, &r2)
        .await
        .unwrap()
        .expect("should sync exhausted failure");
    assert_eq!(updated2.status, TASK_STATUS_FAILED);
    assert_eq!(updated2.error.as_deref(), Some("Fatal error"));
    assert!(updated2.completed_at.is_some());

    // 3. Cancelled teamwork run -> queued task transitions to cancelled
    let (cancel_task_id, s3) =
        make_running_teamwork_queued_task(&db, &project.id, "Cancelled task", 1).await;
    let r3 = insert_teamwork_run(&db, "run-cancelled", &s3, "cancelled", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r3.id)
        .bind(&cancel_task_id)
        .execute(&db)
        .await
        .unwrap();

    let updated3 = sync_queued_task_for_teamwork_run(&db, None, &r3)
        .await
        .unwrap()
        .expect("should sync cancellation");
    assert_eq!(updated3.status, TASK_STATUS_CANCELLED);
    assert!(updated3.claimed_by.is_none());
    assert!(updated3.completed_at.is_some());
    assert_eq!(updated3.error.as_deref(), Some("Teamwork run cancelled"));
}

#[tokio::test]
async fn activity_guard_hides_needs_review_for_active_teamwork_runs_and_shows_when_completed() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Guard Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Teamwork-backed task mistakenly marked needs_review while its teamwork run is still active
    let (tw_task_id, tw_session_id) =
        make_running_teamwork_queued_task(&db, &project.id, "Active TW Task", 1).await;
    let tw_run_id = "run-still-active";
    insert_teamwork_run(&db, tw_run_id, &tw_session_id, "running", None).await;
    query("UPDATE queued_tasks SET status = ?, teamwork_run_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(tw_run_id)
        .bind(&tw_task_id)
        .execute(&db)
        .await
        .unwrap();

    // Regular prompt-mode needs_review task (no teamwork_run_id) must still appear
    let prompt_task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Regular Prompt Task".to_string(),
            description: String::new(),
            prompt: "Do work".to_string(),
            priority: 1,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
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
        },
    )
    .await
    .unwrap();
    query("UPDATE queued_tasks SET status = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(&prompt_task.id)
        .execute(&db)
        .await
        .unwrap();

    // Check every non-terminal status is hidden from Inbox & Mission Control
    for status in ["planning", "awaiting_approval", "running", "synthesizing", "paused"] {
        query("UPDATE teamwork_runs SET status = ? WHERE id = ?")
            .bind(status)
            .bind(tw_run_id)
            .execute(&db)
            .await
            .unwrap();

        let action_items = list_action_needed_items(&db, &acp, None).await.unwrap();
        let review_ids: Vec<&str> = action_items
            .iter()
            .filter(|i| i.kind == ActionNeededKind::TaskNeedsReview)
            .filter_map(|i| i.payload.get("taskId").and_then(Value::as_str))
            .collect();
        assert!(
            !review_ids.contains(&tw_task_id.as_str()),
            "active teamwork status '{}' must not surface TaskNeedsReview",
            status
        );
        assert!(review_ids.contains(&prompt_task.id.as_str()));

        let inbox = get_inbox_summary(&db, &acp).await.unwrap();
        assert!(
            !inbox
                .action_needed
                .iter()
                .any(|i| i.kind == ActionNeededKind::TaskNeedsReview
                    && i.payload.get("taskId").and_then(Value::as_str) == Some(tw_task_id.as_str())),
            "inbox must hide TaskNeedsReview for active teamwork status '{}'",
            status
        );

        let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
        let proj_summary = rollup
            .iter()
            .find(|p| p.project_id == project.id)
            .expect("project summary");
        assert!(
            !proj_summary
                .needs_review_tasks
                .iter()
                .any(|t| t.task_id == tw_task_id),
            "project card NEEDS ATTENTION must hide task for active teamwork status '{}'",
            status
        );
        assert!(proj_summary
            .needs_review_tasks
            .iter()
            .any(|t| t.task_id == prompt_task.id));
    }

    // Once the teamwork run reaches `completed`, the task IS surfaced
    query("UPDATE teamwork_runs SET status = 'completed' WHERE id = ?")
        .bind(tw_run_id)
        .execute(&db)
        .await
        .unwrap();

    let action_items = list_action_needed_items(&db, &acp, None).await.unwrap();
    assert!(action_items.iter().any(|i| i.kind == ActionNeededKind::TaskNeedsReview
        && i.payload.get("taskId").and_then(Value::as_str) == Some(tw_task_id.as_str())));

    let rollup = get_project_activity_rollup(&db, &acp).await.unwrap();
    let proj_summary = rollup
        .iter()
        .find(|p| p.project_id == project.id)
        .expect("project summary");
    assert!(proj_summary
        .needs_review_tasks
        .iter()
        .any(|t| t.task_id == tw_task_id));
}

#[tokio::test]
async fn cancel_and_restart_reconciliation_handle_teamwork_queued_tasks_cleanly() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Reconcile Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Cancelling a teamwork-backed queued task also cancels its active teamwork run
    let (cancel_tid, cancel_sid) =
        make_running_teamwork_queued_task(&db, &project.id, "Cancel me", 1).await;
    insert_teamwork_run(&db, "run-to-cancel", &cancel_sid, "running", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = 'run-to-cancel' WHERE id = ?")
        .bind(&cancel_tid)
        .execute(&db)
        .await
        .unwrap();

    let cancelled = cancel_queued_task(&db, None, &cancel_tid).await.unwrap();
    assert_eq!(cancelled.status, TASK_STATUS_CANCELLED);
    let cancelled_run = teamwork::get_teamwork_run(&db, "run-to-cancel").await.unwrap();
    assert_eq!(cancelled_run.status, "cancelled");

    // 2. Restart reconciliation:
    //    - Task A: linked to already-completed teamwork run -> transitions to needs_review
    //    - Task B: linked to paused/non-terminal teamwork run -> stays running (resumable, not duplicated)
    //    - Task C: prompt task (no teamwork_run_id) -> re-queued
    let (tid_a, sid_a) =
        make_running_teamwork_queued_task(&db, &project.id, "Completed TW", 1).await;
    insert_teamwork_run(&db, "run-done-before-restart", &sid_a, "completed", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = 'run-done-before-restart' WHERE id = ?")
        .bind(&tid_a)
        .execute(&db)
        .await
        .unwrap();

    let (tid_b, sid_b) =
        make_running_teamwork_queued_task(&db, &project.id, "Paused TW", 1).await;
    insert_teamwork_run(&db, "run-paused-on-restart", &sid_b, "paused", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = 'run-paused-on-restart' WHERE id = ?")
        .bind(&tid_b)
        .execute(&db)
        .await
        .unwrap();

    let prompt_task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Interrupted Prompt".to_string(),
            description: String::new(),
            prompt: "Run prompt".to_string(),
            priority: 1,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 2,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: None,
            origin_platform: None,
            render_markdown: false,
        },
    )
    .await
    .unwrap();
    let claimed_prompt = claim_next_queued_task(&db, &project.id, "worker", 10)
        .await
        .unwrap()
        .expect("should claim prompt task");

    let reconciled = reconcile_interrupted_queued_tasks(&db).await.unwrap();
    assert_eq!(reconciled, 2, "Task A synced + Prompt task re-queued; Task B preserved");

    assert_eq!(
        get_queued_task(&db, &tid_a).await.unwrap().status,
        TASK_STATUS_NEEDS_REVIEW
    );
    assert_eq!(
        get_queued_task(&db, &tid_b).await.unwrap().status,
        TASK_STATUS_RUNNING
    );
    assert_eq!(
        get_queued_task(&db, &claimed_prompt.id).await.unwrap().status,
        TASK_STATUS_QUEUED
    );
    assert_eq!(prompt_task.id, claimed_prompt.id);

    // Later when Task B's teamwork run completes, reconcile_terminal_teamwork_queued_tasks transitions it
    query("UPDATE teamwork_runs SET status = 'completed' WHERE id = 'run-paused-on-restart'")
        .execute(&db)
        .await
        .unwrap();
    let synced = reconcile_terminal_teamwork_queued_tasks(&db, None)
        .await
        .unwrap();
    assert_eq!(synced, 1);
    assert_eq!(
        get_queued_task(&db, &tid_b).await.unwrap().status,
        TASK_STATUS_NEEDS_REVIEW
    );
}

#[tokio::test]
async fn sync_queued_task_summary_fallbacks_and_idempotency() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Summary Fallbacks".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. No assistant message on session, but teamwork tasks have result_summary -> uses task summaries
    let (tid1, sid1) =
        make_running_teamwork_queued_task(&db, &project.id, "Task summary fallback", 1).await;
    let r1 = insert_teamwork_run(&db, "run-task-summaries", &sid1, "completed", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r1.id)
        .bind(&tid1)
        .execute(&db)
        .await
        .unwrap();

    let now = Utc::now();
    query(
        "INSERT INTO teamwork_tasks (
            id, run_id, task_key, title, description, assigned_role, status, result_summary,
            depends_on_json, created_at, updated_at
        ) VALUES (?, ?, 'T1', 'Backend fix', '', 'backend', 'completed', 'Fixed lifecycle sync', '[]', ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&r1.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let synced1 = sync_queued_task_for_teamwork_run(&db, None, &r1)
        .await
        .unwrap()
        .expect("should transition to needs_review");
    assert_eq!(synced1.status, TASK_STATUS_NEEDS_REVIEW);
    assert_eq!(
        synced1.result_summary.as_deref(),
        Some("T1: Fixed lifecycle sync")
    );

    // Idempotency: syncing again on already-transitioned task is a no-op
    let synced1_again = sync_queued_task_for_teamwork_run(&db, None, &r1)
        .await
        .unwrap();
    assert!(synced1_again.is_none());
    assert_eq!(
        get_queued_task(&db, &tid1).await.unwrap().result_summary.as_deref(),
        Some("T1: Fixed lifecycle sync")
    );

    // 2. Neither assistant message nor task summaries -> uses default completion summary
    let (tid2, sid2) =
        make_running_teamwork_queued_task(&db, &project.id, "Default fallback", 1).await;
    let r2 = insert_teamwork_run(&db, "run-default-summary", &sid2, "completed", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r2.id)
        .bind(&tid2)
        .execute(&db)
        .await
        .unwrap();

    let synced2 = sync_queued_task_for_teamwork_run(&db, None, &r2)
        .await
        .unwrap()
        .expect("should transition to needs_review");
    assert_eq!(synced2.status, TASK_STATUS_NEEDS_REVIEW);
    assert_eq!(
        synced2.result_summary.as_deref(),
        Some("Teamwork run run-default-summary completed.")
    );
}

#[tokio::test]
async fn cancel_teamwork_run_db_only_automatically_syncs_linked_queued_task() {
    let db = init_memory_db().await.unwrap();
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let project = service::create_project(
        &db,
        "Auto Sync Cancel".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (tid, sid) =
        make_running_teamwork_queued_task(&db, &project.id, "Cancel via engine", 1).await;
    let run = insert_teamwork_run(&db, "run-engine-cancel", &sid, "running", None).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&run.id)
        .bind(&tid)
        .execute(&db)
        .await
        .unwrap();

    let now = Utc::now();
    let tw_task_id = Uuid::new_v4().to_string();
    query(
        "INSERT INTO teamwork_tasks (
            id, run_id, task_key, title, description, assigned_role, status,
            depends_on_json, created_at, updated_at
        ) VALUES (?, ?, 'T1', 'Worker step', '', 'engineer', 'in_progress', '[]', ?, ?)",
    )
    .bind(&tw_task_id)
    .bind(&run.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Cancelling the teamwork run through engine::cancel_teamwork_run_db_only invokes
    // set_run_status("cancelled") which must automatically sync the linked queued task.
    let cancelled_run =
        teamwork::engine::cancel_teamwork_run_db_only(&db, Some(&sink_dyn), &run.id)
            .await
            .unwrap();
    assert_eq!(cancelled_run.status, "cancelled");

    let qt = get_queued_task(&db, &tid).await.unwrap();
    assert_eq!(qt.status, TASK_STATUS_CANCELLED);
    assert!(qt.claimed_by.is_none());
    assert!(qt.completed_at.is_some());
    assert_eq!(qt.error.as_deref(), Some("Teamwork run cancelled"));

    let tw_task = teamwork::get_teamwork_task(&db, &tw_task_id).await.unwrap();
    assert_eq!(tw_task.status, "failed");

    assert!(sink.events().iter().any(|(evt, payload)| {
        evt == "task-queue-updated"
            && payload["taskId"] == tid
            && payload["status"] == TASK_STATUS_CANCELLED
    }));
}

#[tokio::test]
async fn activity_guard_rollup_and_inbox_counts_exclude_active_teamwork_needs_review() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let project = service::create_project(
        &db,
        "Counts Guard Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (tw_task_id, tw_session_id) =
        make_running_teamwork_queued_task(&db, &project.id, "Active TW Count Check", 1).await;
    let tw_run_id = "run-count-guard";
    insert_teamwork_run(&db, tw_run_id, &tw_session_id, "running", None).await;
    query("UPDATE queued_tasks SET status = ?, teamwork_run_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(tw_run_id)
        .bind(&tw_task_id)
        .execute(&db)
        .await
        .unwrap();

    let inbox_active = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(
        inbox_active
            .action_needed
            .iter()
            .filter(|i| i.kind == ActionNeededKind::TaskNeedsReview)
            .count(),
        0
    );

    let rollup_active = get_project_activity_rollup(&db, &acp).await.unwrap();
    let proj_active = rollup_active
        .iter()
        .find(|p| p.project_id == project.id)
        .expect("project rollup");
    assert_eq!(proj_active.needs_review_tasks_count, 0);
    assert!(proj_active.needs_review_tasks.is_empty());

    // Once completed, counts increment to 1
    query("UPDATE teamwork_runs SET status = 'completed' WHERE id = ?")
        .bind(tw_run_id)
        .execute(&db)
        .await
        .unwrap();

    let inbox_done = get_inbox_summary(&db, &acp).await.unwrap();
    assert_eq!(
        inbox_done
            .action_needed
            .iter()
            .filter(|i| i.kind == ActionNeededKind::TaskNeedsReview)
            .count(),
        1
    );

    let rollup_done = get_project_activity_rollup(&db, &acp).await.unwrap();
    let proj_done = rollup_done
        .iter()
        .find(|p| p.project_id == project.id)
        .expect("project rollup");
    assert_eq!(proj_done.needs_review_tasks_count, 1);
    assert_eq!(proj_done.needs_review_tasks.len(), 1);
}

#[tokio::test]
async fn retrying_failed_teamwork_task_clears_stale_teamwork_run_id_on_reclaim() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Retry Stale Run Guard".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Automatic retry: attempt 1 fails with max_retries=2 -> re-queued -> re-claimed for attempt 2.
    //    Reconciliation before attempt 2 starts its new teamwork run must NOT fail attempt 2
    //    because of attempt 1's old failed teamwork_run_id.
    let (tid, sid) =
        make_running_teamwork_queued_task(&db, &project.id, "Retryable TW Task", 2).await;
    let r1 = insert_teamwork_run(&db, "run-attempt-1-failed", &sid, "failed", Some("Transient error")).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ? WHERE id = ?")
        .bind(&r1.id)
        .bind(&tid)
        .execute(&db)
        .await
        .unwrap();

    let requeued = sync_queued_task_for_teamwork_run(&db, None, &r1)
        .await
        .unwrap()
        .expect("should re-queue on retryable failure");
    assert_eq!(requeued.status, TASK_STATUS_QUEUED);

    let claimed_attempt_2 = claim_next_queued_task(&db, &project.id, "worker-2", 10)
        .await
        .unwrap()
        .expect("attempt 2 should be claimed");
    assert_eq!(claimed_attempt_2.id, tid);
    assert_eq!(claimed_attempt_2.status, TASK_STATUS_RUNNING);
    assert_eq!(claimed_attempt_2.attempt_count, 2);
    assert!(
        claimed_attempt_2.teamwork_run_id.is_none(),
        "re-claimed task must not retain stale teamwork_run_id from failed attempt 1"
    );

    let synced = reconcile_terminal_teamwork_queued_tasks(&db, None)
        .await
        .unwrap();
    assert_eq!(synced, 0, "stale failed run must not prematurely fail attempt 2");
    assert_eq!(
        get_queued_task(&db, &tid).await.unwrap().status,
        TASK_STATUS_RUNNING
    );

    // 2. Manual retry via retry_queued_task after exhausted failure -> re-claim must also clear stale run ID
    let r2 = insert_teamwork_run(&db, "run-attempt-2-failed", &sid, "failed", Some("Exhausted")).await;
    query("UPDATE queued_tasks SET teamwork_run_id = ?, max_retries = 1 WHERE id = ?")
        .bind(&r2.id)
        .bind(&tid)
        .execute(&db)
        .await
        .unwrap();
    let failed = sync_queued_task_for_teamwork_run(&db, None, &r2)
        .await
        .unwrap()
        .expect("should mark failed when retries exhausted");
    assert_eq!(failed.status, TASK_STATUS_FAILED);

    let retried = retry_queued_task(&db, None, &tid).await.unwrap();
    assert_eq!(retried.status, TASK_STATUS_QUEUED);

    let claimed_attempt_3 = claim_next_queued_task(&db, &project.id, "worker-3", 10)
        .await
        .unwrap()
        .expect("attempt 3 should be claimed");
    assert!(
        claimed_attempt_3.teamwork_run_id.is_none(),
        "manually retried and re-claimed task must not retain stale teamwork_run_id"
    );
    assert_eq!(
        reconcile_terminal_teamwork_queued_tasks(&db, None).await.unwrap(),
        0
    );
    assert_eq!(
        get_queued_task(&db, &tid).await.unwrap().status,
        TASK_STATUS_RUNNING
    );
}

#[tokio::test]
async fn approve_queued_task_rejects_non_terminal_teamwork_run_and_allows_completed() {
    let db = init_memory_db().await.unwrap();
    let project = service::create_project(
        &db,
        "Approve Guard Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (tid, sid) =
        make_running_teamwork_queued_task(&db, &project.id, "Guarded approval task", 1).await;
    let run_id = "run-approve-guard";
    insert_teamwork_run(&db, run_id, &sid, "running", None).await;
    query("UPDATE queued_tasks SET status = ?, teamwork_run_id = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(run_id)
        .bind(&tid)
        .execute(&db)
        .await
        .unwrap();

    for active_status in ["planning", "awaiting_approval", "running", "synthesizing", "paused"] {
        query("UPDATE teamwork_runs SET status = ? WHERE id = ?")
            .bind(active_status)
            .bind(run_id)
            .execute(&db)
            .await
            .unwrap();

        let err = approve_queued_task(&db, None, &tid, false)
            .await
            .expect_err("approve_queued_task must reject active teamwork run");
        assert!(
            err.contains(active_status),
            "error should mention active status '{}', got: {}",
            active_status,
            err
        );
        assert_eq!(
            get_queued_task(&db, &tid).await.unwrap().status,
            TASK_STATUS_NEEDS_REVIEW
        );
    }

    // Once completed, approval succeeds and marks the task done
    query("UPDATE teamwork_runs SET status = 'completed' WHERE id = ?")
        .bind(run_id)
        .execute(&db)
        .await
        .unwrap();

    let approved = approve_queued_task(&db, None, &tid, false).await.unwrap();
    assert_eq!(approved.status, TASK_STATUS_DONE);
}
