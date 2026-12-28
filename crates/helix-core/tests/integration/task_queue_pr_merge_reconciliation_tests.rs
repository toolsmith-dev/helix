use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use helix_core::activity::{get_inbox_summary, EVENT_PROJECT_ACTIVITY_UPDATED};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::notifications::EVENT_INBOX_UPDATED;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{
    approve_queued_task, cancel_queued_task, create_queued_task, get_queued_task,
    prepare_task_worktree, process_task_queue_tick, reconcile_merged_needs_review_tasks,
    CreateQueuedTaskInput, TASK_STATUS_CANCELLED, TASK_STATUS_DONE, TASK_STATUS_NEEDS_REVIEW,
};
use serde_json::Value;
use sqlx::query;
use uuid::Uuid;

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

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

/// Sets up a temporary bare remote (`origin`), a primary local clone (`local_dir`),
/// and a secondary clone (`remote_actor_dir`) used to simulate external/PR merges.
fn init_temp_repo_with_remote() -> (TempDirGuard, String, String, String) {
    let root = std::env::temp_dir().join(format!("helix-pr-reconcile-{}", Uuid::new_v4()));
    let bare = root.join("origin.git");
    let local = root.join("local");
    let actor = root.join("actor");
    std::fs::create_dir_all(&bare).unwrap();

    let bare_s = bare.to_string_lossy().to_string();
    let local_s = local.to_string_lossy().to_string();
    let actor_s = actor.to_string_lossy().to_string();
    let root_s = root.to_string_lossy().to_string();

    git(&bare_s, &["init", "--bare", "-b", "main"]);
    git(&root_s, &["clone", &bare_s, &local_s]);
    git(&local_s, &["config", "user.email", "dev@helix.local"]);
    git(&local_s, &["config", "user.name", "Helix Dev"]);
    git(&local_s, &["config", "core.autocrlf", "false"]);
    git(&local_s, &["checkout", "-b", "main"]);
    std::fs::write(local.join("README.md"), "# initial\n").unwrap();
    git(&local_s, &["add", "-A"]);
    git(&local_s, &["commit", "-m", "initial commit"]);
    git(&local_s, &["push", "-u", "origin", "main"]);

    // Point bare HEAD to refs/heads/main so origin/HEAD resolves cleanly on clone/fetch.
    git(&bare_s, &["symbolic-ref", "HEAD", "refs/heads/main"]);

    git(&root_s, &["clone", &bare_s, &actor_s]);
    git(&actor_s, &["config", "user.email", "reviewer@helix.local"]);
    git(&actor_s, &["config", "user.name", "Helix Reviewer"]);
    git(&actor_s, &["config", "core.autocrlf", "false"]);

    let base_commit = git(&local_s, &["rev-parse", "HEAD"]);
    (TempDirGuard(root), local_s, actor_s, base_commit)
}

