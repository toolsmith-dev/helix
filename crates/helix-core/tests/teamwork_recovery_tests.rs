use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::service::{
    create_or_reuse_git_worktree, create_or_reuse_session_worktree, create_project, create_session,
    AcpSessionManager,
};
use helix_core::teamwork::engine::{
    approve_teamwork_run, reconcile_interrupted_teamwork_runs, resume_teamwork_run,
    select_ready_tasks,
};
use helix_core::teamwork::{
    get_teamwork_run, list_teamwork_notes, list_teamwork_tasks, upsert_teamwork_tasks,
    TeamworkRunConfig, TeamworkSessionBinding, UpsertTeamworkTaskInput,
};
use serde_json::Value;

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn events_of(&self, name: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, _)| ev == name)
            .map(|(_, payload)| payload.clone())
            .collect()
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().unwrap().push((event.to_string(), payload));
    }
}

async fn insert_run_with_status(
    db: &Db,
    session_id: &str,
    status: &str,
    error: Option<&str>,
    cfg: &TeamworkRunConfig,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(cfg).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, error, created_at, updated_at) VALUES (?, ?, 'Recover teamwork goal', ?, ?, ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(status)
    .bind(&cfg_json)
    .bind(error)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
    run_id
}

fn task_input(key: &str, title: &str, role: &str, deps: Vec<&str>) -> UpsertTeamworkTaskInput {
    UpsertTeamworkTaskInput {
        task_key: key.to_string(),
        title: title.to_string(),
        description: format!("Description for {}", key),
        acceptance_criteria: format!("Criteria for {}", key),
        assigned_role: role.to_string(),
        agent_connection_id: None,
        depends_on: deps.into_iter().map(String::from).collect(),
        use_worktree: false,
        rework_target_task_key: None,
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("failed to run git {:?}: {}", args, e));
    assert!(
        out.status.success(),
        "git {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_temp_git_repo(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-tw-recovery-{}-{}",
        prefix,
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    run_git(&dir, &["init"]);
    run_git(&dir, &["config", "user.email", "test@helix.local"]);
    run_git(&dir, &["config", "user.name", "Helix Test"]);
    std::fs::write(dir.join("README.md"), "# Helix Recovery Test\n").unwrap();
    run_git(&dir, &["add", "README.md"]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

// ---------------------------------------------------------------------------
// 1. Startup reconciliation tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn reconcile_planning_zero_tasks_and_with_tasks() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Reconcile Planning".into(), None)
        .await
        .unwrap();
    let cfg = TeamworkRunConfig::default();

    // Case A: planning with 0 tasks -> paused
    let run_empty = insert_run_with_status(&db, &sess.id, "planning", None, &cfg).await;

    // Case B: planning with all-pending tasks -> awaiting_approval
    let run_ready_plan = insert_run_with_status(&db, &sess.id, "planning", None, &cfg).await;
    upsert_teamwork_tasks(
        &db,
        None,
        run_ready_plan.clone(),
        vec![
            task_input("T1", "Design", "implementer", vec![]),
            task_input("T2", "Test", "tester", vec!["T1"]),
        ],
    )
    .await
    .unwrap();

    // Case C: planning with mixed tasks (e.g. refine_teamwork_plan interrupted mid-run) -> paused + in_progress reset
    let run_mixed_plan = insert_run_with_status(&db, &sess.id, "planning", None, &cfg).await;
    let mixed_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_mixed_plan.clone(),
        vec![
            task_input("T1", "Done step", "implementer", vec![]),
            task_input("T2", "Mid-flight step", "implementer", vec!["T1"]),
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&mixed_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', retry_count = 1, remote_task_id = 'rem-1' WHERE id = ?",
    )
    .bind(&mixed_tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let summary = reconcile_interrupted_teamwork_runs(&db, Some(&sink))
        .await
        .unwrap();
    assert_eq!(summary.runs_reconciled, 3);
    assert_eq!(summary.tasks_reset, 1);

    // Verify Case A
    let r_empty = get_teamwork_run(&db, &run_empty).await.unwrap();
    assert_eq!(r_empty.status, "paused");
    assert!(r_empty
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Interrupted while planning"));
    let notes_empty = list_teamwork_notes(&db, &run_empty).await.unwrap();
    assert_eq!(notes_empty.len(), 1);
    assert_eq!(notes_empty[0].kind, "status");

    // Verify Case B
    let r_ready = get_teamwork_run(&db, &run_ready_plan).await.unwrap();
    assert_eq!(r_ready.status, "awaiting_approval");
    assert!(r_ready.error.is_none());
    let notes_ready = list_teamwork_notes(&db, &run_ready_plan).await.unwrap();
    assert_eq!(notes_ready.len(), 1);
    assert!(notes_ready[0].content.contains("Approve & Run"));

    // Verify Case C
    let r_mixed = get_teamwork_run(&db, &run_mixed_plan).await.unwrap();
    assert_eq!(r_mixed.status, "paused");
    assert!(r_mixed
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Interrupted while refining plan"));
    let tasks_mixed = list_teamwork_tasks(&db, &run_mixed_plan).await.unwrap();
    assert_eq!(tasks_mixed[0].status, "completed");
    assert_eq!(tasks_mixed[1].status, "pending");
    assert_eq!(tasks_mixed[1].retry_count, 1);
    assert!(tasks_mixed[1].remote_task_id.is_none());

    // Running reconciliation a second time is a no-op
    let summary2 = reconcile_interrupted_teamwork_runs(&db, Some(&sink))
        .await
        .unwrap();
    assert_eq!(summary2.runs_reconciled, 0);
    assert_eq!(summary2.tasks_reset, 0);
}

#[tokio::test]
async fn reconcile_running_mixed_tasks_and_synthesizing_and_untouched_runs() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Reconcile Mixed".into(), None)
        .await
        .unwrap();
    let cfg = TeamworkRunConfig::default();

    // 1. Running run with mixed tasks: completed, skipped, in_progress, pending, rework
    let run_running = insert_run_with_status(&db, &sess.id, "running", None, &cfg).await;
    let running_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_running.clone(),
        vec![
            task_input("T1", "Completed task", "implementer", vec![]),
            task_input("T2", "Skipped task", "implementer", vec![]),
            task_input("T3", "Orphaned in-progress", "implementer", vec!["T1"]),
            task_input("T4", "Pending downstream", "tester", vec!["T3"]),
            task_input("T5", "Rework task", "implementer", vec!["T1"]),
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', result_summary = 'Done T1' WHERE id = ?")
        .bind(&running_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'skipped' WHERE id = ?")
        .bind(&running_tasks[1].id)
        .execute(&db)
        .await
        .unwrap();
    let worker_sess = create_session(&db, None, "Worker 3".into(), None)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', retry_count = 2, worktree_branch = 'helix-tw-abc-T3', worker_session_id = ?, remote_task_id = 'remote-xyz' WHERE id = ?",
    )
    .bind(&worker_sess.id)
    .bind(&running_tasks[2].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'rework', rework_feedback = 'Fix lint' WHERE id = ?")
        .bind(&running_tasks[4].id)
        .execute(&db)
        .await
        .unwrap();

    // 2. Synthesizing run (all tasks completed/skipped)
    let run_synth = insert_run_with_status(&db, &sess.id, "synthesizing", None, &cfg).await;
    let synth_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_synth.clone(),
        vec![
            task_input("T1", "Build", "implementer", vec![]),
            task_input("T2", "Optional", "tester", vec!["T1"]),
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&synth_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'skipped' WHERE id = ?")
        .bind(&synth_tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    // 3. Paused run with a stray in_progress task
    let run_paused_stray = insert_run_with_status(&db, &sess.id, "paused", Some("Paused earlier"), &cfg).await;
    let paused_tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_paused_stray.clone(),
        vec![task_input("T1", "Stray worker", "implementer", vec![])],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', remote_task_id = 'rem-stray' WHERE id = ?")
        .bind(&paused_tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // 4. Untouched runs: awaiting_approval, completed, cancelled, failed
    let run_awaiting = insert_run_with_status(&db, &sess.id, "awaiting_approval", None, &cfg).await;
    let run_completed = insert_run_with_status(&db, &sess.id, "completed", None, &cfg).await;
    let run_cancelled = insert_run_with_status(&db, &sess.id, "cancelled", None, &cfg).await;
    let run_failed = insert_run_with_status(&db, &sess.id, "failed", Some("Old error"), &cfg).await;

    let summary = reconcile_interrupted_teamwork_runs(&db, None).await.unwrap();
    // running + synthesizing = 2 runs reconciled; paused_stray does not count as run_reconciled
    assert_eq!(summary.runs_reconciled, 2);
    // T3 in run_running + T1 in run_paused_stray = 2 tasks reset
    assert_eq!(summary.tasks_reset, 2);

    // Check running -> paused and task preservation
    let r_running = get_teamwork_run(&db, &run_running).await.unwrap();
    assert_eq!(r_running.status, "paused");
    assert!(r_running
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Interrupted by app close or restart"));
    let t_after = list_teamwork_tasks(&db, &run_running).await.unwrap();
    assert_eq!(t_after[0].status, "completed");
    assert_eq!(t_after[1].status, "skipped");
    assert_eq!(t_after[2].status, "pending");
    assert_eq!(t_after[2].retry_count, 2, "must not burn retry_count");
    assert_eq!(
        t_after[2].worktree_branch.as_deref(),
        Some("helix-tw-abc-T3"),
        "must preserve worktree_branch"
    );
    assert_eq!(
        t_after[2].worker_session_id.as_deref(),
        Some(worker_sess.id.as_str()),
        "must preserve worker_session_id"
    );
    assert!(
        t_after[2].remote_task_id.is_none(),
        "must clear stale remote_task_id"
    );
    assert_eq!(t_after[3].status, "pending");
    assert_eq!(t_after[4].status, "rework");
    assert_eq!(t_after[4].rework_feedback.as_deref(), Some("Fix lint"));

    let running_notes = list_teamwork_notes(&db, &run_running).await.unwrap();
    assert_eq!(running_notes.len(), 1);
    assert!(running_notes[0].content.contains("T3"));

    // Check synthesizing -> paused
    let r_synth = get_teamwork_run(&db, &run_synth).await.unwrap();
    assert_eq!(r_synth.status, "paused");
    assert!(r_synth
        .error
        .as_deref()
        .unwrap_or("")
        .contains("final synthesis"));
    let synth_after = list_teamwork_tasks(&db, &run_synth).await.unwrap();
    assert_eq!(synth_after[0].status, "completed");
    assert_eq!(synth_after[1].status, "skipped");

    // Check paused with stray in_progress task
    let r_paused = get_teamwork_run(&db, &run_paused_stray).await.unwrap();
    assert_eq!(r_paused.status, "paused");
    let paused_after = list_teamwork_tasks(&db, &run_paused_stray).await.unwrap();
    assert_eq!(paused_after[0].status, "pending");
    assert!(paused_after[0].remote_task_id.is_none());
    let paused_notes = list_teamwork_notes(&db, &run_paused_stray).await.unwrap();
    assert_eq!(paused_notes.len(), 1);
    assert!(paused_notes[0].content.contains("T1"));

    // Check untouched runs
    assert_eq!(
        get_teamwork_run(&db, &run_awaiting).await.unwrap().status,
        "awaiting_approval"
    );
    assert_eq!(
        get_teamwork_run(&db, &run_completed).await.unwrap().status,
        "completed"
    );
    assert_eq!(
        get_teamwork_run(&db, &run_cancelled).await.unwrap().status,
        "cancelled"
    );
    let r_failed = get_teamwork_run(&db, &run_failed).await.unwrap();
    assert_eq!(r_failed.status, "failed");
    assert_eq!(r_failed.error.as_deref(), Some("Old error"));
    assert!(list_teamwork_notes(&db, &run_awaiting)
        .await
        .unwrap()
        .is_empty());
    assert!(list_teamwork_notes(&db, &run_completed)
        .await
        .unwrap()
        .is_empty());
    assert!(list_teamwork_notes(&db, &run_cancelled)
        .await
        .unwrap()
        .is_empty());
    assert!(list_teamwork_notes(&db, &run_failed)
        .await
        .unwrap()
        .is_empty());
}

// ---------------------------------------------------------------------------
// 2. Deadlock prevention: orphaned in_progress tasks & select_ready_tasks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn reconcile_unblocks_select_ready_tasks_deadlock() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Deadlock Check".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.max_parallel_workers = 1;

    let run_id = insert_run_with_status(&db, &sess.id, "running", None, &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            task_input("T1", "Orphaned worker", "implementer", vec![]),
            task_input("T2", "Waiting worker", "implementer", vec![]),
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Before reconciliation: max_parallel = 1 slot is consumed by orphaned T1 -> deadlocked
    let before = list_teamwork_tasks(&db, &run_id).await.unwrap();
    assert!(
        select_ready_tasks(&before, 1).is_empty(),
        "orphaned in_progress task should saturate max_parallel=1 before reconciliation"
    );

    reconcile_interrupted_teamwork_runs(&db, None).await.unwrap();

    // After reconciliation: T1 is reset to pending so select_ready_tasks can schedule again
    let after = list_teamwork_tasks(&db, &run_id).await.unwrap();
    let ready = select_ready_tasks(&after, 1);
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].task_key, "T1");
}

// ---------------------------------------------------------------------------
// 3. resume_teamwork_run idempotency & terminal state rejection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resume_teamwork_run_is_idempotent_when_active_and_rejects_terminal() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Idempotency Test".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.roles = helix_core::teamwork::default_team_roles(None);
    let acp = Arc::new(AcpSessionManager::default());

    // Terminal statuses must be rejected
    let run_completed = insert_run_with_status(&db, &sess.id, "completed", None, &cfg).await;
    let err_completed = resume_teamwork_run(None, db.clone(), acp.clone(), run_completed)
        .await
        .unwrap_err();
    assert!(err_completed.contains("cannot be resumed"));

    let run_cancelled = insert_run_with_status(&db, &sess.id, "cancelled", None, &cfg).await;
    let err_cancelled = resume_teamwork_run(None, db.clone(), acp.clone(), run_cancelled)
        .await
        .unwrap_err();
    assert!(err_cancelled.contains("cannot be resumed"));

    // Active notifier in memory -> idempotent no-op
    let run_active = insert_run_with_status(&db, &sess.id, "running", None, &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_active.clone(),
        vec![task_input("T1", "Active task", "implementer", vec![])],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let existing_notify = Arc::new(tokio::sync::Notify::new());
    acp.teamwork_run_notifiers
        .lock()
        .await
        .insert(run_active.clone(), existing_notify.clone());

    let res = resume_teamwork_run(None, db.clone(), acp.clone(), run_active.clone())
        .await
        .unwrap();
    assert_eq!(res.id, run_active);
    assert_eq!(res.status, "running");

    // Must not reset the genuinely active in_progress task or post a duplicate resume note
    let tasks_after = list_teamwork_tasks(&db, &run_active).await.unwrap();
    assert_eq!(tasks_after[0].status, "in_progress");
    assert!(list_teamwork_notes(&db, &run_active)
        .await
        .unwrap()
        .is_empty());
    let stored_notify = acp
        .teamwork_run_notifiers
        .lock()
        .await
        .get(&run_active)
        .cloned()
        .unwrap();
    assert!(
        Arc::ptr_eq(&existing_notify, &stored_notify),
        "must preserve the existing notifier instance"
    );

    // Active cancel token alone -> also idempotent no-op
    let run_cancel_active = insert_run_with_status(&db, &sess.id, "paused", None, &cfg).await;
    let (tx, _rx) = tokio::sync::watch::channel(false);
    acp.teamwork_cancel_tokens
        .lock()
        .await
        .insert(run_cancel_active.clone(), tx);

    let res2 = resume_teamwork_run(None, db.clone(), acp.clone(), run_cancel_active.clone())
        .await
        .unwrap();
    assert_eq!(res2.status, "paused");
    assert!(list_teamwork_notes(&db, &run_cancel_active)
        .await
        .unwrap()
        .is_empty());
}

// ---------------------------------------------------------------------------
// 4. Resuming orphaned running, paused, failed, and synthesizing runs
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resume_synthesizing_and_paused_all_done_runs_completes_cleanly() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Synth Resume".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.roles = helix_core::teamwork::default_team_roles(None);
    let acp = Arc::new(AcpSessionManager::default());

    // Direct resume of a synthesizing run (even without prior boot reconciliation)
    let run_synth = insert_run_with_status(&db, &sess.id, "synthesizing", None, &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_synth.clone(),
        vec![
            task_input("T1", "Implemented", "implementer", vec![]),
            task_input("T2", "Skipped", "tester", vec!["T1"]),
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', result_summary = 'All good' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'skipped' WHERE id = ?")
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let resumed = resume_teamwork_run(Some(sink), db.clone(), acp.clone(), run_synth.clone())
        .await
        .unwrap();
    assert_eq!(resumed.status, "running");
    assert!(resumed.error.is_none());

    // Wait for background DAG loop -> run_final_synthesis -> completed
    let mut final_status = String::new();
    for _ in 0..40 {
        let r = get_teamwork_run(&db, &run_synth).await.unwrap();
        final_status = r.status;
        if final_status == "completed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        final_status, "completed",
        "resuming a synthesizing run with all tasks done should finish synthesis and complete"
    );

    // Notifier and cancel token should be released after completion
    assert!(!acp
        .teamwork_run_notifiers
        .lock()
        .await
        .contains_key(&run_synth));
    assert!(!acp
        .teamwork_cancel_tokens
        .lock()
        .await
        .contains_key(&run_synth));
}

#[tokio::test]
async fn resume_orphaned_running_run_resets_in_progress_and_restores_planner_binding() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Orphan Running Resume".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.roles = helix_core::teamwork::default_team_roles(None);
    let acp = Arc::new(AcpSessionManager::default());

    let run_id = insert_run_with_status(&db, &sess.id, "running", None, &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            task_input("T1", "Orphaned task", "implementer", vec![]),
            task_input("T2", "Downstream", "tester", vec!["T1"]),
        ],
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', retry_count = 1, remote_task_id = 'stale-remote' WHERE id = ?",
    )
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let resumed = resume_teamwork_run(Some(sink), db.clone(), acp.clone(), run_id.clone())
        .await
        .unwrap();
    assert_eq!(resumed.status, "running");
    assert!(resumed.error.is_none());

    // Immediately verify planner session binding was restored
    let binding = acp.teamwork_session_bindings.lock().await.get(&sess.id).cloned();
    assert!(
        matches!(binding, Some(TeamworkSessionBinding::Planner { run_id: ref rid }) if rid == &run_id),
        "resume_teamwork_run must restore Planner binding on parent session"
    );

    // Verify synchronous task-updated event reset T1 to pending with preserved retry_count and cleared remote_task_id
    let task_events = rec.events_of("teamwork:task_updated");
    let reset_event = task_events
        .iter()
        .find(|ev| ev["task_key"] == "T1" && ev["status"] == "pending")
        .expect("should emit teamwork:task_updated resetting T1 to pending");
    assert_eq!(reset_event["retry_count"], 1);
    assert!(reset_event["remote_task_id"].is_null());

    // Cancel background loop cleanly so test exits promptly
    if let Some(tx) = acp.teamwork_cancel_tokens.lock().await.get(&run_id) {
        let _ = tx.send(true);
    }
    if let Some(n) = acp.teamwork_run_notifiers.lock().await.get(&run_id) {
        n.notify_waiters();
    }
}

#[tokio::test]
async fn resume_failed_run_resets_failed_and_blocked_tasks_and_clears_error() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Failed Resume".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.roles = helix_core::teamwork::default_team_roles(None);
    let acp = Arc::new(AcpSessionManager::default());

    let run_id =
        insert_run_with_status(&db, &sess.id, "failed", Some("Worker crashed earlier"), &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            task_input("T1", "Completed step", "implementer", vec![]),
            task_input("T2", "Failed step", "implementer", vec!["T1"]),
            task_input("T3", "Blocked step", "tester", vec!["T2"]),
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'failed', retry_count = 3, remote_task_id = 'rem-2' WHERE id = ?",
    )
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'blocked', retry_count = 2, remote_task_id = 'rem-3' WHERE id = ?",
    )
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let resumed = resume_teamwork_run(Some(sink), db.clone(), acp.clone(), run_id.clone())
        .await
        .unwrap();
    assert_eq!(resumed.status, "running");
    assert!(resumed.error.is_none());

    let task_events = rec.events_of("teamwork:task_updated");
    let t2_reset = task_events
        .iter()
        .find(|ev| ev["task_key"] == "T2" && ev["status"] == "pending")
        .expect("T2 (failed) should be reset to pending");
    assert_eq!(t2_reset["retry_count"], 0);
    assert!(t2_reset["remote_task_id"].is_null());

    let t3_reset = task_events
        .iter()
        .find(|ev| ev["task_key"] == "T3" && ev["status"] == "pending")
        .expect("T3 (blocked) should be reset to pending");
    assert_eq!(t3_reset["retry_count"], 0);
    assert!(t3_reset["remote_task_id"].is_null());

    // T1 (completed) should remain completed
    let tasks_now = list_teamwork_tasks(&db, &run_id).await.unwrap();
    assert_eq!(tasks_now[0].status, "completed");

    if let Some(tx) = acp.teamwork_cancel_tokens.lock().await.get(&run_id) {
        let _ = tx.send(true);
    }
    if let Some(n) = acp.teamwork_run_notifiers.lock().await.get(&run_id) {
        n.notify_waiters();
    }
}

#[tokio::test]
async fn resume_paused_zero_tasks_reenters_planning_and_rejects_incompatible_agent() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Paused Zero Tasks".into(), None)
        .await
        .unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    // 1. Incompatible hermes-gateway agent -> rejected cleanly without leaking active-run guards
    let hermes_agent = helix_core::service::create_agent_connection(
        &db,
        "Hermes".into(),
        "hermes-gateway".into(),
        "{}".into(),
        None,
    )
    .await
    .unwrap();
    let mut bad_cfg = TeamworkRunConfig::default();
    bad_cfg.roles = helix_core::teamwork::default_team_roles(Some(hermes_agent.id));
    let bad_run_id = insert_run_with_status(
        &db,
        &sess.id,
        "paused",
        Some("Interrupted while planning"),
        &bad_cfg,
    )
    .await;

    let err = resume_teamwork_run(None, db.clone(), acp.clone(), bad_run_id.clone())
        .await
        .unwrap_err();
    assert!(
        err.contains("Hermes"),
        "expected hermes-gateway validation error, got: {}",
        err
    );
    assert!(!acp
        .teamwork_run_notifiers
        .lock()
        .await
        .contains_key(&bad_run_id));
    assert!(!acp
        .teamwork_cancel_tokens
        .lock()
        .await
        .contains_key(&bad_run_id));

    // 2. Valid paused 0-task run -> re-enters planning, clears error, restores Planner binding
    let good_cfg = TeamworkRunConfig::default();
    let good_run_id = insert_run_with_status(
        &db,
        &sess.id,
        "paused",
        Some("Interrupted while planning"),
        &good_cfg,
    )
    .await;
    let resumed = resume_teamwork_run(None, db.clone(), acp.clone(), good_run_id.clone())
        .await
        .unwrap();
    assert_eq!(resumed.status, "planning");
    assert!(resumed.error.is_none());

    let binding = acp.teamwork_session_bindings.lock().await.get(&sess.id).cloned();
    assert!(
        matches!(binding, Some(TeamworkSessionBinding::Planner { run_id: ref rid }) if rid == &good_run_id)
    );
    let notes = list_teamwork_notes(&db, &good_run_id).await.unwrap();
    assert!(notes
        .iter()
        .any(|n| n.content.contains("Resumed teamwork planning")));

    if let Some(tx) = acp.teamwork_cancel_tokens.lock().await.get(&good_run_id) {
        let _ = tx.send(true);
    }
}

#[tokio::test]
async fn approve_teamwork_run_delegates_paused_runs_to_resume() {
    let db = init_memory_db().await.unwrap();
    let sess = create_session(&db, None, "Approve Paused".into(), None)
        .await
        .unwrap();
    let mut cfg = TeamworkRunConfig::default();
    cfg.roles = helix_core::teamwork::default_team_roles(None);
    let acp = Arc::new(AcpSessionManager::default());

    let run_id = insert_run_with_status(
        &db,
        &sess.id,
        "paused",
        Some("Interrupted during final synthesis"),
        &cfg,
    )
    .await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![task_input("T1", "Done", "implementer", vec![])],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let approved = approve_teamwork_run(None, db.clone(), acp.clone(), run_id.clone())
        .await
        .unwrap();
    assert_eq!(approved.status, "running");
    assert!(approved.error.is_none());

    let mut final_status = String::new();
    for _ in 0..40 {
        let r = get_teamwork_run(&db, &run_id).await.unwrap();
        final_status = r.status;
        if final_status == "completed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(final_status, "completed");
}

// ---------------------------------------------------------------------------
// 5. Worktree branch reuse & collision recovery on resumed tasks
// ---------------------------------------------------------------------------

#[test]
fn create_or_reuse_git_worktree_handles_reuse_reattach_and_collision() {
    let repo = init_temp_git_repo("wt-cases");
    let repo_str = repo.to_string_lossy().to_string();

    // Case A: Existing valid worktree dir — reuse it directly and preserve partial edits
    let branch_a = "helix-tw-run1-T1";
    let (wt_path_a1, wt_branch_a1) = create_or_reuse_git_worktree(&repo_str, branch_a).unwrap();
    assert_eq!(wt_branch_a1, branch_a);
    let wip_file = Path::new(&wt_path_a1).join("wip.txt");
    std::fs::write(&wip_file, "in-progress work before crash").unwrap();

    let (wt_path_a2, wt_branch_a2) = create_or_reuse_git_worktree(&repo_str, branch_a).unwrap();
    assert_eq!(wt_path_a2, wt_path_a1);
    assert_eq!(wt_branch_a2, branch_a);
    assert_eq!(
        std::fs::read_to_string(&wip_file).unwrap(),
        "in-progress work before crash"
    );

    // Case B: Branch exists in git, but worktree dir was deleted after crash — re-attach without `-b`
    let branch_b = "helix-tw-run1-T2";
    let (wt_path_b1, wt_branch_b1) = create_or_reuse_git_worktree(&repo_str, branch_b).unwrap();
    assert_eq!(wt_branch_b1, branch_b);
    let committed_file = Path::new(&wt_path_b1).join("progress.txt");
    std::fs::write(&committed_file, "committed before crash").unwrap();
    run_git(Path::new(&wt_path_b1), &["add", "progress.txt"]);
    run_git(Path::new(&wt_path_b1), &["commit", "-m", "checkpoint"]);

    // Simulate deleted worktree directory while git branch still exists
    std::fs::remove_dir_all(&wt_path_b1).unwrap();
    assert!(!Path::new(&wt_path_b1).exists());

    let (wt_path_b2, wt_branch_b2) = create_or_reuse_git_worktree(&repo_str, branch_b).unwrap();
    assert_eq!(wt_path_b2, wt_path_b1);
    assert_eq!(wt_branch_b2, branch_b);
    assert_eq!(
        std::fs::read_to_string(Path::new(&wt_path_b2).join("progress.txt")).unwrap(),
        "committed before crash"
    );

    // Case C: Non-worktree directory collision at target path — falls back to unique suffixed branch
    let branch_c = "helix-tw-run1-T3";
    let colliding_dir = repo.join(".helix-worktrees").join(branch_c);
    std::fs::create_dir_all(&colliding_dir).unwrap();
    std::fs::write(colliding_dir.join("junk.txt"), "not a git worktree").unwrap();

    let (wt_path_c, wt_branch_c) = create_or_reuse_git_worktree(&repo_str, branch_c).unwrap();
    assert_ne!(wt_path_c, colliding_dir.to_string_lossy());
    assert!(
        wt_branch_c.starts_with("helix-tw-run1-T3-r"),
        "expected suffixed fallback branch, got {}",
        wt_branch_c
    );
    assert!(Path::new(&wt_path_c).join(".git").exists());

    let _ = std::fs::remove_dir_all(&repo);
}

#[tokio::test]
async fn create_or_reuse_session_worktree_persists_reused_branch_on_session() {
    let repo = init_temp_git_repo("session-wt");
    let repo_str = repo.to_string_lossy().to_string();

    let db = init_memory_db().await.unwrap();
    let project = create_project(
        &db,
        "WT Project".into(),
        String::new(),
        String::new(),
        repo_str,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess1 = create_session(&db, Some(project.id.clone()), "Worker 1".into(), None)
        .await
        .unwrap();
    let sess2 = create_session(&db, Some(project.id.clone()), "Worker 2".into(), None)
        .await
        .unwrap();
    let acp = AcpSessionManager::default();

    let branch = "helix-tw-sess-T1".to_string();
    let updated1 = create_or_reuse_session_worktree(&db, &acp, sess1.id, Some(branch.clone()))
        .await
        .unwrap();
    assert_eq!(updated1.worktree_branch.as_deref(), Some(branch.as_str()));
    assert!(updated1.worktree_path.is_some());

    // Resumed worker session targeting the same task branch reuses the exact same worktree
    let updated2 = create_or_reuse_session_worktree(&db, &acp, sess2.id, Some(branch.clone()))
        .await
        .unwrap();
    assert_eq!(updated2.worktree_branch, updated1.worktree_branch);
    assert_eq!(updated2.worktree_path, updated1.worktree_path);

    let _ = std::fs::remove_dir_all(&repo);
}
