use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{create_project, create_session, AcpSessionManager};
use helix_core::teamwork::engine::{
    auto_commit_task_worktree, auto_merge_remaining_completed_worktrees_for_run_with_resolver,
    auto_merge_upstream_worktrees_for_task, auto_merge_upstream_worktrees_for_task_with_resolver,
    is_branch_merged_into_head, merge_teamwork_task_worktree,
    merge_teamwork_task_worktree_with_resolver, reconcile_run_worktree_merge_status,
    update_teamwork_run_config, ConflictResolutionRequest, MergeConflictResolver,
};
use helix_core::teamwork::mcp::TeamworkMcpServer;
use helix_core::teamwork::{
    create_team_preset, default_team_roles, get_team_preset, get_teamwork_run,
    get_teamwork_run_snapshot, get_teamwork_task, list_teamwork_tasks,
    parse_generated_team_preset, update_team_preset, upsert_teamwork_tasks,
    StartTeamworkRunInput, TeamPresetInput, TeamworkRunConfig, UpsertTeamworkTaskInput,
};
use serde_json::{json, Value};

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
        self.events.lock().unwrap().push((event.to_string(), payload));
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
        "git {:?} failed in {:?}:\nstdout: {}\nstderr: {}",
        args,
        dir,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn remove_worktree_if_exists(repo_dir: &Path, wt_dir: &Path) {
    if wt_dir.exists() {
        let _ = run_git(repo_dir, &["worktree", "remove", "--force", wt_dir.to_str().unwrap()]);
    }
}

