use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::captain::{build_captain_wakeup_prompt, CaptainChildEventKind};
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    create_project, create_session, delete_session, get_session, AcpSessionManager,
};
use helix_core::teamwork::engine::{
    auto_merge_remaining_completed_worktrees_for_run_with_resolver,
    auto_merge_upstream_worktrees_for_task, build_planner_prompt_with_context,
    ensure_teamwork_run_integration_worktree, execute_teamwork_dag,
    prepare_local_worker_workspace,
};
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_task, upsert_teamwork_tasks, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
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

fn init_temp_git_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-tw-int-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    run_git(&dir, &["init"]);
    run_git(&dir, &["config", "user.email", "test@example.com"]);
    run_git(&dir, &["config", "user.name", "Test User"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join(".gitignore"), ".helix-worktrees/\n").unwrap();
    std::fs::write(dir.join("README.md"), "base\n").unwrap();
    std::fs::write(dir.join("shared.txt"), "line1\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

async fn insert_run(db: &helix_core::db::Db, session_id: &str) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).unwrap();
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
async fn starting_teamwork_run_creates_isolated_integration_worktree_and_leaves_main_untouched() {
    let repo_dir = init_temp_git_repo();
    let main_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let main_head = run_git(&repo_dir, &["rev-parse", "HEAD"]);

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Integration WT Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, Some(proj.id), "Host".into(), None)
        .await
        .unwrap();
    let run_id = insert_run(&db, &host_session.id).await;

    let created = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap();
    let (wt_path, wt_branch) = created.expect("expected integration worktree in git repo");

    let short_run = &run_id[..8];
    assert_eq!(wt_branch, format!("helix/tw-{}", short_run));
    assert!(Path::new(&wt_path).exists());
    assert!(wt_path.contains(".helix-worktrees"));
    assert_eq!(
        run_git(Path::new(&wt_path), &["rev-parse", "--abbrev-ref", "HEAD"]),
        wt_branch
    );

    // Persisted on teamwork_runs
    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run.integration_worktree_path.as_deref(), Some(wt_path.as_str()));
    assert_eq!(run.integration_branch.as_deref(), Some(wt_branch.as_str()));

    // Attached to host session so UI branch badge, diff viewer, and cleanup work seamlessly
    let refreshed_host = get_session(&db, host_session.id.clone()).await.unwrap();
    assert_eq!(refreshed_host.worktree_path.as_deref(), Some(wt_path.as_str()));
    assert_eq!(
        refreshed_host.worktree_branch.as_deref(),
        Some(wt_branch.as_str())
    );

    // Main checkout is completely untouched
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]),
        main_branch
    );
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), main_head);
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());

    // Planner prompt references the run integration branch
    let planner_prompt = build_planner_prompt_with_context(
        "Ship feature",
        &TeamworkRunConfig::default(),
        &[],
        run.integration_branch.as_deref(),
    );
    assert!(planner_prompt.contains(&wt_branch));

    // Deleting the host session cleans up the clean, merged integration worktree
    delete_session(&db, &acp, host_session.id).await.unwrap();
    assert!(
        !Path::new(&wt_path).exists(),
        "integration worktree should be cleaned up when host session is deleted"
    );

    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn stage2_task_branches_off_integration_branch_merges_into_integration_and_stage3_qa_sees_it_while_main_stays_clean()
{
    let repo_dir = init_temp_git_repo();
    let main_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let main_head = run_git(&repo_dir, &["rev-parse", "HEAD"]);

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Multi-Stage Isolation Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, Some(proj.id.clone()), "Host".into(), None)
        .await
        .unwrap();
    let run_id = insert_run(&db, &host_session.id).await;

    let (int_wt_path, int_branch) =
        ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
            .await
            .unwrap()
            .expect("expected integration worktree");

    // Simulate Stage 1 commit already landed on integration_branch (ahead of main)
    std::fs::write(Path::new(&int_wt_path).join("stage1.txt"), "stage 1 output\n").unwrap();
    run_git(Path::new(&int_wt_path), &["add", "stage1.txt"]);
    run_git(Path::new(&int_wt_path), &["commit", "-m", "stage 1 commit"]);

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Stage 2 Implementation".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: true,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3".into(),
                title: "Stage 3 QA Verification".into(),
                description: "".into(),
                acceptance_criteria: "".into(),
                assigned_role: "tester".into(),
                agent_connection_id: None,
                depends_on: vec!["T2".into()],
                use_worktree: false,
            },
        ],
    )
    .await
    .unwrap();

    let run = get_teamwork_run(&db, &run_id).await.unwrap();

    // Stage 2: editing task with use_worktree = true
    let t2_worker = create_session(&db, Some(proj.id.clone()), "Worker T2".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&t2_worker.id)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let t2_wt_path = prepare_local_worker_workspace(
        None,
        &db,
        &acp,
        &run,
        &tasks[0],
        &t2_worker.id,
    )
    .await
    .expect("T2 should get a task worktree");

    // T2 worktree MUST be branched off integration_branch (so it already sees stage1.txt!)
    assert!(
        Path::new(&t2_wt_path).join("stage1.txt").exists(),
        "T2 task worktree must branch off integration_branch and see stage1.txt"
    );
    let t2_refreshed = get_teamwork_task(&db, &tasks[0].id).await.unwrap();
    let expected_t2_branch = format!("helix/tw-{}-t2", &run_id[..8]);
    assert_eq!(
        t2_refreshed.worktree_branch.as_deref(),
        Some(expected_t2_branch.as_str())
    );

    // Stage 2 writes a new file (uncommitted, to also exercise auto-commit before auto-merge)
    std::fs::write(Path::new(&t2_wt_path).join("stage2.rs"), "pub fn stage2() {}\n").unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Before Stage 3 starts, auto-merge merges T2 into integration_worktree_path (NOT main!)
    let t3_task = get_teamwork_task(&db, &tasks[1].id).await.unwrap();
    let merge_res = auto_merge_upstream_worktrees_for_task(&db, None, &run, &t3_task)
        .await
        .unwrap();
    assert_eq!(merge_res.merged_task_keys, vec!["T2".to_string()]);
    assert!(merge_res.conflicts.is_empty());

    // Integration worktree now has BOTH stage1.txt and stage2.rs
    assert!(Path::new(&int_wt_path).join("stage1.txt").exists());
    assert!(Path::new(&int_wt_path).join("stage2.rs").exists());
    assert_eq!(
        run_git(Path::new(&int_wt_path), &["rev-parse", "--abbrev-ref", "HEAD"]),
        int_branch
    );

    // Stage 3 QA task (use_worktree = false) gets cwd = integration_worktree_path
    let t3_worker = create_session(&db, Some(proj.id), "Worker T3 QA".into(), None)
        .await
        .unwrap();
    let t3_cwd = prepare_local_worker_workspace(
        None,
        &db,
        &acp,
        &run,
        &t3_task,
        &t3_worker.id,
    )
    .await
    .expect("T3 read-only QA task should resolve to integration_worktree_path");
    assert_eq!(t3_cwd, int_wt_path);
    assert_eq!(
        acp.session_working_dir_overrides
            .lock()
            .await
            .get(&t3_worker.id)
            .map(String::as_str),
        Some(int_wt_path.as_str())
    );
    assert!(Path::new(&t3_cwd).join("stage1.txt").exists());
    assert!(Path::new(&t3_cwd).join("stage2.rs").exists());

    // Main checkout remains 100% clean and untouched!
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]),
        main_branch
    );
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), main_head);
    assert!(run_git(&repo_dir, &["status", "--porcelain"]).is_empty());
    assert!(!repo_dir.join("stage1.txt").exists());
    assert!(!repo_dir.join("stage2.rs").exists());

    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &int_wt_path]);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn two_concurrent_teamwork_runs_are_isolated_from_each_other_and_from_main() {
    let repo_dir = init_temp_git_repo();
    let main_branch = run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let main_head = run_git(&repo_dir, &["rev-parse", "HEAD"]);

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Concurrent Runs Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let host_1 = create_session(&db, Some(proj.id.clone()), "Host Run 1".into(), None)
        .await
        .unwrap();
    let host_2 = create_session(&db, Some(proj.id.clone()), "Host Run 2".into(), None)
        .await
        .unwrap();
    let run_1_id = insert_run(&db, &host_1.id).await;
    let run_2_id = insert_run(&db, &host_2.id).await;

    let (int_1, int_2) = tokio::join!(
        ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_1_id),
        ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_2_id),
    );
    let (wt_1, br_1) = int_1.unwrap().expect("run 1 integration worktree");
    let (wt_2, br_2) = int_2.unwrap().expect("run 2 integration worktree");

    assert_ne!(wt_1, wt_2);
    assert_ne!(br_1, br_2);

    let tasks_1 = upsert_teamwork_tasks(
        &db,
        None,
        run_1_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Run 1 Edit".into(),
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
    let tasks_2 = upsert_teamwork_tasks(
        &db,
        None,
        run_2_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Run 2 Edit".into(),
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

    let run_1 = get_teamwork_run(&db, &run_1_id).await.unwrap();
    let run_2 = get_teamwork_run(&db, &run_2_id).await.unwrap();

    let w1 = create_session(&db, Some(proj.id.clone()), "R1 T1".into(), None)
        .await
        .unwrap();
    let w2 = create_session(&db, Some(proj.id), "R2 T1".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&w1.id)
        .bind(&tasks_1[0].id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&w2.id)
        .bind(&tasks_2[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Both runs edit the exact same file `shared.txt` with conflicting content in parallel!
    let t1_wt_1 = prepare_local_worker_workspace(None, &db, &acp, &run_1, &tasks_1[0], &w1.id)
        .await
        .unwrap();
    let t1_wt_2 = prepare_local_worker_workspace(None, &db, &acp, &run_2, &tasks_2[0], &w2.id)
        .await
        .unwrap();

    std::fs::write(Path::new(&t1_wt_1).join("shared.txt"), "from run 1\n").unwrap();
    std::fs::write(Path::new(&t1_wt_2).join("shared.txt"), "from run 2\n").unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id IN (?, ?)")
        .bind(&tasks_1[0].id)
        .bind(&tasks_2[0].id)
        .execute(&db)
        .await
        .unwrap();

    // Auto-merge both runs concurrently into their own integration worktrees
    let (res_1, res_2) = tokio::join!(
        auto_merge_remaining_completed_worktrees_for_run_with_resolver(
            &db, None, &run_1, None, 0
        ),
        auto_merge_remaining_completed_worktrees_for_run_with_resolver(
            &db, None, &run_2, None, 0
        ),
    );
    let res_1 = res_1.unwrap();
    let res_2 = res_2.unwrap();
    assert_eq!(res_1.merged_task_keys, vec!["T1".to_string()]);
    assert_eq!(res_2.merged_task_keys, vec!["T1".to_string()]);
    assert!(res_1.conflicts.is_empty());
    assert!(res_2.conflicts.is_empty());

    // Each run's integration worktree has ONLY its own changes
    assert_eq!(
        std::fs::read_to_string(Path::new(&wt_1).join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from run 1\n"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&wt_2).join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from run 2\n"
    );

    // Main checkout is completely untouched!
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"]),
        main_branch
    );
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), main_head);
    assert_eq!(
        std::fs::read_to_string(repo_dir.join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "line1\n"
    );

    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &wt_1]);
    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &wt_2]);
    let _ = std::fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn non_git_project_cleanly_noops_integration_worktree() {
    let non_git_dir = std::env::temp_dir().join(format!("helix-tw-nongit-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&non_git_dir).unwrap();

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "NonGit Proj".into(),
        "".into(),
        "".into(),
        non_git_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, Some(proj.id), "Host".into(), None)
        .await
        .unwrap();
    let run_id = insert_run(&db, &host_session.id).await;

    let res = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap();
    assert!(res.is_none());

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());

    let _ = std::fs::remove_dir_all(&non_git_dir);
}