async fn create_needs_review_task_with_commits(
    db: &helix_core::db::Db,
    project_id: &str,
    repo_dir: &str,
    base_commit: &str,
    title: &str,
    files: &[(&str, &str)],
) -> (String, String, String) {
    let task = create_queued_task(
        db,
        None,
        CreateQueuedTaskInput {
            project_id: project_id.to_string(),
            title: title.to_string(),
            description: String::new(),
            prompt: format!("Implement {}", title),
            priority: 1,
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

    let (wt_path, wt_branch) = prepare_task_worktree(repo_dir, &task.id, &task.title).unwrap();
    for (idx, (filename, contents)) in files.iter().enumerate() {
        std::fs::write(Path::new(&wt_path).join(filename), contents).unwrap();
        git(&wt_path, &["add", "-A"]);
        git(&wt_path, &["commit", "-m", &format!("commit {}: {}", idx + 1, filename)]);
    }

    query(
        "UPDATE queued_tasks
         SET status = ?, worktree_path = ?, worktree_branch = ?, worktree_base_commit = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(base_commit)
    .bind(&task.id)
    .execute(db)
    .await
    .unwrap();

    (task.id, wt_path, wt_branch)
}

#[tokio::test]
async fn reconcile_detects_remote_squash_merge_with_unfetched_main_and_deleted_remote_branch() {
    let (_tmp, local_dir, actor_dir, base_commit) = init_temp_repo_with_remote();
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "Helix Squash".to_string(),
        String::new(),
        String::new(),
        local_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (task_id, wt_path, wt_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Squash feature",
        &[("a.txt", "first change\n"), ("b.txt", "second change\n")],
    )
    .await;

    // Push feature branch to remote (as an agent opening a PR would do).
    git(&wt_path, &["push", "-u", "origin", &wt_branch]);

    // Sanity check: before merge, task must NOT reconcile.
    assert_eq!(
        reconcile_merged_needs_review_tasks(&db, Some(&sink_dyn), Some(&project.id))
            .await
            .unwrap(),
        0
    );

    // Simulate GitHub Squash & Merge on remote + remote branch deletion,
    // WITHOUT fetching or pulling in `local_dir`.
    git(&actor_dir, &["fetch", "origin"]);
    git(&actor_dir, &["checkout", "main"]);
    git(&actor_dir, &["merge", "--squash", &format!("origin/{}", wt_branch)]);
    git(&actor_dir, &["commit", "-m", "Squash PR #42: Squash feature"]);
    git(&actor_dir, &["push", "origin", "main"]);
    git(&actor_dir, &["push", "origin", "--delete", &wt_branch]);

    sink.clear();
    let reconciled = reconcile_merged_needs_review_tasks(&db, Some(&sink_dyn), Some(&project.id))
        .await
        .unwrap();
    assert_eq!(reconciled, 1, "squash-merged remote PR should reconcile to done");

    let updated = get_queued_task(&db, &task_id).await.unwrap();
    assert_eq!(updated.status, TASK_STATUS_DONE);
    assert!(updated.worktree_path.is_none());
    assert!(!Path::new(&wt_path).exists());

    let inbox = get_inbox_summary(&db, &acp).await.unwrap();
    assert!(inbox.action_needed.is_empty());

    let evs = sink.events();
    assert!(evs.iter().any(|(name, _)| name == "task-queue-updated"));
    assert!(evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED));
}

#[tokio::test]
async fn reconcile_detects_remote_rebase_merge_with_unfetched_main() {
    let (_tmp, local_dir, actor_dir, base_commit) = init_temp_repo_with_remote();
    let db = init_memory_db().await.unwrap();

    let project = service::create_project(
        &db,
        "Helix Rebase".to_string(),
        String::new(),
        String::new(),
        local_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (task_id, wt_path, wt_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Rebase feature",
        &[("rebased.txt", "rebased work\n")],
    )
    .await;

    git(&wt_path, &["push", "-u", "origin", &wt_branch]);

    // Advance origin/main first so rebasing produces brand-new commit SHAs.
    git(&actor_dir, &["checkout", "main"]);
    std::fs::write(Path::new(&actor_dir).join("other.txt"), "upstream change\n").unwrap();
    git(&actor_dir, &["add", "-A"]);
    git(&actor_dir, &["commit", "-m", "upstream commit"]);
    git(&actor_dir, &["push", "origin", "main"]);

    // Rebase feature branch onto updated main and fast-forward push to origin/main, then delete remote branch.
    git(&actor_dir, &["fetch", "origin"]);
    git(&actor_dir, &["checkout", "-b", &wt_branch, &format!("origin/{}", wt_branch)]);
    git(&actor_dir, &["rebase", "main"]);
    git(&actor_dir, &["checkout", "main"]);
    git(&actor_dir, &["merge", "--ff-only", &wt_branch]);
    git(&actor_dir, &["push", "origin", "main"]);
    git(&actor_dir, &["push", "origin", "--delete", &wt_branch]);

    let reconciled = reconcile_merged_needs_review_tasks(&db, None, Some(&project.id))
        .await
        .unwrap();
    assert_eq!(reconciled, 1, "rebased remote PR should reconcile to done");

    let updated = get_queued_task(&db, &task_id).await.unwrap();
    assert_eq!(updated.status, TASK_STATUS_DONE);
    assert!(updated.worktree_path.is_none());
    assert!(!Path::new(&wt_path).exists());
}

#[tokio::test]
async fn reconcile_detects_remote_regular_merge_with_unfetched_main() {
    let (_tmp, local_dir, actor_dir, base_commit) = init_temp_repo_with_remote();
    let db = init_memory_db().await.unwrap();

    let project = service::create_project(
        &db,
        "Helix Regular Merge".to_string(),
        String::new(),
        String::new(),
        local_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (task_id, wt_path, wt_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Regular merge feature",
        &[("regular.txt", "regular merge\n")],
    )
    .await;

    git(&wt_path, &["push", "-u", "origin", &wt_branch]);

    git(&actor_dir, &["fetch", "origin"]);
    git(&actor_dir, &["checkout", "main"]);
    git(
        &actor_dir,
        &["merge", "--no-ff", &format!("origin/{}", wt_branch), "-m", "Merge PR #99"],
    );
    git(&actor_dir, &["push", "origin", "main"]);
    git(&actor_dir, &["push", "origin", "--delete", &wt_branch]);

    let reconciled = reconcile_merged_needs_review_tasks(&db, None, Some(&project.id))
        .await
        .unwrap();
    assert_eq!(reconciled, 1, "regular remote merge should reconcile to done");
    assert_eq!(
        get_queued_task(&db, &task_id).await.unwrap().status,
        TASK_STATUS_DONE
    );
}

#[tokio::test]
async fn process_task_queue_tick_emits_project_activity_updated_after_reconciliation() {
    let (_tmp, local_dir, actor_dir, base_commit) = init_temp_repo_with_remote();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "Helix Tick Activity".to_string(),
        String::new(),
        String::new(),
        local_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let (_task_id, wt_path, wt_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Tick activity feature",
        &[("tick.txt", "tick\n")],
    )
    .await;

    git(&wt_path, &["push", "-u", "origin", &wt_branch]);
    git(&actor_dir, &["fetch", "origin"]);
    git(&actor_dir, &["checkout", "main"]);
    git(&actor_dir, &["merge", "--squash", &format!("origin/{}", wt_branch)]);
    git(&actor_dir, &["commit", "-m", "Squash tick"]);
    git(&actor_dir, &["push", "origin", "main"]);

    sink.clear();
    let _ = process_task_queue_tick(
        db.clone(),
        acp.clone(),
        Some(sink_dyn),
        Some(project.id.clone()),
        false,
    )
    .await
    .unwrap();

    let evs = sink.events();
    let activity_ev = evs
        .iter()
        .find(|(name, payload)| {
            name == EVENT_PROJECT_ACTIVITY_UPDATED
                && payload.get("projectId").and_then(Value::as_str) == Some(project.id.as_str())
        })
        .expect("process_task_queue_tick must emit project:activity_updated after reconciliation");
    assert_eq!(
        activity_ev.1.get("needsReviewTasksCount").and_then(Value::as_u64),
        Some(0)
    );
    assert_eq!(
        activity_ev.1.get("needsAttentionCount").and_then(Value::as_u64),
        Some(0)
    );
}

#[tokio::test]
async fn externally_removed_worktree_and_branch_handled_gracefully() {
    let (_tmp, local_dir, _actor_dir, base_commit) = init_temp_repo_with_remote();
    let db = init_memory_db().await.unwrap();

    let project = service::create_project(
        &db,
        "Helix External Removal".to_string(),
        String::new(),
        String::new(),
        local_dir.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Case 1: Worktree directory removed externally, branch still exists with commits.
    let (task1_id, wt1_path, wt1_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Missing dir existing branch",
        &[("c9_1.txt", "committed work\n")],
    )
    .await;
    std::fs::remove_dir_all(&wt1_path).unwrap();
    git(&local_dir, &["worktree", "prune"]);

    let approved1 = approve_queued_task(&db, None, &task1_id, true)
        .await
        .expect("approve_queued_task(merge_worktree=true) should merge branch even if worktree dir was deleted");
    assert_eq!(approved1.status, TASK_STATUS_DONE);
    assert!(approved1.worktree_path.is_none());
    assert!(
        Path::new(&local_dir).join("c9_1.txt").exists(),
        "branch commit must be merged into main"
    );
    let _ = wt1_branch;

    // Case 2: Both worktree directory AND local branch deleted externally -> approve & cancel still succeed cleanly.
    let (task2_id, wt2_path, wt2_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Missing dir and branch approve",
        &[("c9_2.txt", "work\n")],
    )
    .await;
    std::fs::remove_dir_all(&wt2_path).unwrap();
    git(&local_dir, &["worktree", "prune"]);
    git(&local_dir, &["branch", "-D", &wt2_branch]);

    let approved2 = approve_queued_task(&db, None, &task2_id, true)
        .await
        .expect("approve_queued_task should gracefully mark done when worktree and branch were already removed");
    assert_eq!(approved2.status, TASK_STATUS_DONE);
    assert!(approved2.worktree_path.is_none());

    // Case 3: Externally removed worktree & branch on a cancelled task.
    let (task3_id, wt3_path, wt3_branch) = create_needs_review_task_with_commits(
        &db,
        &project.id,
        &local_dir,
        &base_commit,
        "Missing dir and branch cancel",
        &[("c9_3.txt", "work\n")],
    )
    .await;
    std::fs::remove_dir_all(&wt3_path).unwrap();
    git(&local_dir, &["worktree", "prune"]);
    git(&local_dir, &["branch", "-D", &wt3_branch]);

    let cancelled3 = cancel_queued_task(&db, None, &task3_id)
        .await
        .expect("cancel_queued_task should succeed cleanly when worktree and branch are gone");
    assert_eq!(cancelled3.status, TASK_STATUS_CANCELLED);
    assert!(cancelled3.worktree_path.is_none());
}

#[tokio::test]
async fn reconcile_tasks_for_merged_pr_marks_matching_pr_url_done_and_emits_events() {
    let db = init_memory_db().await.unwrap();
    let acp = AcpSessionManager::default();
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let project = service::create_project(
        &db,
        "PR URL Reconcile".to_string(),
        String::new(),
        String::new(),
        String::new(),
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
            title: "PR #77 feature".to_string(),
            description: String::new(),
            prompt: "Ship PR 77".to_string(),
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
        },
    )
    .await
    .unwrap();

    query("UPDATE queued_tasks SET status = ?, pr_url = ? WHERE id = ?")
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind("https://github.com/org/repo/pull/77")
        .bind(&task.id)
        .execute(&db)
        .await
        .unwrap();

    sink.clear();
    let reconciled = helix_core::task_queue::reconcile_tasks_for_merged_pr(
        &db,
        &acp,
        Some(&sink_dyn),
        &project.id,
        77,
    )
    .await
    .unwrap();
    assert_eq!(reconciled, 1);
    assert_eq!(
        get_queued_task(&db, &task.id).await.unwrap().status,
        TASK_STATUS_DONE
    );
    let evs = sink.events();
    assert!(evs.iter().any(|(name, _)| name == "task-queue-updated"));
    assert!(evs.iter().any(|(name, _)| name == EVENT_INBOX_UPDATED));
    assert!(evs
        .iter()
        .any(|(name, _)| name == EVENT_PROJECT_ACTIVITY_UPDATED));
}