fn init_temp_git_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-tw-am-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    run_git(&dir, &["init"]);
    run_git(&dir, &["config", "user.email", "test@example.com"]);
    run_git(&dir, &["config", "user.name", "Test User"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("README.md"), "base\n").unwrap();
    std::fs::write(dir.join("shared.txt"), "line1\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

async fn insert_run_with_cfg(
    db: &helix_core::db::Db,
    session_id: &str,
    cfg: &TeamworkRunConfig,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(cfg).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Build feature', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
    run_id
}

#[tokio::test]
async fn auto_merge_worktrees_defaults_to_true_and_roundtrips_camel_case() {
    // 1. Default TeamworkRunConfig
    let default_cfg = TeamworkRunConfig::default();
    assert!(default_cfg.auto_merge_worktrees);

    // 2. Old JSON without autoMergeWorktrees deserializes to true
    let deserialized_cfg: TeamworkRunConfig = serde_json::from_value(json!({
        "roles": [],
        "maxParallelWorkers": 2,
        "maxRetries": 5,
        "autoRunPlan": false,
        "autoApproveWorkers": true
    }))
    .unwrap();
    assert!(deserialized_cfg.auto_merge_worktrees);

    // 3. Explicit false serializes & deserializes with camelCase autoMergeWorktrees
    let val = serde_json::to_value(&TeamworkRunConfig {
        auto_merge_worktrees: false,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(val["autoMergeWorktrees"], json!(false));

    // 4. StartTeamworkRunInput camelCase deserialization
    let start_input: StartTeamworkRunInput = serde_json::from_value(json!({
        "sessionId": "s1",
        "goalPrompt": "ship it",
        "autoMergeWorktrees": false
    }))
    .unwrap();
    assert_eq!(start_input.auto_merge_worktrees, Some(false));

    // 5. TeamPresetInput camelCase default (true) + DB CRUD persistence
    let db = init_memory_db().await.unwrap();
    let input_default: TeamPresetInput = serde_json::from_value(json!({
        "name": "Auto Merge Default",
        "roles": default_team_roles(None)
    }))
    .unwrap();
    assert!(input_default.auto_merge_worktrees);

    let created = create_team_preset(&db, input_default).await.unwrap();
    assert!(created.auto_merge_worktrees);

    let fetched = get_team_preset(&db, &created.id).await.unwrap();
    assert!(fetched.auto_merge_worktrees);

    let updated = update_team_preset(
        &db,
        created.id.clone(),
        TeamPresetInput {
            name: "Manual Merge Gate".into(),
            description: "Manual review".into(),
            project_id: None,
            roles: default_team_roles(None),
            max_parallel_workers: 3,
            max_retries: 5,
            auto_run_plan: false,
            auto_approve_workers: true,
            auto_merge_worktrees: false,
            is_default: false,
        },
    )
    .await
    .unwrap();
    assert!(!updated.auto_merge_worktrees);

    // 6. GeneratedTeamPreset parser
    let parsed_gen = parse_generated_team_preset(
        r#"```json
{
  "name": "Review Gate Team",
  "description": "Manual merge",
  "autoMergeWorktrees": false,
  "roles": [
    { "role": "planner", "label": "Planner", "instructions": "Plan" },
    { "role": "implementer", "label": "Implementer", "instructions": "Code" }
  ]
}
```"#,
        None,
    )
    .unwrap();
    assert!(!parsed_gen.auto_merge_worktrees);

    // 7. update_teamwork_run_config updates auto_merge_worktrees
    let sess = create_session(&db, None, "Cfg Sess".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &sess.id, &TeamworkRunConfig::default()).await;
    let acp = Arc::new(AcpSessionManager::default());
    let updated_run = update_teamwork_run_config(
        None,
        db.clone(),
        acp,
        run_id.clone(),
        None,
        None,
        None,
        Some(false),
    )
    .await
    .unwrap();
    let parsed_run_cfg: TeamworkRunConfig =
        serde_json::from_str(&updated_run.config_json).unwrap();
    assert!(!parsed_run_cfg.auto_merge_worktrees);
}

#[tokio::test]
async fn auto_commit_task_worktree_commits_dirty_edits_and_noops_when_clean() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-wt-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-ac-t1";

    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch,
            wt_dir.to_str().unwrap(),
        ],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "AC Proj".into(),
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
    let worker = create_session(&db, Some(proj.id), "Worker T1".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(branch)
        .bind(&worker.id)
        .execute(&db)
        .await
        .unwrap();

    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Dirty worktree task".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: true,
        }],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worker_session_id = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&worker.id)
    .bind(branch)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    // Clean worktree -> cleanly no-ops
    let before_head = run_git(&wt_dir, &["rev-parse", "HEAD"]);
    let committed_clean = auto_commit_task_worktree(&db, None, &tasks[0].id)
        .await
        .unwrap();
    assert!(!committed_clean);
    assert_eq!(run_git(&wt_dir, &["rev-parse", "HEAD"]), before_head);

    // Dirty edits (untracked + modified) -> auto-committed onto branch
    std::fs::write(wt_dir.join("new_file.txt"), "hello from worker\n").unwrap();
    std::fs::write(wt_dir.join("README.md"), "base\nupdated\n").unwrap();

    let committed_dirty = auto_commit_task_worktree(&db, None, &tasks[0].id)
        .await
        .unwrap();
    assert!(committed_dirty);
    assert_ne!(run_git(&wt_dir, &["rev-parse", "HEAD"]), before_head);
    assert!(run_git(&wt_dir, &["status", "--porcelain"]).is_empty());

    // Status note recorded
    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Auto-committed uncommitted worktree edits")));

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}


#[tokio::test]
async fn auto_merge_upstream_worktrees_merges_clean_branch_before_downstream_task() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-wt-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-am-t1";

    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch,
            wt_dir.to_str().unwrap(),
        ],
    );
    // Leave an uncommitted edit in the worktree to verify auto-commit + auto-merge end-to-end
    std::fs::write(wt_dir.join("backend.rs"), "pub fn ok() -> bool { true }\n").unwrap();

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "AutoMerge Proj".into(),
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
    let worker = create_session(&db, Some(proj.id), "Worker T1".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(branch)
        .bind(&worker.id)
        .execute(&db)
        .await
        .unwrap();

    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Backend".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "QA Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worker_session_id = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&worker.id)
    .bind(branch)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task(&db, Some(&sink), &run, &downstream)
        .await
        .unwrap();

    assert_eq!(res.merged_task_keys, vec!["T1".to_string()]);
    assert!(res.conflicts.is_empty());
    assert!(repo_dir.join("backend.rs").exists());

    let updated_t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(updated_t1.worktree_merged);
    assert!(updated_t1.worktree_merge_error.is_none());

    // Verify status note and task_updated event
    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Auto-merged worktree branch")));
    assert!(rec
        .events()
        .iter()
        .any(|(ev, p)| ev == "teamwork:task_updated" && p["worktree_merged"] == json!(true)));

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}


#[tokio::test]
async fn merge_conflict_aborts_cleanly_records_error_and_recovers_after_resolution() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-wt-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-conflict-t1";

    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch,
            wt_dir.to_str().unwrap(),
        ],
    );

    // Conflicting edit on branch
    std::fs::write(wt_dir.join("shared.txt"), "from-worktree\n").unwrap();
    run_git(&wt_dir, &["add", "shared.txt"]);
    run_git(&wt_dir, &["commit", "-m", "worktree edit"]);

    // Conflicting edit on main repo HEAD
    std::fs::write(repo_dir.join("shared.txt"), "from-main\n").unwrap();
    run_git(&repo_dir, &["add", "shared.txt"]);
    run_git(&repo_dir, &["commit", "-m", "main edit"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Conflict Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Conflicting Branch".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?",
    )
    .bind(branch)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &downstream)
        .await
        .unwrap();
    assert!(res.merged_task_keys.is_empty());
    assert_eq!(res.conflicts.len(), 1);
    assert_eq!(res.conflicts[0].0, "T1");
    assert!(res.conflicts[0].1.contains("shared.txt"));

    // Verify `git merge --abort` left target working tree completely clean (no conflict markers!)
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    let content = std::fs::read_to_string(repo_dir.join("shared.txt"))
        .unwrap()
        .replace("\r\n", "\n");
    assert_eq!(content, "from-main\n");
    assert!(!content.contains("<<<<<<<"));

    // Verify DB records conflict error and keeps worktree_merged = false
    let t1_after_conflict = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(!t1_after_conflict.worktree_merged);
    assert!(t1_after_conflict
        .worktree_merge_error
        .as_deref()
        .is_some_and(|e| e.contains("shared.txt")));

    // Recovery: resolve conflict on the branch by aligning with main + adding a new line
    let default_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let merge_attempt = Command::new("git")
        .current_dir(&wt_dir)
        .args(["merge", &default_branch])
        .output()
        .unwrap();
    assert!(!merge_attempt.status.success());
    std::fs::write(wt_dir.join("shared.txt"), "from-main\nfrom-worktree\n").unwrap();
    run_git(&wt_dir, &["add", "shared.txt"]);
    run_git(&wt_dir, &["commit", "-m", "resolve conflict"]);

    // Now manual merge succeeds and clears worktree_merge_error
    let merged = merge_teamwork_task_worktree(None, &db, tasks[0].id.clone())
        .await
        .unwrap();
    assert!(merged.worktree_merged);
    assert!(merged.worktree_merge_error.is_none());
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from-main\nfrom-worktree\n"
    );

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}


#[tokio::test]
async fn snapshot_reconciles_externally_merged_worktree_branch_via_git_ancestry() {
    let repo_dir = init_temp_git_repo();
    let default_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);

    // Create two feature branches: one merged externally, one unmerged, plus an in_progress branch
    run_git(&repo_dir, &["checkout", "-b", "helix-tw-ext-merged"]);
    std::fs::write(repo_dir.join("ext.txt"), "externally merged\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "ext feat"]);
    run_git(&repo_dir, &["checkout", &default_branch]);

    run_git(&repo_dir, &["checkout", "-b", "helix-tw-unmerged"]);
    std::fs::write(repo_dir.join("unmerged.txt"), "still unmerged\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "unmerged feat"]);
    run_git(&repo_dir, &["checkout", &default_branch]);

    // Branch at HEAD with 0 new commits for an in_progress task (must NOT be marked merged)
    run_git(&repo_dir, &["branch", "helix-tw-in-progress"]);

    // Externally merge `helix-tw-ext-merged` via raw git (simulating manual or agent shell merge)
    run_git(
        &repo_dir,
        &["merge", "--no-ff", "helix-tw-ext-merged", "-m", "external merge"],
    );
    assert!(is_branch_merged_into_head(
        repo_dir.to_str().unwrap(),
        "helix-tw-ext-merged"
    ));
    assert!(!is_branch_merged_into_head(
        repo_dir.to_str().unwrap(),
        "helix-tw-unmerged"
    ));

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Ancestry Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Externally merged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Still unmerged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "In progress".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-ext-merged', worktree_merged = 0, worktree_merge_error = 'stale error' WHERE id = ?",
    )
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-unmerged', worktree_merged = 0 WHERE id = ?",
    )
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', worktree_branch = 'helix-tw-in-progress', worktree_merged = 0 WHERE id = ?",
    )
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    // T1 reconciled to merged=true and stale error cleared
    assert!(snap.tasks[0].worktree_merged);
    assert!(snap.tasks[0].worktree_merge_error.is_none());
    // T2 remains unmerged
    assert!(!snap.tasks[1].worktree_merged);
    // T3 (in_progress) remains unmerged even though branch is currently at HEAD
    assert!(!snap.tasks[2].worktree_merged);

    // Persisted in DB as well
    let t1_db = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(t1_db.worktree_merged);
    assert!(t1_db.worktree_merge_error.is_none());

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn auto_commit_discovers_worktree_by_branch_stages_deletions_and_noops_without_worktree() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-wt-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-discover-t1";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Discover Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Worktree without worker_session_id".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Non-worktree task".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // T1 has worktree_branch set but worker_session_id = NULL (forces git worktree list discovery)
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Add a file, modify README.md, and delete shared.txt
    std::fs::write(wt_dir.join("added.txt"), "new content\n").unwrap();
    std::fs::write(wt_dir.join("README.md"), "base\nmodified\n").unwrap();
    std::fs::remove_file(wt_dir.join("shared.txt")).unwrap();

    let committed = auto_commit_task_worktree(&db, None, &tasks[0].id)
        .await
        .unwrap();
    assert!(committed);
    assert!(run_git(&wt_dir, &["status", "--porcelain"]).is_empty());

    // Verify deletion and addition were committed on the branch
    let tree_files = run_git(&wt_dir, &["ls-tree", "--name-only", "HEAD"]);
    assert!(tree_files.contains("added.txt"));
    assert!(!tree_files.contains("shared.txt"));

    // Non-worktree task cleanly no-ops
    let noop = auto_commit_task_worktree(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(!noop);

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn auto_merge_multiple_parallel_upstream_worktrees_before_dependent_stage() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-wt1-{}", uuid::Uuid::new_v4()));
    let wt2 = std::env::temp_dir().join(format!("helix-tw-wt2-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix-tw-par-t1";
    let branch2 = "helix-tw-par-t2";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()],
    );
    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch2, wt2.to_str().unwrap()],
    );

    // T1 commits its work on branch1
    std::fs::write(wt1.join("feature_a.rs"), "pub fn a() -> i32 { 1 }\n").unwrap();
    run_git(&wt1, &["add", "."]);
    run_git(&wt1, &["commit", "-m", "implement feature a"]);

    // T2 leaves uncommitted dirty edits in wt2 (tests auto-commit + auto-merge together)
    std::fs::write(wt2.join("feature_b.rs"), "pub fn b() -> i32 { 2 }\n").unwrap();

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Parallel Merge Proj".into(),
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
    let worker2 = create_session(&db, Some(proj.id), "Worker T2".into(), None)
        .await
        .unwrap();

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

    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Feature A".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Feature B".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Integration QA".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into(), "T2".into()],
                use_worktree: false,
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

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[2].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task(&db, Some(&sink), &run, &downstream)
        .await
        .unwrap();

    assert_eq!(res.merged_task_keys, vec!["T1".to_string(), "T2".to_string()]);
    assert!(res.conflicts.is_empty());

    // Both parallel branches' files are now present in the target working tree
    assert!(repo_dir.join("feature_a.rs").exists());
    assert!(repo_dir.join("feature_b.rs").exists());
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());

    // Verify --no-ff merge commit (HEAD has 2 parents)
    let parents_line = run_git(&repo_dir, &["rev-list", "--parents", "-n", "1", "HEAD"]);
    assert_eq!(parents_line.split_whitespace().count(), 3);

    // Both T1 and T2 marked merged with no errors
    let t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    let t2 = get_teamwork_task(&db, &tasks[1].id).await.unwrap();
    assert!(t1.worktree_merged);
    assert!(t1.worktree_merge_error.is_none());
    assert!(t2.worktree_merged);
    assert!(t2.worktree_merge_error.is_none());

    // Status notes and task_updated events emitted for both
    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Auto-merged worktree branch") && n.content.contains("T1")));
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Auto-merged worktree branch") && n.content.contains("T2")));

    let merged_events: Vec<_> = rec
        .events()
        .into_iter()
        .filter(|(ev, p)| ev == "teamwork:task_updated" && p["worktree_merged"] == json!(true))
        .collect();
    assert_eq!(merged_events.len(), 2);

    remove_worktree_if_exists(&repo_dir, &wt1);
    remove_worktree_if_exists(&repo_dir, &wt2);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn auto_merge_respects_auto_merge_worktrees_false_and_resumes_when_enabled() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-wt-off1-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix-tw-off-t1";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()],
    );
    std::fs::write(wt1.join("manual_only.txt"), "awaiting manual gate\n").unwrap();
    run_git(&wt1, &["add", "."]);
    run_git(&wt1, &["commit", "-m", "manual gate work"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Manual Gate Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();

    let cfg = TeamworkRunConfig {
        auto_merge_worktrees: false,
        ..Default::default()
    };
    let run_id = insert_run_with_cfg(&db, &parent.id, &cfg).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Manual Worktree".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch1)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let head_before = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    // With auto_merge_worktrees = false, auto-merge is completely skipped
    let skipped = auto_merge_upstream_worktrees_for_task(&db, None, &run, &downstream)
        .await
        .unwrap();
    assert!(skipped.merged_task_keys.is_empty());
    assert!(skipped.conflicts.is_empty());
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), head_before);
    assert!(!repo_dir.join("manual_only.txt").exists());
    let t1_after_skip = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(!t1_after_skip.worktree_merged);

    // Enabling auto_merge_worktrees via update_teamwork_run_config allows auto-merge to proceed
    let acp = Arc::new(AcpSessionManager::default());
    let updated_run = update_teamwork_run_config(
        None,
        db.clone(),
        acp,
        run_id.clone(),
        None,
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    let merged = auto_merge_upstream_worktrees_for_task(&db, None, &updated_run, &downstream)
        .await
        .unwrap();
    assert_eq!(merged.merged_task_keys, vec!["T1".to_string()]);
    assert!(repo_dir.join("manual_only.txt").exists());
    let t1_after_enable = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(t1_after_enable.worktree_merged);

    remove_worktree_if_exists(&repo_dir, &wt1);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn parallel_upstream_partial_merge_keeps_clean_branch_and_aborts_conflicting_branch() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-part1-{}", uuid::Uuid::new_v4()));
    let wt2 = std::env::temp_dir().join(format!("helix-tw-part2-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix-tw-part-t1";
    let branch2 = "helix-tw-part-t2";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()],
    );
    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch2, wt2.to_str().unwrap()],
    );

    // Both parallel branches edit shared.txt differently -> T1 merges cleanly, T2 conflicts with T1
    std::fs::write(wt1.join("shared.txt"), "line1-from-t1\n").unwrap();
    run_git(&wt1, &["add", "."]);
    run_git(&wt1, &["commit", "-m", "t1 edit shared"]);

    std::fs::write(wt2.join("shared.txt"), "line1-from-t2\n").unwrap();
    run_git(&wt2, &["add", "."]);
    run_git(&wt2, &["commit", "-m", "t2 edit shared"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Partial Conflict Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Clean Parallel 1".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Conflicting Parallel 2".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into(), "T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch1)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch2)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[2].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &downstream)
        .await
        .unwrap();

    assert_eq!(res.merged_task_keys, vec!["T1".to_string()]);
    assert_eq!(res.conflicts.len(), 1);
    assert_eq!(res.conflicts[0].0, "T2");
    assert!(res.conflicts[0].1.contains("shared.txt"));

    // Working tree is clean (T2 merge aborted) and retains T1's clean merged content
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    let content = std::fs::read_to_string(repo_dir.join("shared.txt"))
        .unwrap()
        .replace("\r\n", "\n");
    assert_eq!(content, "line1-from-t1\n");
    assert!(!content.contains("<<<<<<<"));

    let t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    let t2 = get_teamwork_task(&db, &tasks[1].id).await.unwrap();
    assert!(t1.worktree_merged);
    assert!(t1.worktree_merge_error.is_none());
    assert!(!t2.worktree_merged);
    assert!(t2
        .worktree_merge_error
        .as_deref()
        .is_some_and(|e| e.contains("shared.txt")));

    remove_worktree_if_exists(&repo_dir, &wt1);
    remove_worktree_if_exists(&repo_dir, &wt2);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn manual_merge_conflict_aborts_cleanly_and_already_merged_branch_noops() {
    let repo_dir = init_temp_git_repo();
    let default_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);

    // Conflicting branch
    run_git(&repo_dir, &["checkout", "-b", "helix-tw-man-conflict"]);
    std::fs::write(repo_dir.join("shared.txt"), "branch-conflict\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "conflict branch"]);
    run_git(&repo_dir, &["checkout", &default_branch]);

    // Already-merged branch
    run_git(&repo_dir, &["checkout", "-b", "helix-tw-man-already"]);
    std::fs::write(repo_dir.join("already.txt"), "done\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "already merged branch"]);
    run_git(&repo_dir, &["checkout", &default_branch]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", "helix-tw-man-already", "-m", "external merge"],
    );

    // Edit shared.txt on default branch to trigger conflict against helix-tw-man-conflict
    std::fs::write(repo_dir.join("shared.txt"), "main-conflict\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "main conflict"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Manual Merge Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Manual Conflict".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Already Merged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-man-conflict' WHERE id = ?",
    )
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-man-already', worktree_merge_error = 'old error' WHERE id = ?",
    )
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();

    // Manual merge on conflicting branch returns Err, aborts cleanly, persists error
    let err = merge_teamwork_task_worktree(Some(&sink), &db, tasks[0].id.clone())
        .await
        .unwrap_err();
    assert!(err.contains("shared.txt"));
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    let t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(!t1.worktree_merged);
    assert!(t1
        .worktree_merge_error
        .as_deref()
        .is_some_and(|e| e.contains("shared.txt")));

    // Manual merge on already-merged branch succeeds cleanly, clears stale error, marks merged
    let head_before = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    let t2 = merge_teamwork_task_worktree(Some(&sink), &db, tasks[1].id.clone())
        .await
        .unwrap();
    assert!(t2.worktree_merged);
    assert!(t2.worktree_merge_error.is_none());
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), head_before);

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Merge conflict merging worktree branch")));
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("was already merged into target workspace")));

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn reconcile_emits_task_updated_event_and_handles_missing_branch_safely() {
    let repo_dir = init_temp_git_repo();
    let default_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);

    run_git(&repo_dir, &["checkout", "-b", "helix-tw-rec-merged"]);
    std::fs::write(repo_dir.join("rec.txt"), "merged\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "rec commit"]);
    run_git(&repo_dir, &["checkout", &default_branch]);
    run_git(
        &repo_dir,
        &["merge", "--no-ff", "helix-tw-rec-merged", "-m", "merge rec"],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Reconcile Events Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Externally merged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Deleted branch".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-rec-merged' WHERE id = ?",
    )
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = 'helix-tw-nonexistent-branch' WHERE id = ?",
    )
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let mut loaded = list_teamwork_tasks(&db, &run_id).await.unwrap();

    let reconciled = reconcile_run_worktree_merge_status(&db, Some(&sink), &run, &mut loaded)
        .await
        .unwrap();
    assert_eq!(reconciled, vec!["T1".to_string()]);
    assert!(loaded[0].worktree_merged);
    assert!(!loaded[1].worktree_merged);

    assert!(rec
        .events()
        .iter()
        .any(|(ev, p)| ev == "teamwork:task_updated" && p["task_key"] == json!("T1") && p["worktree_merged"] == json!(true)));

    let _ = std::fs::remove_dir_all(&repo_dir);
}

struct MockConflictResolver {
    attempts: AtomicUsize,
    recorded_requests: Mutex<Vec<ConflictResolutionRequest>>,
    handler: Box<dyn Fn(&ConflictResolutionRequest) -> Result<(), String> + Send + Sync>,
}

impl MockConflictResolver {
    fn new<F>(f: F) -> Self
    where
        F: Fn(&ConflictResolutionRequest) -> Result<(), String> + Send + Sync + 'static,
    {
        Self {
            attempts: AtomicUsize::new(0),
            recorded_requests: Mutex::new(Vec::new()),
            handler: Box::new(f),
        }
    }

    fn attempts(&self) -> usize {
        self.attempts.load(Ordering::SeqCst)
    }

    fn requests(&self) -> Vec<ConflictResolutionRequest> {
        self.recorded_requests.lock().unwrap().clone()
    }
}

#[async_trait]
impl MergeConflictResolver for MockConflictResolver {
    async fn resolve_conflicts(&self, req: &ConflictResolutionRequest) -> Result<(), String> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        self.recorded_requests.lock().unwrap().push(req.clone());
        (self.handler)(req)
    }
}

#[tokio::test]
async fn auto_merge_conflict_auto_resolves_with_resolver_and_commits_cleanly() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-autoresolve-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-autoresolve-t1";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );

    // Conflicting edits on branch and main
    std::fs::write(wt_dir.join("shared.txt"), "from-worktree\n").unwrap();
    run_git(&wt_dir, &["add", "shared.txt"]);
    run_git(&wt_dir, &["commit", "-m", "worktree edit"]);

    std::fs::write(repo_dir.join("shared.txt"), "from-main\n").unwrap();
    run_git(&repo_dir, &["add", "shared.txt"]);
    run_git(&repo_dir, &["commit", "-m", "main edit"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "AutoResolve Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Conflicting Feature".into(),
                description: "Update shared.txt".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream QA".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let resolver = MockConflictResolver::new(|req| {
        assert_eq!(req.task_key, "T1");
        assert!(req.conflicted_files.iter().any(|f| f == "shared.txt"));
        // Verify merge is in progress with conflict markers when resolver is invoked
        let raw = std::fs::read_to_string(Path::new(&req.working_dir).join("shared.txt")).unwrap();
        assert!(raw.contains("<<<<<<<"));
        // Resolve the file cleanly without committing; orchestrator will stage & commit
        std::fs::write(
            Path::new(&req.working_dir).join("shared.txt"),
            "from-main\nfrom-worktree\n",
        )
        .unwrap();
        Ok(())
    });

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task_with_resolver(
        &db,
        Some(&sink),
        &run,
        &downstream,
        Some(&resolver),
        2,
    )
    .await
    .unwrap();

    assert_eq!(resolver.attempts(), 1);
    assert_eq!(res.merged_task_keys, vec!["T1".to_string()]);
    assert!(res.conflicts.is_empty());

    // Repo is clean, branch is merged with a --no-ff merge commit, content preserved
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    assert!(!wt_dir.exists());
    let parents = run_git(&repo_dir, &["rev-list", "--parents", "-n", "1", "HEAD"]);
    assert_eq!(parents.split_whitespace().count(), 3);
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from-main\nfrom-worktree\n"
    );

    let updated_t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(updated_t1.worktree_merged);
    assert!(updated_t1.worktree_merge_error.is_none());

    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap
        .notes
        .iter()
        .any(|n| n.content.contains("Auto-resolved merge conflicts")));

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn auto_merge_conflict_retries_on_remaining_markers_and_succeeds_on_second_attempt() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-retryres-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-retryres-t1";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );
    std::fs::write(wt_dir.join("shared.txt"), "branch-v2\n").unwrap();
    run_git(&wt_dir, &["add", "shared.txt"]);
    run_git(&wt_dir, &["commit", "-m", "branch edit"]);

    std::fs::write(repo_dir.join("shared.txt"), "main-v2\n").unwrap();
    run_git(&repo_dir, &["add", "shared.txt"]);
    run_git(&repo_dir, &["commit", "-m", "main edit"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "RetryResolve Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Upstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Attempt 1 leaves conflict markers behind; attempt 2 resolves and commits directly
    let resolver = MockConflictResolver::new(|req| {
        if req.attempt == 1 {
            return Ok(());
        }
        assert!(req
            .previous_error
            .as_deref()
            .is_some_and(|e| e.contains("Conflict markers still remain") && e.contains("shared.txt")));
        let wd = Path::new(&req.working_dir);
        std::fs::write(wd.join("shared.txt"), "main-v2\nbranch-v2\n").unwrap();
        run_git(wd, &["add", "shared.txt"]);
        run_git(wd, &["commit", "-m", "agent resolved merge"]);
        Ok(())
    });

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task_with_resolver(
        &db,
        None,
        &run,
        &downstream,
        Some(&resolver),
        2,
    )
    .await
    .unwrap();

    assert_eq!(resolver.attempts(), 2);
    assert_eq!(res.merged_task_keys, vec!["T1".to_string()]);
    assert!(res.conflicts.is_empty());
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    assert!(!wt_dir.exists());

    let t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(t1.worktree_merged);
    assert!(t1.worktree_merge_error.is_none());

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn auto_merge_conflict_aborts_cleanly_after_bounded_retries_fail() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-failres-{}", uuid::Uuid::new_v4()));
    let branch = "helix-tw-failres-t1";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );
    std::fs::write(wt_dir.join("shared.txt"), "branch-fail\n").unwrap();
    run_git(&wt_dir, &["add", "shared.txt"]);
    run_git(&wt_dir, &["commit", "-m", "branch edit"]);

    std::fs::write(repo_dir.join("shared.txt"), "main-fail\n").unwrap();
    run_git(&repo_dir, &["add", "shared.txt"]);
    run_git(&repo_dir, &["commit", "-m", "main edit"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "FailResolve Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Unresolvable".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Resolver fails every time
    let resolver = MockConflictResolver::new(|_| Err("simulated agent failure".to_string()));

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();

    let res = auto_merge_upstream_worktrees_for_task_with_resolver(
        &db,
        None,
        &run,
        &downstream,
        Some(&resolver),
        2,
    )
    .await
    .unwrap();

    // Bounded to exactly 2 attempts
    assert_eq!(resolver.attempts(), 2);
    assert_eq!(resolver.requests().len(), 2);
    assert!(res.merged_task_keys.is_empty());
    assert_eq!(res.conflicts.len(), 1);
    assert!(res.conflicts[0].1.contains("2 attempt(s)"));
    assert!(res.conflicts[0].1.contains("shared.txt"));

    // Repo must be completely clean (`git merge --abort` ran)
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    let content = std::fs::read_to_string(repo_dir.join("shared.txt"))
        .unwrap()
        .replace("\r\n", "\n");
    assert_eq!(content, "main-fail\n");
    assert!(!content.contains("<<<<<<<"));

    let t1 = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    assert!(!t1.worktree_merged);
    assert!(t1
        .worktree_merge_error
        .as_deref()
        .is_some_and(|e| e.contains("simulated agent failure")));

    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn manual_merge_resolves_conflict_unblocks_downstream_and_resumes_paused_run() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-manres1-{}", uuid::Uuid::new_v4()));
    let wt2 = std::env::temp_dir().join(format!("helix-tw-manres2-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix-tw-manres-t1";
    let branch2 = "helix-tw-manres-t2";

    run_git(&repo_dir, &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()]);
    run_git(&repo_dir, &["worktree", "add", "-b", branch2, wt2.to_str().unwrap()]);

    std::fs::write(wt1.join("shared.txt"), "t1-change\n").unwrap();
    run_git(&wt1, &["add", "shared.txt"]);
    run_git(&wt1, &["commit", "-m", "t1 edit"]);

    std::fs::write(wt2.join("shared.txt"), "t2-change\n").unwrap();
    run_git(&wt2, &["add", "shared.txt"]);
    run_git(&wt2, &["commit", "-m", "t2 edit"]);

    std::fs::write(repo_dir.join("shared.txt"), "main-change\n").unwrap();
    run_git(&repo_dir, &["add", "shared.txt"]);
    run_git(&repo_dir, &["commit", "-m", "main edit"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "ManualResolve Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Conflict 1".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Conflict 2".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Downstream Blocked".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into(), "T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // Put both T1 and T2 in conflicted state, T3 blocked on merge resolution, run paused
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 0, worktree_merge_error = 'Merge conflict on shared.txt' WHERE id = ?",
    )
    .bind(branch1)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 0, worktree_merge_error = 'Merge conflict on shared.txt' WHERE id = ?",
    )
    .bind(branch2)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'blocked', rework_feedback = 'Blocked waiting for worktree merge resolution (T1: conflict)' WHERE id = ?",
    )
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_runs SET status = 'paused', error = 'Paused due to worktree merge conflict on T1, T2. Resolve conflicts and merge, then click Resume.' WHERE id = ?",
    )
    .bind(&run_id)
    .execute(&db)
    .await
    .unwrap();

    let resolver1 = MockConflictResolver::new(|req| {
        std::fs::write(
            Path::new(&req.working_dir).join("shared.txt"),
            "main-change\nt1-change\n",
        )
        .unwrap();
        Ok(())
    });

    // Resolving T1 marks T1 merged, but T3 stays blocked & run stays paused while T2 still has conflict
    let merged_t1 = merge_teamwork_task_worktree_with_resolver(
        None,
        &db,
        None,
        tasks[0].id.clone(),
        Some(&resolver1),
        2,
    )
    .await
    .unwrap();
    assert!(merged_t1.worktree_merged);
    assert!(merged_t1.worktree_merge_error.is_none());
    let t3_mid = get_teamwork_task(&db, &tasks[2].id).await.unwrap();
    assert_eq!(t3_mid.status, "blocked");
    let run_mid = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run_mid.status, "paused");

    // Resolving T2 marks T2 merged, unblocks T3 to pending, and resumes the paused run
    let resolver2 = MockConflictResolver::new(|req| {
        std::fs::write(
            Path::new(&req.working_dir).join("shared.txt"),
            "main-change\nt1-change\nt2-change\n",
        )
        .unwrap();
        Ok(())
    });

    let merged_t2 = merge_teamwork_task_worktree_with_resolver(
        None,
        &db,
        None,
        tasks[1].id.clone(),
        Some(&resolver2),
        2,
    )
    .await
    .unwrap();
    assert!(merged_t2.worktree_merged);
    assert!(merged_t2.worktree_merge_error.is_none());

    let t3_after = get_teamwork_task(&db, &tasks[2].id).await.unwrap();
    assert_eq!(t3_after.status, "pending");
    assert!(t3_after.rework_feedback.is_none());

    let run_after = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run_after.status, "running");
    assert!(run_after.error.is_none());

    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "main-change\nt1-change\nt2-change\n"
    );

    remove_worktree_if_exists(&repo_dir, &wt1);
    remove_worktree_if_exists(&repo_dir, &wt2);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn concurrent_worktree_merges_into_same_repo_are_serialized() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-conc1-{}", uuid::Uuid::new_v4()));
    let wt2 = std::env::temp_dir().join(format!("helix-tw-conc2-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix-tw-conc-t1";
    let branch2 = "helix-tw-conc-t2";

    run_git(&repo_dir, &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()]);
    run_git(&repo_dir, &["worktree", "add", "-b", branch2, wt2.to_str().unwrap()]);

    std::fs::write(wt1.join("conc_a.txt"), "a\n").unwrap();
    run_git(&wt1, &["add", "."]);
    run_git(&wt1, &["commit", "-m", "conc a"]);

    std::fs::write(wt2.join("conc_b.txt"), "b\n").unwrap();
    run_git(&wt2, &["add", "."]);
    run_git(&wt2, &["commit", "-m", "conc b"]);

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Concurrent Merge Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Conc A".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Conc B".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch1)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ? WHERE id = ?")
        .bind(branch2)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .unwrap();

    let (r1, r2) = tokio::join!(
        merge_teamwork_task_worktree_with_resolver(None, &db, None, tasks[0].id.clone(), None, 0),
        merge_teamwork_task_worktree_with_resolver(None, &db, None, tasks[1].id.clone(), None, 0),
    );
    let t1 = r1.unwrap();
    let t2 = r2.unwrap();
    assert!(t1.worktree_merged);
    assert!(t2.worktree_merged);
    assert!(repo_dir.join("conc_a.txt").exists());
    assert!(repo_dir.join("conc_b.txt").exists());
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());

    remove_worktree_if_exists(&repo_dir, &wt1);
    remove_worktree_if_exists(&repo_dir, &wt2);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn staggered_parallel_race_does_not_falsely_mark_dirty_worktree_merged_before_auto_commit() {
    let repo_dir = init_temp_git_repo();
    let int_wt = std::env::temp_dir().join(format!("helix-tw-int-374-{}", uuid::Uuid::new_v4()));
    let int_branch = "helix/tw-race374";
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            int_branch,
            int_wt.to_str().unwrap(),
        ],
    );

    // T1 creates a base commit and merges into the integration worktree
    let wt_t1 = std::env::temp_dir().join(format!("helix-tw-t1-374-{}", uuid::Uuid::new_v4()));
    let branch_t1 = "helix/tw-race374-t1";
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch_t1,
            wt_t1.to_str().unwrap(),
            int_branch,
        ],
    );
    std::fs::write(wt_t1.join("t1.txt"), "stage1\n").unwrap();
    run_git(&wt_t1, &["add", "."]);
    run_git(&wt_t1, &["commit", "-m", "t1 commit"]);
    run_git(&int_wt, &["merge", "--no-ff", branch_t1, "-m", "merge t1"]);

    // Stage 2: parallel tasks T2 and T3 branch from integration worktree
    let wt_t2 = std::env::temp_dir().join(format!("helix-tw-t2-374-{}", uuid::Uuid::new_v4()));
    let wt_t3 = std::env::temp_dir().join(format!("helix-tw-t3-374-{}", uuid::Uuid::new_v4()));
    let branch_t2 = "helix/tw-race374-t2";
    let branch_t3 = "helix/tw-race374-t3";
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch_t2,
            wt_t2.to_str().unwrap(),
            int_branch,
        ],
    );
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            branch_t3,
            wt_t3.to_str().unwrap(),
            int_branch,
        ],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Issue 374 Race Proj".into(),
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
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    sqlx::query(
        "UPDATE teamwork_runs SET integration_branch = ?, integration_worktree_path = ? WHERE id = ?",
    )
    .bind(int_branch)
    .bind(int_wt.to_string_lossy().to_string())
    .bind(&run_id)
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
                title: "Base".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Parallel Fast".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Parallel Slow".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T4".into(),
                title: "Downstream Verify".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into(), "T3".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    // T1 is already completed & merged
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 1 WHERE id = ?",
    )
    .bind(branch_t1)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    // T2 writes UNCOMMITTED edits and flips to status = 'completed' before auto-commit runs
    std::fs::write(wt_t2.join("t2_feature.txt"), "from t2\n").unwrap();
    std::fs::write(wt_t2.join("README.md"), "base\nt2 edit\n").unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 0 WHERE id = ?",
    )
    .bind(branch_t2)
    .bind(&tasks[1].id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', worktree_branch = ?, worktree_merged = 0 WHERE id = ?",
    )
    .bind(branch_t3)
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();

    // Precondition: branch_t2 tip has not diverged yet, so raw git ancestry is currently true!
    assert!(is_branch_merged_into_head(
        int_wt.to_str().unwrap(),
        branch_t2
    ));

    // Simulate snapshot/status poll during the race window BEFORE auto_commit_task_worktree
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let mut loaded = list_teamwork_tasks(&db, &run_id).await.unwrap();
    let reconciled = reconcile_run_worktree_merge_status(&db, None, &run, &mut loaded)
        .await
        .unwrap();
    assert!(
        !reconciled.contains(&"T2".to_string()),
        "dirty uncommitted T2 worktree must not be reconciled as merged"
    );
    assert!(!loaded[1].worktree_merged);

    let snap = get_teamwork_run_snapshot(&db, run_id.clone())
        .await
        .unwrap();
    assert!(
        !snap.tasks[1].worktree_merged,
        "UI snapshot must NOT show T2 as Merged while worktree has uncommitted edits"
    );

    // Now auto_commit_task_worktree commits T2's edits
    let committed_t2 = auto_commit_task_worktree(&db, None, &tasks[1].id)
        .await
        .unwrap();
    assert!(committed_t2);
    let t2_sha = run_git(&wt_t2, &["rev-parse", "HEAD"]);
    assert!(!is_branch_merged_into_head(
        int_wt.to_str().unwrap(),
        branch_t2
    ));
    assert!(!get_teamwork_task(&db, &tasks[1].id).await.unwrap().worktree_merged);

    // T3 finishes later, writes edits, marks completed, and auto-commits
    std::fs::write(wt_t3.join("t3_feature.txt"), "from t3\n").unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[2].id)
        .execute(&db)
        .await
        .unwrap();
    let committed_t3 = auto_commit_task_worktree(&db, None, &tasks[2].id)
        .await
        .unwrap();
    assert!(committed_t3);
    let t3_sha = run_git(&wt_t3, &["rev-parse", "HEAD"]);

    // Downstream T4 launches: upstream auto-merge MUST merge BOTH T2 and T3 into integration worktree
    let t4 = get_teamwork_task(&db, &tasks[3].id).await.unwrap();
    let merge_res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &t4)
        .await
        .unwrap();
    assert!(merge_res.conflicts.is_empty());
    assert!(merge_res.merged_task_keys.contains(&"T2".to_string()));
    assert!(merge_res.merged_task_keys.contains(&"T3".to_string()));

    // Verify real git ancestry of BOTH committed tips AND file contents in integration worktree
    assert!(is_branch_merged_into_head(int_wt.to_str().unwrap(), &t2_sha));
    assert!(is_branch_merged_into_head(int_wt.to_str().unwrap(), &t3_sha));
    assert_eq!(
        std::fs::read_to_string(int_wt.join("t2_feature.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from t2\n"
    );
    assert_eq!(
        std::fs::read_to_string(int_wt.join("t3_feature.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from t3\n"
    );

    let t2_after = get_teamwork_task(&db, &tasks[1].id).await.unwrap();
    let t3_after = get_teamwork_task(&db, &tasks[2].id).await.unwrap();
    assert!(t2_after.worktree_merged);
    assert!(t3_after.worktree_merged);

    // Subsequent reconciliation after post-merge worktree/branch cleanup must keep merged = true
    let snap_after = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert!(snap_after.tasks[1].worktree_merged);
    assert!(snap_after.tasks[2].worktree_merged);

    remove_worktree_if_exists(&repo_dir, &wt_t1);
    remove_worktree_if_exists(&repo_dir, &wt_t2);
    remove_worktree_if_exists(&repo_dir, &wt_t3);
    remove_worktree_if_exists(&repo_dir, &int_wt);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn stale_worktree_merged_self_heals_on_auto_commit_reconcile_and_upstream_or_final_merge() {
    let repo_dir = init_temp_git_repo();
    let wt1 = std::env::temp_dir().join(format!("helix-tw-heal1-{}", uuid::Uuid::new_v4()));
    let wt3 = std::env::temp_dir().join(format!("helix-tw-heal3-{}", uuid::Uuid::new_v4()));
    let branch1 = "helix/tw-heal-t1";
    let branch3 = "helix/tw-heal-t3";

    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch1, wt1.to_str().unwrap()],
    );
    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch3, wt3.to_str().unwrap()],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Self Heal Proj".into(),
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
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Upstream With Stale Flag".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Downstream".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T1".into()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Leaf With Stale Flag".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    // 1. Force stale worktree_merged = 1 while T1 has uncommitted edits
    std::fs::write(wt1.join("heal_t1.txt"), "from t1\n").unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 1 WHERE id = ?",
    )
    .bind(branch1)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();
    let run = get_teamwork_run(&db, &run_id).await.unwrap();

    // Bidirectional reconciliation detects dirty worktree and flips stale true -> false
    let mut loaded = list_teamwork_tasks(&db, &run_id).await.unwrap();
    let reconciled = reconcile_run_worktree_merge_status(&db, Some(&sink), &run, &mut loaded)
        .await
        .unwrap();
    assert_eq!(reconciled, vec!["T1".to_string()]);
    assert!(!loaded[0].worktree_merged);
    assert!(!get_teamwork_task(&db, &tasks[0].id).await.unwrap().worktree_merged);
    assert!(rec.events().iter().any(|(ev, p)| {
        ev == "teamwork:task_updated"
            && p["task_key"] == json!("T1")
            && p["worktree_merged"] == json!(false)
    }));

    // 2. Force stale worktree_merged = 1 again, then run auto_commit_task_worktree directly:
    //    auto-commit MUST explicitly reset worktree_merged = 0 when creating a new commit.
    sqlx::query("UPDATE teamwork_tasks SET worktree_merged = 1 WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    let committed = auto_commit_task_worktree(&db, Some(&sink), &tasks[0].id)
        .await
        .unwrap();
    assert!(committed);
    let t1_sha = run_git(&wt1, &["rev-parse", "HEAD"]);
    assert!(
        !get_teamwork_task(&db, &tasks[0].id).await.unwrap().worktree_merged,
        "auto_commit_task_worktree must reset stale worktree_merged = 1 back to 0"
    );

    // 3. Force stale worktree_merged = 1 on a CLEAN worktree whose committed branch is NOT an
    //    ancestor of HEAD -> reconciliation must detect non-ancestry and flip true -> false.
    sqlx::query("UPDATE teamwork_tasks SET worktree_merged = 1 WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    let mut loaded2 = list_teamwork_tasks(&db, &run_id).await.unwrap();
    let reconciled2 = reconcile_run_worktree_merge_status(&db, None, &run, &mut loaded2)
        .await
        .unwrap();
    assert_eq!(reconciled2, vec!["T1".to_string()]);
    assert!(!loaded2[0].worktree_merged);
    assert!(!get_teamwork_task(&db, &tasks[0].id).await.unwrap().worktree_merged);

    // 4. Defense-in-depth: even if SQLite STILL has stale worktree_merged = 1 when
    //    auto_merge_upstream_worktrees_for_task runs, it must verify real git ancestry and merge T1.
    sqlx::query("UPDATE teamwork_tasks SET worktree_merged = 1 WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();
    let downstream = get_teamwork_task(&db, &tasks[1].id).await.unwrap();
    let upstream_res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &downstream)
        .await
        .unwrap();
    assert!(upstream_res.conflicts.is_empty());
    assert_eq!(upstream_res.merged_task_keys, vec!["T1".to_string()]);
    assert!(is_branch_merged_into_head(repo_dir.to_str().unwrap(), &t1_sha));
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("heal_t1.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from t1\n"
    );
    assert!(get_teamwork_task(&db, &tasks[0].id).await.unwrap().worktree_merged);

    // 5. Same defense-in-depth in auto_merge_remaining_completed_worktrees_for_run_with_resolver:
    //    T3 has a committed branch + stale worktree_merged = 1 in SQLite.
    std::fs::write(wt3.join("heal_t3.txt"), "from t3\n").unwrap();
    run_git(&wt3, &["add", "."]);
    run_git(&wt3, &["commit", "-m", "t3 commit"]);
    let t3_sha = run_git(&wt3, &["rev-parse", "HEAD"]);
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 1 WHERE id = ?",
    )
    .bind(branch3)
    .bind(&tasks[2].id)
    .execute(&db)
    .await
    .unwrap();

    let final_res = auto_merge_remaining_completed_worktrees_for_run_with_resolver(
        &db, None, &run, None, 0,
    )
    .await
    .unwrap();
    assert!(final_res.conflicts.is_empty());
    assert_eq!(final_res.merged_task_keys, vec!["T3".to_string()]);
    assert!(is_branch_merged_into_head(repo_dir.to_str().unwrap(), &t3_sha));
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("heal_t3.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from t3\n"
    );
    assert!(get_teamwork_task(&db, &tasks[2].id).await.unwrap().worktree_merged);

    remove_worktree_if_exists(&repo_dir, &wt1);
    remove_worktree_if_exists(&repo_dir, &wt3);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn reconcile_blocks_staged_unstaged_and_untracked_dirty_worktrees_but_allows_ignored_files() {
    let repo_dir = init_temp_git_repo();
    std::fs::write(repo_dir.join(".gitignore"), "*.ignored\n").unwrap();
    run_git(&repo_dir, &["add", ".gitignore"]);
    run_git(&repo_dir, &["commit", "-m", "add gitignore"]);

    let wt_staged = std::env::temp_dir().join(format!("helix-tw-stg-{}", uuid::Uuid::new_v4()));
    let wt_unstaged = std::env::temp_dir().join(format!("helix-tw-uns-{}", uuid::Uuid::new_v4()));
    let wt_untracked = std::env::temp_dir().join(format!("helix-tw-unt-{}", uuid::Uuid::new_v4()));
    let wt_ignored = std::env::temp_dir().join(format!("helix-tw-ign-{}", uuid::Uuid::new_v4()));

    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "helix/tw-dirty-staged",
            wt_staged.to_str().unwrap(),
        ],
    );
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "helix/tw-dirty-unstaged",
            wt_unstaged.to_str().unwrap(),
        ],
    );
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "helix/tw-dirty-untracked",
            wt_untracked.to_str().unwrap(),
        ],
    );
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "helix/tw-clean-ignored",
            wt_ignored.to_str().unwrap(),
        ],
    );

    // 1. Staged file only
    std::fs::write(wt_staged.join("staged.txt"), "staged\n").unwrap();
    run_git(&wt_staged, &["add", "staged.txt"]);
    // 2. Unstaged modification to tracked file
    std::fs::write(wt_unstaged.join("README.md"), "modified\n").unwrap();
    // 3. Untracked non-ignored file
    std::fs::write(wt_untracked.join("untracked.txt"), "new\n").unwrap();
    // 4. Ignored file only (git status --porcelain is empty)
    std::fs::write(wt_ignored.join("scratch.ignored"), "ignored\n").unwrap();

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Dirty Kinds Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let parent = create_session(&db, Some(proj.id), "Parent".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Staged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Unstaged".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Untracked".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T4".into(),
                title: "Ignored Only".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
        ],
    )
    .await
    .unwrap();

    for (idx, br) in [
        "helix/tw-dirty-staged",
        "helix/tw-dirty-unstaged",
        "helix/tw-dirty-untracked",
        "helix/tw-clean-ignored",
    ]
    .iter()
    .enumerate()
    {
        sqlx::query(
            "UPDATE teamwork_tasks SET status = 'completed', worktree_branch = ?, worktree_merged = 0 WHERE id = ?",
        )
        .bind(br)
        .bind(&tasks[idx].id)
        .execute(&db)
        .await
        .unwrap();
    }

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let mut loaded = list_teamwork_tasks(&db, &run_id).await.unwrap();
    let reconciled = reconcile_run_worktree_merge_status(&db, None, &run, &mut loaded)
        .await
        .unwrap();

    assert_eq!(reconciled, vec!["T4".to_string()]);
    assert!(
        !loaded[0].worktree_merged,
        "staged changes must block merged=true"
    );
    assert!(
        !loaded[1].worktree_merged,
        "unstaged changes must block merged=true"
    );
    assert!(
        !loaded[2].worktree_merged,
        "untracked files must block merged=true"
    );
    assert!(
        loaded[3].worktree_merged,
        "gitignored files should not block merged=true"
    );

    remove_worktree_if_exists(&repo_dir, &wt_staged);
    remove_worktree_if_exists(&repo_dir, &wt_unstaged);
    remove_worktree_if_exists(&repo_dir, &wt_untracked);
    remove_worktree_if_exists(&repo_dir, &wt_ignored);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn mcp_report_task_result_completed_auto_commits_dirty_worktree_before_marking_completed() {
    let repo_dir = init_temp_git_repo();
    let wt_dir = std::env::temp_dir().join(format!("helix-tw-mcp-374-{}", uuid::Uuid::new_v4()));
    let branch = "helix/tw-mcp374-t1";
    run_git(
        &repo_dir,
        &["worktree", "add", "-b", branch, wt_dir.to_str().unwrap()],
    );

    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "MCP Report Commit Proj".into(),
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
    let worker_sess = create_session(&db, Some(proj.id), "Worker T1".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(branch)
        .bind(&worker_sess.id)
        .execute(&db)
        .await
        .unwrap();

    let run_id = insert_run_with_cfg(&db, &parent.id, &TeamworkRunConfig::default()).await;
    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "MCP Worker".into(),
            description: "".into(),
            acceptance_criteria: "".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: true,
        }],
    )
    .await
    .unwrap();

    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', worker_session_id = ?, worktree_branch = ? WHERE id = ?",
    )
    .bind(&worker_sess.id)
    .bind(branch)
    .bind(&tasks[0].id)
    .execute(&db)
    .await
    .unwrap();

    // Worker writes uncommitted edit and reports completion via MCP
    std::fs::write(wt_dir.join("mcp_deliverable.txt"), "delivered\n").unwrap();

    let srv = TeamworkMcpServer::start(db.clone()).await.unwrap();
    let worker_url = format!(
        "http://127.0.0.1:{}/mcp/run/{}/task/{}",
        srv.port, run_id, tasks[0].id
    );
    let client = reqwest::Client::new();
    let resp: Value = client
        .post(&worker_url)
        .bearer_auth(srv.bearer_token())
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Wrote deliverable"
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(resp["result"]["isError"].is_null(), "resp: {:?}", resp);

    // Worktree is already cleanly committed onto branch, branch is ahead of HEAD,
    // and snapshot reports completed + worktree_merged = false.
    assert!(run_git(&wt_dir, &["status", "--porcelain"]).is_empty());
    assert!(!is_branch_merged_into_head(
        repo_dir.to_str().unwrap(),
        branch
    ));
    let snap = get_teamwork_run_snapshot(&db, run_id).await.unwrap();
    assert_eq!(snap.tasks[0].status, "completed");
    assert!(!snap.tasks[0].worktree_merged);

    drop(srv);
    remove_worktree_if_exists(&repo_dir, &wt_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
}