#[tokio::test]
async fn session_without_explicit_working_dir_cleanly_noops_integration_worktree() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let host_session = create_session(&db, None, "Quick Chat Host".into(), None)
        .await
        .unwrap();
    let run_id = insert_run(&db, &host_session.id).await;

    let res = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap();
    assert!(
        res.is_none(),
        "Quick Chat with no project/agent working_dir must not create a worktree in current_dir()"
    );

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
}

#[tokio::test]
async fn teamwork_pause_on_merge_conflict_and_failure_enqueues_captain_wakeup_event() {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    // Keep buffered wakeups in memory long enough to inspect deterministically.
    acp.captain_manager.set_wakeup_debounce_ms(60_000);

    let proj = create_project(
        &db,
        "Captain Wakeup Proj".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Create a parent Captain session and a child Teamwork host session.
    let captain_session = create_session(&db, Some(proj.id.clone()), "Project Captain".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain_session.id)
        .execute(&db)
        .await
        .unwrap();

    let host_session = create_session(&db, Some(proj.id.clone()), "Teamwork Workstream".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_session.id)
        .bind(&host_session.id)
        .execute(&db)
        .await
        .unwrap();

    // Case 1: Teamwork run hits a worktree merge conflict and transitions to `paused`.
    let run_id = insert_run(&db, &host_session.id).await;
    let (int_wt_path, _int_branch) =
        ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
            .await
            .unwrap()
            .expect("expected integration worktree");

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "Conflicting Implementation".into(),
                description: "".into(),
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

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    let t1_worker = create_session(&db, Some(proj.id.clone()), "Worker T1".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE teamwork_tasks SET worker_session_id = ? WHERE id = ?")
        .bind(&t1_worker.id)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let t1_wt_path =
        prepare_local_worker_workspace(None, &db, &acp, &run, &tasks[0], &t1_worker.id)
            .await
            .expect("expected task worktree");

    // Create conflicting commits on T1's branch and on the run's integration branch.
    std::fs::write(Path::new(&t1_wt_path).join("shared.txt"), "from T1 branch\n").unwrap();
    run_git(Path::new(&t1_wt_path), &["add", "shared.txt"]);
    run_git(Path::new(&t1_wt_path), &["commit", "-m", "T1 edit"]);

    std::fs::write(Path::new(&int_wt_path).join("shared.txt"), "from integration\n").unwrap();
    run_git(Path::new(&int_wt_path), &["add", "shared.txt"]);
    run_git(Path::new(&int_wt_path), &["commit", "-m", "integration edit"]);

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let rec = RecordingSink::new();
    let sink: Arc<dyn EventSink> = rec.clone();

    // Run DAG: auto-merge for T1 -> T2 hits a conflict, blocks T2, pauses the run, and wakes Captain.
    execute_teamwork_dag(Some(sink.clone()), db.clone(), acp.clone(), run_id.clone()).await;

    let paused_run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(paused_run.status, "paused");
    assert!(paused_run
        .error
        .as_deref()
        .is_some_and(|e| e.contains("merge conflict")));

    let pending = acp.captain_manager.peek_pending_wakeups(&captain_session.id);
    assert_eq!(
        pending.len(),
        1,
        "expected Captain wakeup event when Teamwork run pauses on merge conflict"
    );
    let ev = &pending[0];
    assert_eq!(ev.captain_session_id, captain_session.id);
    assert_eq!(ev.child_session_id, host_session.id);
    assert_eq!(ev.event_kind, CaptainChildEventKind::Error);
    let summary = ev.summary.as_deref().unwrap_or("");
    assert!(summary.contains(&run_id), "summary missing run_id: {}", summary);
    assert!(
        summary.contains(&tasks[0].id),
        "summary missing conflicted task_id: {}",
        summary
    );
    assert!(
        summary.contains("merge conflict"),
        "summary missing conflict error detail: {}",
        summary
    );

    let wakeup_prompt = build_captain_wakeup_prompt(&pending);
    assert!(wakeup_prompt.contains("[Workspace Update] Captain Event Batch"));
    assert!(wakeup_prompt.contains(&run_id));
    assert!(wakeup_prompt.contains(&tasks[0].id));

    assert!(
        rec.events().iter().any(|(name, payload)| {
            name == "captain-child-event"
                && payload["captainSessionId"].as_str() == Some(captain_session.id.as_str())
                && payload["childSessionId"].as_str() == Some(host_session.id.as_str())
                && payload["summary"]
                    .as_str()
                    .is_some_and(|s| s.contains(&run_id) && s.contains(&tasks[0].id))
        }),
        "expected captain-child-event emitted on EventSink for paused Teamwork run"
    );

    // Case 2: Teamwork run transitions to `failed` (dependency deadlock) -> enqueues Captain wakeup.
    acp.captain_manager.clear_pending_wakeups(&captain_session.id);
    let deadlocked_run_id = insert_run(&db, &host_session.id).await;
    let now = Utc::now();
    let deadlocked_task_id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries, position, created_at, updated_at) VALUES (?, ?, 'T1', 'Cyclic Task', '', '', 'implementer', '[\"T1\"]', 'pending', 0, 0, 0, 1, 0, ?, ?)",
    )
    .bind(&deadlocked_task_id)
    .bind(&deadlocked_run_id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    execute_teamwork_dag(
        Some(sink.clone()),
        db.clone(),
        acp.clone(),
        deadlocked_run_id.clone(),
    )
    .await;

    let failed_run = get_teamwork_run(&db, &deadlocked_run_id).await.unwrap();
    assert_eq!(failed_run.status, "failed");

    let failed_wakeups = acp.captain_manager.peek_pending_wakeups(&captain_session.id);
    assert_eq!(
        failed_wakeups.len(),
        1,
        "expected Captain wakeup event when Teamwork run fails"
    );
    assert_eq!(failed_wakeups[0].event_kind, CaptainChildEventKind::Error);
    let failed_summary = failed_wakeups[0].summary.as_deref().unwrap_or("");
    assert!(
        failed_summary.contains(&deadlocked_run_id),
        "failed summary missing run_id: {}",
        failed_summary
    );
    assert!(
        failed_summary.contains("deadlock"),
        "failed summary missing error detail: {}",
        failed_summary
    );

    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &t1_wt_path]);
    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &int_wt_path]);
    let _ = std::fs::remove_dir_all(&repo_dir);
}
