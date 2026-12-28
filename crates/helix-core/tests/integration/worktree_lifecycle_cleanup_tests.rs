use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session, delete_session, get_session, AcpSessionManager};
use helix_core::task_queue::{
    approve_queued_task, cancel_queued_task, create_queued_task, CreateQueuedTaskInput,
};
use helix_core::teamwork::engine::{
    auto_merge_upstream_worktrees_for_task, merge_teamwork_task_worktree,
};
use helix_core::teamwork::{upsert_teamwork_tasks, TeamworkRunConfig, UpsertTeamworkTaskInput};
use helix_core::worktree::{
    cleanup_worktree_if_safe, resolve_main_repo_root_from_worktree, SafeWorktreeCleanupOutcome,
};

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("failed to run git {:?}: {}", args, e));
    assert!(
        out.status.success(),
        "git {:?} failed in {:?}:\nstdout: {}\nstderr: {}",
        args,
        dir,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn branch_exists(dir: &Path, branch: &str) -> bool {
    Command::new("git")
        .current_dir(dir)
        .args(["rev-parse", "--verify", &format!("refs/heads/{}", branch)])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn init_temp_git_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-wt-clean-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    run_git(&dir, &["init"]);
    run_git(&dir, &["config", "user.email", "test@example.com"]);
    run_git(&dir, &["config", "user.name", "Test User"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("README.md"), "base\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

fn add_worktree(repo_dir: &Path, branch: &str) -> PathBuf {
    let wt_dir = repo_dir.join(".helix-worktrees").join(branch);
    std::fs::create_dir_all(wt_dir.parent().unwrap()).unwrap();
    run_git(
        repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );
    wt_dir
}

#[test]
fn cleanup_worktree_if_safe_guards_dirty_unmerged_and_main_repo() {
    let repo_dir = init_temp_git_repo();
    let repo_str = repo_dir.to_string_lossy().to_string();

    // Refuses to remove the main repository directory itself.
    let main_outcome = cleanup_worktree_if_safe(&repo_str, &repo_str, None, true, true).unwrap();
    assert_eq!(main_outcome, SafeWorktreeCleanupOutcome::SkippedMainRepo);

    // 1. Dirty worktree -> SkippedDirty
    let dirty_branch = "wt-dirty";
    let dirty_wt = add_worktree(&repo_dir, dirty_branch);
    std::fs::write(dirty_wt.join("uncommitted.txt"), "wip\n").unwrap();
    let dirty_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &dirty_wt.to_string_lossy(),
        Some(dirty_branch),
        true,
        true,
    )
    .unwrap();
    assert_eq!(dirty_outcome, SafeWorktreeCleanupOutcome::SkippedDirty);
    assert!(dirty_wt.exists());
    assert!(branch_exists(&repo_dir, dirty_branch));

    // 2. Clean but unmerged worktree -> SkippedUnmerged
    let unmerged_branch = "wt-unmerged";
    let unmerged_wt = add_worktree(&repo_dir, unmerged_branch);
    std::fs::write(unmerged_wt.join("feature.txt"), "feature\n").unwrap();
    run_git(&unmerged_wt, &["add", "."]);
    run_git(&unmerged_wt, &["commit", "-m", "unmerged feature"]);
    let unmerged_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &unmerged_wt.to_string_lossy(),
        Some(unmerged_branch),
        true,
        true,
    )
    .unwrap();
    assert_eq!(unmerged_outcome, SafeWorktreeCleanupOutcome::SkippedUnmerged);
    assert!(unmerged_wt.exists());
    assert!(branch_exists(&repo_dir, unmerged_branch));

    // 3. After merging the branch into HEAD -> Removed + branch deleted
    run_git(&repo_dir, &["merge", "--no-ff", unmerged_branch, "-m", "merge feature"]);
    let resolved_root =
        resolve_main_repo_root_from_worktree(&unmerged_wt.to_string_lossy()).unwrap();
    assert_eq!(
        std::fs::canonicalize(&resolved_root).unwrap(),
        std::fs::canonicalize(&repo_dir).unwrap()
    );
    let merged_outcome = cleanup_worktree_if_safe(
        &repo_str,
        &unmerged_wt.to_string_lossy(),
        Some(unmerged_branch),
        true,
        true,
    )
    .unwrap();
    assert_eq!(
        merged_outcome,
        SafeWorktreeCleanupOutcome::Removed {
            branch_deleted: true
        }
    );
    assert!(!unmerged_wt.exists());
    assert!(!branch_exists(&repo_dir, unmerged_branch));

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn delete_session_cleans_clean_merged_worktree_and_preserves_dirty_or_unmerged() {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Cleanup Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Session 1: clean, zero-commit (already ancestor of HEAD) worktree -> should be removed
    let clean_branch = "helix-clean-sess";
    let clean_wt = add_worktree(&repo_dir, clean_branch);
    let s_clean = create_session(&db, Some(proj.id.clone()), "Clean".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(clean_wt.to_string_lossy().to_string())
        .bind(clean_branch)
        .bind(&s_clean.id)
        .execute(&db)
        .await
        .unwrap();

    delete_session(&db, &acp, s_clean.id.clone()).await.unwrap();
    assert!(!clean_wt.exists(), "clean merged session worktree should be removed");
    assert!(!branch_exists(&repo_dir, clean_branch));

    // Session 2: unmerged commit worktree -> should be preserved
    let unmerged_branch = "helix-unmerged-sess";
    let unmerged_wt = add_worktree(&repo_dir, unmerged_branch);
    std::fs::write(unmerged_wt.join("wip.rs"), "pub fn wip() {}\n").unwrap();
    run_git(&unmerged_wt, &["add", "."]);
    run_git(&unmerged_wt, &["commit", "-m", "unmerged work"]);
    let s_unmerged = create_session(&db, Some(proj.id.clone()), "Unmerged".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(unmerged_wt.to_string_lossy().to_string())
        .bind(unmerged_branch)
        .bind(&s_unmerged.id)
        .execute(&db)
        .await
        .unwrap();

    delete_session(&db, &acp, s_unmerged.id.clone())
        .await
        .unwrap();
    assert!(
        unmerged_wt.exists(),
        "unmerged session worktree must be preserved"
    );
    assert!(branch_exists(&repo_dir, unmerged_branch));

    // Session 3: parent session with child session that has a clean merged worktree
    let child_branch = "helix-child-sess";
    let child_wt = add_worktree(&repo_dir, child_branch);
    let s_parent = create_session(&db, Some(proj.id.clone()), "Parent".into(), None)
        .await
        .unwrap();
    let s_child = create_session(&db, Some(proj.id.clone()), "Child".into(), None)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE sessions SET parent_session_id = ?, worktree_path = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&s_parent.id)
    .bind(child_wt.to_string_lossy().to_string())
    .bind(child_branch)
    .bind(&s_child.id)
    .execute(&db)
    .await
    .unwrap();

    delete_session(&db, &acp, s_parent.id.clone())
        .await
        .unwrap();
    assert!(
        !child_wt.exists(),
        "clean merged child session worktree should be removed when parent is deleted"
    );
    assert!(!branch_exists(&repo_dir, child_branch));

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn teamwork_auto_merge_and_manual_merge_remove_worktrees() {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "TW Cleanup".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id.clone()), "Parent".into(), None)
        .await
        .unwrap();
    let worker1 = create_session(&db, Some(proj.id.clone()), "Worker T1".into(), None)
        .await
        .unwrap();
    let worker2 = create_session(&db, Some(proj.id.clone()), "Worker T2".into(), None)
        .await
        .unwrap();

    let branch1 = "helix-tw-clean-t1";
    let wt1 = add_worktree(&repo_dir, branch1);
    std::fs::write(wt1.join("t1.txt"), "from t1\n").unwrap();
    run_git(&wt1, &["add", "."]);
    run_git(&wt1, &["commit", "-m", "t1 commit"]);

    let branch2 = "helix-tw-clean-t2";
    let wt2 = add_worktree(&repo_dir, branch2);
    std::fs::write(wt2.join("t2.txt"), "from t2\n").unwrap();
    run_git(&wt2, &["add", "."]);
    run_git(&wt2, &["commit", "-m", "t2 commit"]);

    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt1.to_string_lossy().to_string())
        .bind(branch1)
        .bind(&worker1.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt2.to_string_lossy().to_string())
        .bind(branch2)
        .bind(&worker2.id)
        .execute(&db)
        .await
        .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Ship', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&parent.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Upstream".into(),
                description: "Build T1".into(),
                assigned_role: "implementer".into(),
                depends_on: vec![],
                agent_connection_id: None,
                acceptance_criteria: String::new(),
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "Build T2".into(),
                assigned_role: "implementer".into(),
                depends_on: vec!["T1".into()],
                agent_connection_id: None,
                acceptance_criteria: String::new(),
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worker_session_id = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&worker1.id)
    .bind(branch1)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worker_session_id = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&worker2.id)
    .bind(branch2)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let run = helix_core::teamwork::get_teamwork_run(&db, &run_id)
        .await
        .unwrap();

    // 1. Auto-merge upstream T1 -> removes wt1, deletes branch1, clears worker1.worktree_path
    let res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &tasks[1])
        .await
        .unwrap();
    assert_eq!(res.merged_task_keys, vec!["T1".to_string()]);
    assert!(repo_dir.join("t1.txt").exists());
    assert!(!wt1.exists(), "auto-merged teamwork worktree should be removed");
    assert!(!branch_exists(&repo_dir, branch1));
    let w1_after = get_session(&db, worker1.id.clone()).await.unwrap();
    assert!(w1_after.worktree_path.is_none());

    // 2. Manual merge T2 -> removes wt2, deletes branch2, clears worker2.worktree_path
    let merged_t2 = merge_teamwork_task_worktree(None, &db, tasks[1].id.clone())
        .await
        .unwrap();
    assert!(merged_t2.worktree_merged);
    assert!(repo_dir.join("t2.txt").exists());
    assert!(!wt2.exists(), "manually merged teamwork worktree should be removed");
    assert!(!branch_exists(&repo_dir, branch2));
    let w2_after = get_session(&db, worker2.id.clone()).await.unwrap();
    assert!(w2_after.worktree_path.is_none());

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn queued_task_approve_and_cancel_clean_up_safe_worktrees() {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Queue Cleanup".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. approve_queued_task(merge_worktree = true) removes worktree, deletes branch, clears worktree_path
    let t_merge = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: proj.id.clone(),
            title: "Merge Task".into(),
            description: String::new(),
            prompt: "Do work".into(),
            priority: 1,
            execution_mode: "prompt".into(),
            agent_connection_id: None,
            config_options_json: "{}".into(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 0,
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
    let br_merge = "helix-task-approve-merge";
    let wt_merge = add_worktree(&repo_dir, br_merge);
    std::fs::write(wt_merge.join("queued.txt"), "done\n").unwrap();
    sqlx::query("UPDATE queued_tasks SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_merge.to_string_lossy().to_string())
        .bind(br_merge)
        .bind(&t_merge.id)
        .execute(&db)
        .await
        .unwrap();

    let approved = approve_queued_task(&db, None, &t_merge.id, true)
        .await
        .unwrap();
    assert!(repo_dir.join("queued.txt").exists());
    assert!(!wt_merge.exists());
    assert!(!branch_exists(&repo_dir, br_merge));
    assert!(approved.worktree_path.is_none());

    // 2. cancel_queued_task cleans a clean zero-commit worktree
    let t_cancel_clean = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: proj.id.clone(),
            title: "Cancel Clean".into(),
            description: String::new(),
            prompt: "Cancelled early".into(),
            priority: 1,
            execution_mode: "prompt".into(),
            agent_connection_id: None,
            config_options_json: "{}".into(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 0,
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
    let br_cancel_clean = "helix-task-cancel-clean";
    let wt_cancel_clean = add_worktree(&repo_dir, br_cancel_clean);
    sqlx::query("UPDATE queued_tasks SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_cancel_clean.to_string_lossy().to_string())
        .bind(br_cancel_clean)
        .bind(&t_cancel_clean.id)
        .execute(&db)
        .await
        .unwrap();

    let cancelled_clean = cancel_queued_task(&db, None, &t_cancel_clean.id)
        .await
        .unwrap();
    assert!(!wt_cancel_clean.exists());
    assert!(!branch_exists(&repo_dir, br_cancel_clean));
    assert!(cancelled_clean.worktree_path.is_none());

    // 3. cancel_queued_task preserves a dirty worktree
    let t_cancel_dirty = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: proj.id.clone(),
            title: "Cancel Dirty".into(),
            description: String::new(),
            prompt: "Had edits".into(),
            priority: 1,
            execution_mode: "prompt".into(),
            agent_connection_id: None,
            config_options_json: "{}".into(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 0,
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
    let br_cancel_dirty = "helix-task-cancel-dirty";
    let wt_cancel_dirty = add_worktree(&repo_dir, br_cancel_dirty);
    std::fs::write(wt_cancel_dirty.join("draft.txt"), "keep me\n").unwrap();
    sqlx::query("UPDATE queued_tasks SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_cancel_dirty.to_string_lossy().to_string())
        .bind(br_cancel_dirty)
        .bind(&t_cancel_dirty.id)
        .execute(&db)
        .await
        .unwrap();

    let cancelled_dirty = cancel_queued_task(&db, None, &t_cancel_dirty.id)
        .await
        .unwrap();
    assert!(wt_cancel_dirty.exists());
    assert!(branch_exists(&repo_dir, br_cancel_dirty));
    assert!(cancelled_dirty.worktree_path.is_some());

    let _ = std::fs::remove_dir_all(&repo_dir);
}
