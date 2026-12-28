use std::path::PathBuf;
use std::process::Command;

use chrono::Utc;
use helix_core::activity::get_project_activity_summary;
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{
    create_queued_task, get_queued_task, prepare_task_worktree,
    reconcile_merged_needs_review_tasks, CreateQueuedTaskInput, TASK_STATUS_CANCELLED,
    TASK_STATUS_DONE, TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_RUNNING,
};
use sqlx::query;
use uuid::Uuid;

struct TempRepoGuard(PathBuf);
impl Drop for TempRepoGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn git(dir: &str, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("git command should execute");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: stdout={} stderr={}",
        args,
        dir,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_temp_git_repo() -> (TempRepoGuard, String, String) {
    let dir = std::env::temp_dir().join(format!("helix-tq-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let repo_dir = dir.to_string_lossy().to_string();
    git(&repo_dir, &["init", "-b", "main"]);
    git(&repo_dir, &["config", "user.email", "test@helix.local"]);
    git(&repo_dir, &["config", "user.name", "Helix Test"]);
    git(&repo_dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("README.md"), "# initial\n").unwrap();
    git(&repo_dir, &["add", "-A"]);
    git(&repo_dir, &["commit", "-m", "initial commit"]);
    let head = git(&repo_dir, &["rev-parse", "HEAD"]);
    (TempRepoGuard(dir), repo_dir, head)
}

#[tokio::test]
async fn delete_session_cancels_linked_running_queued_task_and_teamwork_run() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "Test project".to_string(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "[Task] #58: Tab overflow".to_string(),
        None,
    )
    .await
    .unwrap();

    let now = Utc::now();
    let run_id = "tw-run-58".to_string();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind("Fix tab overflow")
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "#58: Tab overflow".to_string(),
            description: String::new(),
            prompt: "Fix tab overflow".to_string(),
            priority: 1,
            execution_mode: "teamwork".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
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

    query(
        "UPDATE queued_tasks
         SET status = ?, session_id = ?, teamwork_run_id = ?, started_at = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(&session.id)
    .bind(&run_id)
    .bind(&now)
    .bind(&now)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    // Sanity check: project shows 1 running task before deleting the session.
    let before_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(before_summary.running_tasks_count, 1);

    // Delete the session — linked running task must be cancelled instead of orphaned in `running`.
    service::delete_session_with_events(&db, &acp, None, session.id.clone())
        .await
        .unwrap();

    let updated = get_queued_task(&db, &task.id).await.unwrap();
    assert_eq!(updated.status, TASK_STATUS_CANCELLED);
    assert!(updated.session_id.is_none());
    assert!(updated.teamwork_run_id.is_none());
    assert!(
        updated
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Linked session was deleted"),
        "expected cancellation reason, got {:?}",
        updated.error
    );

    let after_summary = get_project_activity_summary(&db, &acp, &project.id)
        .await
        .unwrap();
    assert_eq!(after_summary.running_tasks_count, 0);
}

#[tokio::test]
async fn reconcile_merged_needs_review_tasks_marks_merged_branch_done_and_cleans_worktree() {
    let (_tmp, repo_dir, base_commit) = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "Test repo".to_string(),
        String::new(),
        repo_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "#57: Teamwork queued tasks".to_string(),
            description: String::new(),
            prompt: "Keep running until finished".to_string(),
            priority: 0,
            execution_mode: "teamwork".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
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

    let (wt_path, wt_branch) = prepare_task_worktree(&repo_dir, &task.id, &task.title).unwrap();
    std::fs::write(
        std::path::Path::new(&wt_path).join("fix.txt"),
        "fix for #57\n",
    )
    .unwrap();
    git(&wt_path, &["add", "-A"]);
    git(&wt_path, &["commit", "-m", "fix: #57"]);

    query(
        "UPDATE queued_tasks
         SET status = ?, worktree_path = ?, worktree_branch = ?, worktree_base_commit = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&base_commit)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    // Before merge: task must stay in needs_review.
    let before = reconcile_merged_needs_review_tasks(&db, None, Some(&project.id))
        .await
        .unwrap();
    assert_eq!(before, 0);
    assert_eq!(
        get_queued_task(&db, &task.id).await.unwrap().status,
        TASK_STATUS_NEEDS_REVIEW
    );

    // Manually fast-forward merge into main (same workflow as merging from the chat session).
    git(&repo_dir, &["merge", "--ff-only", &wt_branch]);

    // After merge: reconcile should mark task done and safely remove the worktree.
    let after = reconcile_merged_needs_review_tasks(&db, None, Some(&project.id))
        .await
        .unwrap();
    assert_eq!(after, 1);

    let updated = get_queued_task(&db, &task.id).await.unwrap();
    assert_eq!(updated.status, TASK_STATUS_DONE);
    assert!(updated.worktree_path.is_none());
    assert!(!std::path::Path::new(&wt_path).exists());
}

#[tokio::test]
async fn reconcile_merged_needs_review_tasks_skips_zero_commit_and_dirty_worktrees() {
    let (_tmp, repo_dir, base_commit) = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "Test repo".to_string(),
        String::new(),
        repo_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Task 1: zero commits (branch tip == base_commit) must NOT auto-complete.
    let task_zero = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "No-op task".to_string(),
            description: String::new(),
            prompt: "Inspect repo".to_string(),
            priority: 0,
            execution_mode: "prompt".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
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

    let (wt_zero, br_zero) =
        prepare_task_worktree(&repo_dir, &task_zero.id, &task_zero.title).unwrap();
    query(
        "UPDATE queued_tasks
         SET status = ?, worktree_path = ?, worktree_branch = ?, worktree_base_commit = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&wt_zero)
    .bind(&br_zero)
    .bind(&base_commit)
    .bind(&task_zero.id)
    .execute(&db)
    .await
    .unwrap();

    // Task 2: merged commit, but has uncommitted dirty file in worktree -> must NOT auto-complete.
    let task_dirty = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Dirty worktree task".to_string(),
            description: String::new(),
            prompt: "Add feature".to_string(),
            priority: 0,
            execution_mode: "prompt".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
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

    let (wt_dirty, br_dirty) =
        prepare_task_worktree(&repo_dir, &task_dirty.id, &task_dirty.title).unwrap();
    std::fs::write(
        std::path::Path::new(&wt_dirty).join("committed.txt"),
        "committed\n",
    )
    .unwrap();
    git(&wt_dirty, &["add", "-A"]);
    git(&wt_dirty, &["commit", "-m", "committed change"]);
    git(&repo_dir, &["merge", "--ff-only", &br_dirty]);
    // Leave an uncommitted untracked file in the worktree
    std::fs::write(
        std::path::Path::new(&wt_dirty).join("uncommitted.txt"),
        "wip\n",
    )
    .unwrap();

    query(
        "UPDATE queued_tasks
         SET status = ?, worktree_path = ?, worktree_branch = ?, worktree_base_commit = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&wt_dirty)
    .bind(&br_dirty)
    .bind(&base_commit)
    .bind(&task_dirty.id)
    .execute(&db)
    .await
    .unwrap();

    let reconciled = reconcile_merged_needs_review_tasks(&db, None, Some(&project.id))
        .await
        .unwrap();
    assert_eq!(reconciled, 0);
    assert_eq!(
        get_queued_task(&db, &task_zero.id).await.unwrap().status,
        TASK_STATUS_NEEDS_REVIEW
    );
    assert_eq!(
        get_queued_task(&db, &task_dirty.id).await.unwrap().status,
        TASK_STATUS_NEEDS_REVIEW
    );
}
