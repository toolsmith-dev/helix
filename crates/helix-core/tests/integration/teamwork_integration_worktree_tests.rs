use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::captain::{build_captain_wakeup_prompt, CaptainChildEventKind};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{
    create_project, create_session, delete_session, get_session, update_ui_settings,
    AcpSessionManager, ActiveTurnEntry, CachedAcpSession,
};
use helix_core::teamwork::engine::{
    auto_merge_remaining_completed_worktrees_for_run_with_resolver,
    auto_merge_upstream_worktrees_for_task, build_planner_prompt_with_context,
    cancel_teamwork_run, cleanup_teamwork_run_integration_worktree,
    ensure_teamwork_run_integration_worktree, execute_teamwork_dag,
    inject_worktree_cleanup_failure_for_path, prepare_local_worker_workspace,
    resolve_run_working_dir,
};
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_task, upsert_teamwork_tasks, TeamworkRunConfig,
    UpsertTeamworkTaskInput,
};
use helix_core::ui_preferences::UiSettings;
use helix_core::worktree::local_branch_exists;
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

struct RunWorktreeFixture {
    repo_dir: PathBuf,
    db: Db,
    acp: Arc<AcpSessionManager>,
    host_session_id: String,
    run_id: String,
    wt_path: String,
    wt_branch: String,
}

impl Drop for RunWorktreeFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.repo_dir);
    }
}

async fn setup_run_with_integration_worktree(label: &str) -> RunWorktreeFixture {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        format!("{} Proj", label),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, Some(proj.id), format!("{} Host", label), None)
        .await
        .unwrap();
    let run_id = insert_run(&db, &host_session.id).await;
    let (wt_path, wt_branch) = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap()
        .expect("expected integration worktree");
    RunWorktreeFixture {
        repo_dir,
        db,
        acp,
        host_session_id: host_session.id,
        run_id,
        wt_path,
        wt_branch,
    }
}

struct HoldingTransport {
    closed: AtomicBool,
}

impl HoldingTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            closed: AtomicBool::new(false),
        })
    }
}

#[async_trait]
impl Transport for HoldingTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, _request: String) -> TransportResult<String> {
        Ok("{}".to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        _request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        Ok("{}".to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

fn cached_session_for_worktree(wt_path: &str, transport: Arc<dyn Transport>) -> CachedAcpSession {
    CachedAcpSession {
        agent_id: "test-agent".to_string(),
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-test".to_string(),
        config_options: Vec::new(),
        context_sent: false,
        needs_context_reinjection: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: false,
        supports_session_resume: false,
        supports_session_fork: false,
        working_dir: wt_path.to_string(),
        last_activity: Arc::new(Mutex::new(std::time::Instant::now())),
    }
}

fn active_turn_entry() -> ActiveTurnEntry {
    ActiveTurnEntry {
        turn_id: 1,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(Mutex::new(String::new())),
        streaming_thought: Arc::new(Mutex::new(String::new())),
        tool_calls: Arc::new(Mutex::new(Vec::new())),
        plan: Arc::new(Mutex::new(Vec::new())),
        subagents: Arc::new(Mutex::new(Vec::new())),
        compactions: Arc::new(Mutex::new(Vec::new())),
    }
}

async fn insert_cyclic_deadlock_task(db: &Db, run_id: &str) {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries, position, created_at, updated_at) VALUES (?, ?, 'T1', 'Cyclic Task', '', '', 'implementer', '[\"T1\"]', 'pending', 0, 0, 0, 1, 0, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(run_id)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();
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

async fn insert_run(db: &Db, session_id: &str) -> String {
    insert_run_with_config(db, session_id, &TeamworkRunConfig::default()).await
}

async fn insert_run_with_config(
    db: &Db,
    session_id: &str,
    config: &TeamworkRunConfig,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(config).unwrap();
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
async fn integration_worktree_includes_local_ahead_main_commits_missing_from_origin() {
    let root =
        std::env::temp_dir().join(format!("helix-tw-int-ahead-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let remote = root.join("remote.git");
    std::fs::create_dir_all(&remote).unwrap();
    run_git(&remote, &["init", "--bare"]);
    run_git(&remote, &["symbolic-ref", "HEAD", "refs/heads/main"]);

    let repo_dir = root.join("local");
    std::fs::create_dir_all(&repo_dir).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    run_git(&repo_dir, &["config", "user.email", "test@example.com"]);
    run_git(&repo_dir, &["config", "user.name", "Test User"]);
    run_git(&repo_dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(repo_dir.join(".gitignore"), ".helix-worktrees/\n").unwrap();
    std::fs::write(repo_dir.join("README.md"), "base\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "initial commit"]);
    run_git(
        &repo_dir,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    run_git(&repo_dir, &["push", "-u", "origin", "main"]);
    let origin_main_sha = run_git(&repo_dir, &["rev-parse", "origin/main"]);

    // Unpushed local commit on main: local main is strictly ahead of origin/main.
    std::fs::write(repo_dir.join("local-only.txt"), "unpushed local fix\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "local unpushed fix"]);
    let local_main_sha = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    assert_ne!(local_main_sha, origin_main_sha);
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "origin/main"]),
        origin_main_sha
    );

    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Local Ahead Integration Proj".into(),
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

    let (wt_path, _wt_branch) = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap()
        .expect("expected integration worktree");

    assert!(
        Path::new(&wt_path).join("local-only.txt").exists(),
        "integration worktree must include local unpushed commits"
    );
    assert_eq!(
        run_git(Path::new(&wt_path), &["rev-parse", "HEAD"]),
        local_main_sha,
        "integration worktree HEAD must match local main, not stale origin/main"
    );

    let _ = run_git(&repo_dir, &["worktree", "remove", "--force", &wt_path]);
    let _ = std::fs::remove_dir_all(&root);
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
async fn projectless_host_session_uses_run_config_project_for_integration_worktree_and_working_dir() {
    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        "Run Config Project".into(),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, None, "Workspace Captain".into(), None)
        .await
        .unwrap();
    let run_id = insert_run_with_config(
        &db,
        &host_session.id,
        &TeamworkRunConfig {
            project_id: Some(proj.id.clone()),
            ..Default::default()
        },
    )
    .await;

    let (wt_path, wt_branch) = ensure_teamwork_run_integration_worktree(None, &db, &acp, &run_id)
        .await
        .unwrap()
        .expect("expected integration worktree from run-config project");

    assert_eq!(wt_branch, format!("helix/tw-{}", &run_id[..8]));
    assert!(Path::new(&wt_path).exists());
    assert!(wt_path.contains(".helix-worktrees"));
    assert_eq!(
        std::fs::read_to_string(Path::new(&wt_path).join("README.md")).unwrap(),
        "base\n"
    );
    assert_eq!(
        run_git(Path::new(&wt_path), &["rev-parse", "--abbrev-ref", "HEAD"]),
        wt_branch
    );

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(
        run.integration_worktree_path.as_deref(),
        Some(wt_path.as_str())
    );
    assert_eq!(run.integration_branch.as_deref(), Some(wt_branch.as_str()));

    let refreshed_host = get_session(&db, host_session.id.clone()).await.unwrap();
    assert!(
        refreshed_host
            .worktree_path
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty(),
        "project-less host session must not be attached to the integration worktree"
    );
    assert!(
        refreshed_host
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
    );

    let working_dir = resolve_run_working_dir(&db, &run).await.unwrap();
    assert_eq!(working_dir, wt_path);

    // Non-git project: integration worktree cleanly no-ops, but run working dir still
    // resolves from the run-config project instead of falling back to ".".
    let non_git_dir =
        std::env::temp_dir().join(format!("helix-tw-nongit-runconfig-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&non_git_dir).unwrap();
    let second_proj = create_project(
        &db,
        "NonGit Run Config Project".into(),
        "".into(),
        "".into(),
        non_git_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let second_host = create_session(&db, None, "Workspace Captain 2".into(), None)
        .await
        .unwrap();
    let second_run_id = insert_run_with_config(
        &db,
        &second_host.id,
        &TeamworkRunConfig {
            project_id: Some(second_proj.id.clone()),
            ..Default::default()
        },
    )
    .await;

    let res = ensure_teamwork_run_integration_worktree(None, &db, &acp, &second_run_id)
        .await
        .unwrap();
    assert!(res.is_none());

    let second_run = get_teamwork_run(&db, &second_run_id).await.unwrap();
    assert!(second_run.integration_worktree_path.is_none());
    let second_working_dir = resolve_run_working_dir(&db, &second_run).await.unwrap();
    assert_eq!(second_working_dir, second_proj.working_dir);
    assert_ne!(second_working_dir, ".");

    let _ = std::fs::remove_dir_all(&non_git_dir);
    let _ = std::fs::remove_dir_all(&repo_dir);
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
    assert!(
        Path::new(&int_wt_path).exists(),
        "paused run must keep its integration worktree on disk"
    );
    assert_eq!(
        paused_run.integration_worktree_path.as_deref(),
        Some(int_wt_path.as_str())
    );
    assert_eq!(
        paused_run.integration_branch.as_deref(),
        Some(_int_branch.as_str())
    );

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

#[tokio::test]
async fn clean_integration_worktree_removed_on_completion_and_clears_db_and_host_session() {
    let fx = setup_run_with_integration_worktree("Completion").await;
    let repo_str = fx.repo_dir.to_string_lossy().to_string();
    assert!(local_branch_exists(&repo_str, &fx.wt_branch));

    execute_teamwork_dag(None, fx.db.clone(), fx.acp.clone(), fx.run_id.clone()).await;

    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(run.status, "completed");
    assert!(
        !Path::new(&fx.wt_path).exists(),
        "clean empty integration worktree must be removed on completion"
    );
    assert!(
        run.integration_worktree_path.is_none(),
        "teamwork_runs.integration_worktree_path must be cleared"
    );
    assert!(
        run.integration_branch.is_none(),
        "teamwork_runs.integration_branch must be cleared when the branch is deleted"
    );
    assert!(
        !local_branch_exists(&repo_str, &fx.wt_branch),
        "merged integration branch must be deleted"
    );
    let session = get_session(&fx.db, fx.host_session_id.clone()).await.unwrap();
    assert!(
        session.worktree_path.is_none(),
        "host session worktree_path must be cleared on removal"
    );
    assert!(
        session.worktree_branch.is_none(),
        "host session worktree_branch must be cleared on removal"
    );

    // Idempotent: a second cleanup pass on the already-cleaned run is a safe no-op.
    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;
    let after = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(after.status, "completed");
    assert!(after.integration_worktree_path.is_none());
}

#[tokio::test]
async fn clean_integration_worktree_removed_on_explicit_cancel_and_clears_db_and_host_session() {
    let fx = setup_run_with_integration_worktree("Cancel").await;
    let repo_str = fx.repo_dir.to_string_lossy().to_string();
    assert!(local_branch_exists(&repo_str, &fx.wt_branch));

    let cancelled = cancel_teamwork_run(None, fx.db.clone(), fx.acp.clone(), fx.run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        !Path::new(&fx.wt_path).exists(),
        "clean empty integration worktree must be removed on explicit cancel"
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
    assert!(!local_branch_exists(&repo_str, &fx.wt_branch));
    let session = get_session(&fx.db, fx.host_session_id.clone()).await.unwrap();
    assert!(session.worktree_path.is_none());
    assert!(session.worktree_branch.is_none());
}

#[tokio::test]
async fn dirty_or_commits_ahead_integration_worktree_is_preserved_on_cancel() {
    // Dirty worktree (uncommitted file)
    let dirty = setup_run_with_integration_worktree("Dirty").await;
    std::fs::write(Path::new(&dirty.wt_path).join("dirty.txt"), "uncommitted\n").unwrap();
    let cancelled = cancel_teamwork_run(None, dirty.db.clone(), dirty.acp.clone(), dirty.run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        Path::new(&dirty.wt_path).exists(),
        "dirty integration worktree must be preserved for inspection"
    );
    assert!(Path::new(&dirty.wt_path).join("dirty.txt").exists());
    let dirty_run = get_teamwork_run(&dirty.db, &dirty.run_id).await.unwrap();
    assert_eq!(
        dirty_run.integration_worktree_path.as_deref(),
        Some(dirty.wt_path.as_str())
    );
    assert_eq!(
        dirty_run.integration_branch.as_deref(),
        Some(dirty.wt_branch.as_str())
    );
    assert!(local_branch_exists(
        &dirty.repo_dir.to_string_lossy(),
        &dirty.wt_branch
    ));
    let dirty_session = get_session(&dirty.db, dirty.host_session_id.clone())
        .await
        .unwrap();
    assert_eq!(dirty_session.worktree_path.as_deref(), Some(dirty.wt_path.as_str()));
    assert_eq!(
        dirty_session.worktree_branch.as_deref(),
        Some(dirty.wt_branch.as_str())
    );

    // Commits ahead of base (unmerged) on the integration branch
    let ahead = setup_run_with_integration_worktree("Ahead").await;
    std::fs::write(Path::new(&ahead.wt_path).join("work.txt"), "feature work\n").unwrap();
    run_git(Path::new(&ahead.wt_path), &["add", "work.txt"]);
    run_git(Path::new(&ahead.wt_path), &["commit", "-m", "run work"]);
    let cancelled = cancel_teamwork_run(None, ahead.db.clone(), ahead.acp.clone(), ahead.run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        Path::new(&ahead.wt_path).exists(),
        "commits-ahead integration worktree must be preserved for inspection/PR"
    );
    assert!(Path::new(&ahead.wt_path).join("work.txt").exists());
    let ahead_run = get_teamwork_run(&ahead.db, &ahead.run_id).await.unwrap();
    assert_eq!(
        ahead_run.integration_worktree_path.as_deref(),
        Some(ahead.wt_path.as_str())
    );
    assert_eq!(
        ahead_run.integration_branch.as_deref(),
        Some(ahead.wt_branch.as_str())
    );
    assert!(local_branch_exists(
        &ahead.repo_dir.to_string_lossy(),
        &ahead.wt_branch
    ));
    let ahead_session = get_session(&ahead.db, ahead.host_session_id.clone())
        .await
        .unwrap();
    assert_eq!(ahead_session.worktree_path.as_deref(), Some(ahead.wt_path.as_str()));
    assert_eq!(
        ahead_session.worktree_branch.as_deref(),
        Some(ahead.wt_branch.as_str())
    );
}

#[tokio::test]
async fn auto_cleanup_preference_off_keeps_clean_integration_worktree() {
    let fx = setup_run_with_integration_worktree("PrefOff").await;
    update_ui_settings(
        &fx.db,
        UiSettings {
            auto_cleanup_merged_worktrees: false,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();

    let cancelled = cancel_teamwork_run(None, fx.db.clone(), fx.acp.clone(), fx.run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        Path::new(&fx.wt_path).exists(),
        "worktree must remain when autoCleanupMergedWorktrees is disabled"
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(run.integration_worktree_path.as_deref(), Some(fx.wt_path.as_str()));
    assert_eq!(run.integration_branch.as_deref(), Some(fx.wt_branch.as_str()));
    assert!(local_branch_exists(
        &fx.repo_dir.to_string_lossy(),
        &fx.wt_branch
    ));
    let session = get_session(&fx.db, fx.host_session_id.clone()).await.unwrap();
    assert_eq!(session.worktree_path.as_deref(), Some(fx.wt_path.as_str()));
    assert_eq!(session.worktree_branch.as_deref(), Some(fx.wt_branch.as_str()));

    // Re-enabling the preference allows a later cleanup pass to remove it.
    update_ui_settings(
        &fx.db,
        UiSettings {
            auto_cleanup_merged_worktrees: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;
    assert!(!Path::new(&fx.wt_path).exists());
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
}

#[tokio::test]
async fn awaiting_gate_run_keeps_integration_worktree() {
    let fx = setup_run_with_integration_worktree("Gate").await;
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, depends_on_json, status, use_worktree, worktree_merged, retry_count, max_retries, position, created_at, updated_at) VALUES (?, ?, 'T1', 'Manual Gate', '', '', 'implementer', '[]', 'awaiting_gate', 0, 0, 0, 1, 0, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&fx.run_id)
    .bind(&now)
    .bind(&now)
    .execute(&fx.db)
    .await
    .unwrap();

    execute_teamwork_dag(None, fx.db.clone(), fx.acp.clone(), fx.run_id.clone()).await;

    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(run.status, "awaiting_gate");
    assert!(
        Path::new(&fx.wt_path).exists(),
        "awaiting_gate run must keep its integration worktree"
    );
    assert_eq!(run.integration_worktree_path.as_deref(), Some(fx.wt_path.as_str()));
    assert_eq!(run.integration_branch.as_deref(), Some(fx.wt_branch.as_str()));
    assert!(local_branch_exists(
        &fx.repo_dir.to_string_lossy(),
        &fx.wt_branch
    ));
    let session = get_session(&fx.db, fx.host_session_id.clone()).await.unwrap();
    assert_eq!(session.worktree_path.as_deref(), Some(fx.wt_path.as_str()));
    assert_eq!(session.worktree_branch.as_deref(), Some(fx.wt_branch.as_str()));
}

#[tokio::test]
async fn run_cleanup_never_clobbers_host_session_with_different_worktree() {
    let fx = setup_run_with_integration_worktree("OtherWT").await;
    let other_wt = fx
        .repo_dir
        .join(".helix-worktrees")
        .join("other-session-wt");
    let other_wt_str = other_wt.to_string_lossy().to_string();
    sqlx::query(
        "UPDATE sessions SET worktree_path = ?, worktree_branch = ?, acp_session_id = ? WHERE id = ?",
    )
    .bind(&other_wt_str)
    .bind("helix/other-session")
    .bind("acp-keep-me")
    .bind(&fx.host_session_id)
    .execute(&fx.db)
    .await
    .unwrap();

    let cancelled = cancel_teamwork_run(None, fx.db.clone(), fx.acp.clone(), fx.run_id.clone())
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        !Path::new(&fx.wt_path).exists(),
        "integration worktree itself should still be removed"
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    let session = get_session(&fx.db, fx.host_session_id.clone()).await.unwrap();
    assert_eq!(session.worktree_path.as_deref(), Some(other_wt_str.as_str()));
    assert_eq!(session.worktree_branch.as_deref(), Some("helix/other-session"));
    assert_eq!(session.acp_session_id.as_deref(), Some("acp-keep-me"));
}

#[tokio::test]
async fn cleanup_handles_remote_runs_and_missing_worktree_metadata() {
    // Remote runs have no local integration worktree and must be left untouched.
    let remote = setup_run_with_integration_worktree("Remote").await;
    sqlx::query("UPDATE teamwork_runs SET remote_run_id = 'remote-run-1' WHERE id = ?")
        .bind(&remote.run_id)
        .execute(&remote.db)
        .await
        .unwrap();
    cleanup_teamwork_run_integration_worktree(&remote.db, None, Some(&remote.acp), &remote.run_id)
        .await;
    assert!(
        Path::new(&remote.wt_path).exists(),
        "remote run cleanup must not touch local worktrees"
    );
    let remote_run = get_teamwork_run(&remote.db, &remote.run_id).await.unwrap();
    assert_eq!(
        remote_run.integration_worktree_path.as_deref(),
        Some(remote.wt_path.as_str())
    );

    // Already-missing worktree directory: clears run + host session metadata and deletes merged branch.
    let missing = setup_run_with_integration_worktree("Missing").await;
    std::fs::remove_dir_all(&missing.wt_path).unwrap();
    cleanup_teamwork_run_integration_worktree(&missing.db, None, Some(&missing.acp), &missing.run_id)
        .await;
    assert!(!Path::new(&missing.wt_path).exists());
    let missing_run = get_teamwork_run(&missing.db, &missing.run_id).await.unwrap();
    assert!(missing_run.integration_worktree_path.is_none());
    assert!(missing_run.integration_branch.is_none());
    assert!(!local_branch_exists(
        &missing.repo_dir.to_string_lossy(),
        &missing.wt_branch
    ));
    let missing_session = get_session(&missing.db, missing.host_session_id.clone())
        .await
        .unwrap();
    assert!(missing_session.worktree_path.is_none());
    assert!(missing_session.worktree_branch.is_none());
}

#[tokio::test]
async fn failed_run_applies_same_safe_cleanup_rule() {
    // Clean empty worktree on a failed run is removed.
    let clean = setup_run_with_integration_worktree("FailedClean").await;
    insert_cyclic_deadlock_task(&clean.db, &clean.run_id).await;
    execute_teamwork_dag(None, clean.db.clone(), clean.acp.clone(), clean.run_id.clone()).await;
    let failed = get_teamwork_run(&clean.db, &clean.run_id).await.unwrap();
    assert_eq!(failed.status, "failed");
    assert!(
        !Path::new(&clean.wt_path).exists(),
        "clean empty failed-run integration worktree should be removed"
    );
    assert!(failed.integration_worktree_path.is_none());
    assert!(failed.integration_branch.is_none());
    let failed_session = get_session(&clean.db, clean.host_session_id.clone())
        .await
        .unwrap();
    assert!(failed_session.worktree_path.is_none());
    assert!(failed_session.worktree_branch.is_none());

    // Dirty worktree on a failed run is preserved for inspection.
    let dirty = setup_run_with_integration_worktree("FailedDirty").await;
    std::fs::write(Path::new(&dirty.wt_path).join("inspect.txt"), "keep\n").unwrap();
    insert_cyclic_deadlock_task(&dirty.db, &dirty.run_id).await;
    execute_teamwork_dag(None, dirty.db.clone(), dirty.acp.clone(), dirty.run_id.clone()).await;
    let failed = get_teamwork_run(&dirty.db, &dirty.run_id).await.unwrap();
    assert_eq!(failed.status, "failed");
    assert!(
        Path::new(&dirty.wt_path).exists(),
        "dirty failed-run integration worktree must be preserved"
    );
    assert_eq!(
        failed.integration_worktree_path.as_deref(),
        Some(dirty.wt_path.as_str())
    );
    assert_eq!(
        failed.integration_branch.as_deref(),
        Some(dirty.wt_branch.as_str())
    );
    let dirty_session = get_session(&dirty.db, dirty.host_session_id.clone())
        .await
        .unwrap();
    assert_eq!(dirty_session.worktree_path.as_deref(), Some(dirty.wt_path.as_str()));
}

#[cfg(windows)]
fn echo_cmd(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn echo_cmd(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

fn build_check_human_gate_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Gate Cleanup Pipeline
version: 1
mode: strict
stages:
  - id: verify
    name: Verify
    steps:
      - id: ok_check
        kind: check
        title: Passing Check
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 60
  - id: approval
    name: Approval
    steps:
      - id: approve_gate
        kind: human_gate
        title: Approve
        prompt: Approve this run.
        actions:
          approve:
            label: Approve
            next: continue
          reject:
            label: Abort
            next: cancel
  - id: ship
    name: Ship
    steps:
      - id: after_gate
        kind: check
        title: After Gate
        command: "{cmd_after}"
        expect: exit_0
        timeoutSeconds: 60
"#,
        slug = slug,
        cmd = echo_cmd("CHECK_OK").replace('"', "\\\""),
        cmd_after = echo_cmd("AFTER_OK").replace('"', "\\\""),
    )
}

/// Records every `teamwork:run_updated` payload emitted with a terminal status so tests can
/// assert cleanup had already settled at the exact instant the terminal status was exposed.
#[derive(Default)]
struct TerminalRunEventSink {
    terminal_events: Mutex<Vec<Value>>,
}

impl TerminalRunEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn terminal_events_for(&self, run_id: &str) -> Vec<Value> {
        self.terminal_events
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p["id"].as_str() == Some(run_id))
            .cloned()
            .collect()
    }
}

impl EventSink for TerminalRunEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == "teamwork:run_updated"
            && matches!(
                payload["status"].as_str(),
                Some("completed" | "failed" | "cancelled")
            )
        {
            self.terminal_events.lock().unwrap().push(payload);
        }
    }
}

struct GateWorkflowFixture {
    repo_dir: PathBuf,
    db: Db,
    acp: Arc<AcpSessionManager>,
    host_session_id: String,
    run_id: String,
    gate_task_id: String,
    wt_path: String,
    wt_branch: String,
}

impl Drop for GateWorkflowFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.repo_dir);
    }
}

async fn setup_check_gate_check_workflow(label: &str) -> GateWorkflowFixture {
    use helix_core::teamwork::get_teamwork_run_snapshot;
    use helix_core::workflows::{
        compile_and_persist_workflow_run, save_workflow, SaveWorkflowInput, StartWorkflowRunInput,
        WorkflowFormat, WorkflowTargetScope,
    };
    use std::collections::BTreeMap;

    let repo_dir = init_temp_git_repo();
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let proj = create_project(
        &db,
        format!("{} Proj", label),
        "".into(),
        "".into(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let host_session = create_session(&db, Some(proj.id.clone()), format!("{} Host", label), None)
        .await
        .unwrap();
    let slug = format!("gate-cleanup-{}", label.to_lowercase());
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some(slug.clone()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_check_human_gate_workflow_yaml(&slug),
        },
    )
    .await
    .unwrap();
    let (run, _tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: host_session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(proj.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .unwrap();

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let paused = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .unwrap();
    assert_eq!(paused.run.status, "awaiting_gate");
    let wt_path = paused
        .run
        .integration_worktree_path
        .clone()
        .expect("integration worktree path");
    let wt_branch = paused
        .run
        .integration_branch
        .clone()
        .expect("integration branch");
    assert!(Path::new(&wt_path).exists());
    assert!(local_branch_exists(&repo_dir.to_string_lossy(), &wt_branch));
    let gate_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_gate")
        .expect("approve_gate task");
    GateWorkflowFixture {
        repo_dir,
        db,
        acp,
        host_session_id: host_session.id,
        run_id: run.id,
        gate_task_id: gate_task.id.clone(),
        wt_path,
        wt_branch,
    }
}

async fn wait_for_terminal_run(db: &Db, run_id: &str) -> helix_core::teamwork::TeamworkRun {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
    loop {
        let run = get_teamwork_run(db, run_id).await.unwrap();
        if helix_core::teamwork::engine::is_terminal_run_status(&run.status) {
            return run;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for terminal run status; current={}",
            run.status
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

async fn assert_terminal_event_saw_clean_run(sink: &TerminalRunEventSink, run_id: &str) {
    // `wait_for_terminal_run` observes the committed DB status, which can be visible
    // before the runner task emits the matching event on a loaded host. Poll briefly
    // for the event, then assert its payload carries the cleaned integration metadata.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let events = loop {
        let events = sink.terminal_events_for(run_id);
        if !events.is_empty() {
            break events;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "expected at least one terminal teamwork:run_updated event"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    for ev in events {
        assert!(
            ev.get("integration_worktree_path").is_some()
                && ev["integration_worktree_path"].is_null(),
            "terminal run event must only be emitted after cleanup cleared integration_worktree_path: {}",
            ev
        );
        assert!(
            ev["integration_branch"].is_null(),
            "terminal run event must only be emitted after cleanup cleared integration_branch: {}",
            ev
        );
    }
}

#[tokio::test]
async fn human_gate_approved_check_workflow_cleans_integration_worktree_and_branch() {
    use helix_core::teamwork::engine::resolve_workflow_gate;
    use helix_core::teamwork::ResolveWorkflowGateInput;

    let fx = setup_check_gate_check_workflow("Approve").await;
    let repo_str = fx.repo_dir.to_string_lossy().to_string();
    let sink = TerminalRunEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        fx.db.clone(),
        fx.acp.clone(),
        ResolveWorkflowGateInput {
            run_id: fx.run_id.clone(),
            task_id: fx.gate_task_id.clone(),
            decision: "approve".to_string(),
            note: Some("looks good".to_string()),
            route_to: None,
        },
    )
    .await
    .unwrap();
    assert!(!res.already_resolved);
    assert_eq!(res.decision, "approve");

    let completed = wait_for_terminal_run(&fx.db, &fx.run_id).await;
    assert_eq!(completed.status, "completed");

    // Deterministic ordering check: the terminal `completed` event itself must carry the
    // cleared integration metadata (cleanup runs before the terminal transition is exposed).
    assert_terminal_event_saw_clean_run(&sink, &fx.run_id).await;

    assert!(
        !Path::new(&fx.wt_path).exists(),
        "clean integration worktree must be removed after gate-approved completion"
    );
    assert!(completed.integration_worktree_path.is_none());
    assert!(completed.integration_branch.is_none());
    assert!(
        !local_branch_exists(&repo_str, &fx.wt_branch),
        "merged integration branch must be deleted after gate-approved completion"
    );
    let session = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    assert!(session.worktree_path.is_none());
    assert!(session.worktree_branch.is_none());

    // Idempotent: a second cleanup pass on the already-cleaned run is a safe no-op.
    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;
    let after = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(after.status, "completed");
    assert!(after.integration_worktree_path.is_none());
}

#[tokio::test]
async fn human_gate_aborted_check_workflow_cleans_integration_worktree_and_branch() {
    use helix_core::teamwork::engine::resolve_workflow_gate;
    use helix_core::teamwork::ResolveWorkflowGateInput;

    let fx = setup_check_gate_check_workflow("Abort").await;
    let repo_str = fx.repo_dir.to_string_lossy().to_string();
    let sink = TerminalRunEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        fx.db.clone(),
        fx.acp.clone(),
        ResolveWorkflowGateInput {
            run_id: fx.run_id.clone(),
            task_id: fx.gate_task_id.clone(),
            decision: "abort".to_string(),
            note: Some("not shipping".to_string()),
            route_to: None,
        },
    )
    .await
    .unwrap();
    assert!(!res.already_resolved);
    assert_eq!(res.decision, "abort");
    assert_eq!(res.run_status, "cancelled");

    let cancelled = wait_for_terminal_run(&fx.db, &fx.run_id).await;
    assert_eq!(cancelled.status, "cancelled");
    assert_terminal_event_saw_clean_run(&sink, &fx.run_id).await;

    assert!(
        !Path::new(&fx.wt_path).exists(),
        "clean integration worktree must be removed after gate abort"
    );
    assert!(cancelled.integration_worktree_path.is_none());
    assert!(cancelled.integration_branch.is_none());
    assert!(
        !local_branch_exists(&repo_str, &fx.wt_branch),
        "merged integration branch must be deleted after gate abort"
    );
    let session = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    assert!(session.worktree_path.is_none());
    assert!(session.worktree_branch.is_none());
}

#[tokio::test]
async fn human_gate_approved_dirty_integration_worktree_is_preserved() {
    use helix_core::teamwork::engine::resolve_workflow_gate;
    use helix_core::teamwork::ResolveWorkflowGateInput;

    let fx = setup_check_gate_check_workflow("DirtyGate").await;
    let repo_str = fx.repo_dir.to_string_lossy().to_string();
    std::fs::write(Path::new(&fx.wt_path).join("inspect.txt"), "uncommitted\n").unwrap();

    resolve_workflow_gate(
        None,
        fx.db.clone(),
        fx.acp.clone(),
        ResolveWorkflowGateInput {
            run_id: fx.run_id.clone(),
            task_id: fx.gate_task_id.clone(),
            decision: "approve".to_string(),
            note: None,
            route_to: None,
        },
    )
    .await
    .unwrap();

    let completed = wait_for_terminal_run(&fx.db, &fx.run_id).await;
    assert_eq!(completed.status, "completed");
    assert!(
        Path::new(&fx.wt_path).exists(),
        "dirty integration worktree must be preserved even after gate-approved completion"
    );
    assert!(Path::new(&fx.wt_path).join("inspect.txt").exists());
    assert_eq!(
        completed.integration_worktree_path.as_deref(),
        Some(fx.wt_path.as_str())
    );
    assert_eq!(
        completed.integration_branch.as_deref(),
        Some(fx.wt_branch.as_str())
    );
    assert!(local_branch_exists(&repo_str, &fx.wt_branch));
    let session = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    assert_eq!(session.worktree_path.as_deref(), Some(fx.wt_path.as_str()));
    assert_eq!(
        session.worktree_branch.as_deref(),
        Some(fx.wt_branch.as_str())
    );
}

struct ResolveOnGateAwaitingSink {
    db: Db,
    acp: Arc<AcpSessionManager>,
    delay_ms: u64,
    triggered: std::sync::atomic::AtomicBool,
    shared_sink: std::sync::OnceLock<std::sync::Weak<dyn EventSink>>,
    terminal_events: Mutex<Vec<Value>>,
    observed_worktree: Mutex<Option<(String, String)>>,
}

impl EventSink for ResolveOnGateAwaitingSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == "teamwork:run_updated" {
            if let (Some(wt), Some(br)) = (
                payload["integration_worktree_path"].as_str(),
                payload["integration_branch"].as_str(),
            ) {
                *self.observed_worktree.lock().unwrap() = Some((wt.to_string(), br.to_string()));
            }
            if matches!(
                payload["status"].as_str(),
                Some("completed" | "failed" | "cancelled")
            ) {
                self.terminal_events.lock().unwrap().push(payload.clone());
            }
        }
        if event == "workflow-gate-awaiting"
            && !self.triggered.swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            let run_id = payload["runId"].as_str().unwrap_or_default().to_string();
            let task_id = payload["taskId"].as_str().unwrap_or_default().to_string();
            let db = self.db.clone();
            let acp = self.acp.clone();
            let delay_ms = self.delay_ms;
            // Mirror production, where the same global sink is passed to the DAG and to
            // `resolve_workflow_gate`: whichever DAG finishes the run (original or
            // resolver-resumed) must emit its terminal event through this sink.
            let shared_sink = self
                .shared_sink
                .get()
                .expect("shared sink set before DAG execution")
                .upgrade();
            tokio::spawn(async move {
                if delay_ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                }
                let _ = helix_core::teamwork::engine::resolve_workflow_gate(
                    shared_sink,
                    db,
                    acp,
                    helix_core::teamwork::ResolveWorkflowGateInput {
                        run_id,
                        task_id,
                        decision: "approve".to_string(),
                        note: Some("fast-race".to_string()),
                        route_to: None,
                    },
                )
                .await;
            });
        }
    }
}

#[tokio::test]
async fn fast_gate_approve_on_check_workflow_cleans_integration_worktree() {
    use helix_core::teamwork::get_teamwork_run_snapshot;
    use helix_core::workflows::{
        compile_and_persist_workflow_run, save_workflow, SaveWorkflowInput, StartWorkflowRunInput,
        WorkflowFormat, WorkflowTargetScope,
    };
    use std::collections::BTreeMap;

    for (idx, delay_ms) in [0u64, 0, 1, 2, 5].into_iter().enumerate() {
        let repo_dir = init_temp_git_repo();
        let repo_str = repo_dir.to_string_lossy().to_string();
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let proj = create_project(
            &db,
            format!("Fast Gate Proj {}", idx),
            "".into(),
            "".into(),
            repo_str.clone(),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let host_session = create_session(&db, Some(proj.id.clone()), "Host".into(), None)
            .await
            .unwrap();
        let slug = format!("fast-gate-cleanup-{}", idx);
        let saved = save_workflow(
            &db,
            SaveWorkflowInput {
                target_scope: WorkflowTargetScope::Workspace,
                project_id: Some(proj.id.clone()),
                slug: Some(slug.clone()),
                workflow_id: None,
                format: Some(WorkflowFormat::Yaml),
                raw_content: build_check_human_gate_workflow_yaml(&slug),
            },
        )
        .await
        .unwrap();
        let (run, _tasks) = compile_and_persist_workflow_run(
            None,
            &db,
            &StartWorkflowRunInput {
                session_id: host_session.id.clone(),
                workflow_id: saved.summary.workflow_id.clone(),
                inputs: BTreeMap::new(),
                project_id: Some(proj.id.clone()),
                preset_id: None,
                worker_node_id: None,
                goal_override: None,
                agent_connection_id: None,
                config_options: None,
                binding_policy_override: None,
                working_dir: None,
            },
        )
        .await
        .unwrap();
        let sink = Arc::new(ResolveOnGateAwaitingSink {
            db: db.clone(),
            acp: acp.clone(),
            delay_ms,
            triggered: std::sync::atomic::AtomicBool::new(false),
            shared_sink: std::sync::OnceLock::new(),
            terminal_events: Mutex::new(Vec::new()),
            observed_worktree: Mutex::new(None),
        });
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        sink.shared_sink
            .set(Arc::downgrade(&sink_dyn))
            .expect("shared sink set once");
        execute_teamwork_dag(Some(sink_dyn), db.clone(), acp.clone(), run.id.clone()).await;

        let completed = wait_for_terminal_run(&db, &run.id).await;
        assert_eq!(
            completed.status, "completed",
            "idx={} delay={}ms",
            idx, delay_ms
        );
        let events = sink.terminal_events.lock().unwrap().clone();
        let ev = events
            .iter()
            .rev()
            .find(|p| p["id"].as_str() == Some(run.id.as_str()))
            .expect("completed event");
        assert!(
            ev.get("integration_worktree_path").is_some()
                && ev["integration_worktree_path"].is_null()
                && ev.get("integration_branch").is_some()
                && ev["integration_branch"].is_null(),
            "idx={} delay={}ms: terminal event emitted before cleanup: {}",
            idx,
            delay_ms,
            ev
        );
        let snap = get_teamwork_run_snapshot(&db, run.id.clone())
            .await
            .unwrap();
        assert!(snap.run.integration_worktree_path.is_none());
        let (wt_path, wt_branch) = sink
            .observed_worktree
            .lock()
            .unwrap()
            .clone()
            .expect("observed integration worktree before completion");
        assert!(
            !Path::new(&wt_path).exists(),
            "idx={} delay={}ms: clean integration worktree must be removed after completion",
            idx,
            delay_ms
        );
        assert!(
            !local_branch_exists(&repo_str, &wt_branch),
            "idx={} delay={}ms: merged integration branch must be deleted after completion",
            idx,
            delay_ms
        );
        let _ = std::fs::remove_dir_all(&repo_dir);
    }
}

#[tokio::test]
async fn idle_cached_acp_child_holding_integration_worktree_is_evicted_before_removal() {
    let fx = setup_run_with_integration_worktree("EvictIdleChild").await;
    let transport = HoldingTransport::new();
    fx.acp.sessions.lock().await.insert(
        fx.host_session_id.clone(),
        cached_session_for_worktree(&fx.wt_path, transport.clone()),
    );
    assert!(!transport.closed.load(Ordering::SeqCst));

    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;

    assert!(
        transport.closed.load(Ordering::SeqCst),
        "cached ACP child referencing the worktree must be closed before removal"
    );
    assert!(
        !Path::new(&fx.wt_path).exists(),
        "integration worktree must be removed even when a live cached ACP child held it"
    );
    assert!(
        !local_branch_exists(&fx.repo_dir.to_string_lossy(), &fx.wt_branch),
        "merged integration branch must be deleted"
    );
    assert!(
        fx.acp.sessions.lock().await.get(&fx.host_session_id).is_none(),
        "evicted cached session must be removed from the ACP session cache"
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
    let session = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    assert!(session.worktree_path.is_none());
    assert!(session.worktree_branch.is_none());
    assert!(fx.acp.deferred_worktree_cleanups.lock().await.is_empty());
}

#[tokio::test]
async fn sharing_violation_failure_is_retried_then_cleanup_succeeds() {
    let fx = setup_run_with_integration_worktree("SharedViolation").await;
    inject_worktree_cleanup_failure_for_path(&fx.wt_path, 1);

    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;

    assert!(
        !Path::new(&fx.wt_path).exists(),
        "cleanup must retry a single Windows sharing violation and remove the worktree"
    );
    assert!(!local_branch_exists(
        &fx.repo_dir.to_string_lossy(),
        &fx.wt_branch
    ));
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
    assert!(fx.acp.deferred_worktree_cleanups.lock().await.is_empty());
}

#[tokio::test]
async fn persistent_sharing_violation_records_deferred_cleanup_and_retries_boundedly() {
    let fx = setup_run_with_integration_worktree("PersistentLock").await;
    inject_worktree_cleanup_failure_for_path(&fx.wt_path, 100);

    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;

    assert!(
        Path::new(&fx.wt_path).exists(),
        "worktree must remain when removal keeps failing with sharing violations"
    );
    let deferred = fx
        .acp
        .deferred_worktree_cleanups
        .lock()
        .await
        .get(&fx.run_id)
        .cloned()
        .expect("deferred cleanup must be recorded, not silently dropped");
    assert!(
        deferred.reason.contains("os error 32") || deferred.reason.contains("sharing violation"),
        "deferred reason should preserve the underlying lock error: {}",
        deferred.reason
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(
        run.integration_worktree_path.as_deref(),
        Some(fx.wt_path.as_str())
    );

    // Clear the simulated lock and retry the recorded deferred cleanup.
    inject_worktree_cleanup_failure_for_path(&fx.wt_path, 0);
    fx.acp.retry_deferred_worktree_cleanups().await;
    assert!(!Path::new(&fx.wt_path).exists());
    assert!(fx.acp.deferred_worktree_cleanups.lock().await.is_empty());
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
}

#[tokio::test]
async fn deferred_cleanup_completes_after_active_child_terminates() {
    let fx = setup_run_with_integration_worktree("DeferredActiveChild").await;
    let transport = HoldingTransport::new();
    fx.acp.sessions.lock().await.insert(
        fx.host_session_id.clone(),
        cached_session_for_worktree(&fx.wt_path, transport.clone()),
    );
    fx.acp
        .active_turns
        .lock()
        .unwrap()
        .insert(fx.host_session_id.clone(), active_turn_entry());

    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;

    assert!(
        Path::new(&fx.wt_path).exists(),
        "worktree must not be removed while a referencing session has an active turn"
    );
    assert!(
        !transport.closed.load(Ordering::SeqCst),
        "active child must not be evicted mid-turn"
    );
    assert!(
        fx.acp
            .deferred_worktree_cleanups
            .lock()
            .await
            .contains_key(&fx.run_id),
        "deferred cleanup must be recorded while the active turn blocks cleanup"
    );

    // Active child terminates: its turn ends while the cached ACP client is still open.
    fx.acp
        .active_turns
        .lock()
        .unwrap()
        .remove(&fx.host_session_id);
    fx.acp.retry_deferred_worktree_cleanups().await;

    assert!(
        transport.closed.load(Ordering::SeqCst),
        "idle cached ACP child must be evicted during deferred retry"
    );
    assert!(!Path::new(&fx.wt_path).exists());
    assert!(!local_branch_exists(
        &fx.repo_dir.to_string_lossy(),
        &fx.wt_branch
    ));
    assert!(fx.acp.sessions.lock().await.get(&fx.host_session_id).is_none());
    assert!(fx.acp.deferred_worktree_cleanups.lock().await.is_empty());
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert!(run.integration_worktree_path.is_none());
    assert!(run.integration_branch.is_none());
    let session = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    assert!(session.worktree_path.is_none());
    assert!(session.worktree_branch.is_none());
}

#[tokio::test]
async fn terminal_cleanup_evicts_live_task_worktree_child_and_removes_merged_task_worktree() {
    let fx = setup_run_with_integration_worktree("TaskWorktreeChild").await;
    let host = get_session(&fx.db, fx.host_session_id.clone())
        .await
        .unwrap();
    let worker = create_session(
        &fx.db,
        host.project_id.clone(),
        "Worker T1".to_string(),
        None,
    )
    .await
    .unwrap();

    // Make an integration branch commit ahead of main so the integration worktree must be
    // preserved (safety invariant), while the task worktree branch is merged into it.
    std::fs::write(Path::new(&fx.wt_path).join("feature.txt"), "feature\n").unwrap();
    run_git(Path::new(&fx.wt_path), &["add", "feature.txt"]);
    run_git(
        Path::new(&fx.wt_path),
        &["commit", "-m", "integration work"],
    );
    let task_branch = format!("helix/tw-{}-t1", &fx.run_id[..8]);
    let task_wt = fx
        .repo_dir
        .join(".helix-worktrees")
        .join(format!("helix-tw-{}-t1", &fx.run_id[..8]));
    let task_wt_str = task_wt.to_string_lossy().to_string();
    run_git(
        Path::new(&fx.wt_path),
        &["worktree", "add", "-b", &task_branch, &task_wt_str],
    );
    sqlx::query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .bind(&task_wt_str)
        .bind(&task_branch)
        .bind(&worker.id)
        .execute(&fx.db)
        .await
        .unwrap();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, depends_on_json, status, use_worktree, worktree_branch, worker_session_id, worktree_merged, retry_count, max_retries, position, created_at, updated_at) VALUES (?, ?, 'T1', 'Task worktree', '', '', 'implementer', '[]', 'completed', 1, ?, ?, 1, 0, 1, 0, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&fx.run_id)
    .bind(&task_branch)
    .bind(&worker.id)
    .bind(&now)
    .bind(&now)
    .execute(&fx.db)
    .await
    .unwrap();

    let transport = HoldingTransport::new();
    fx.acp.sessions.lock().await.insert(
        worker.id.clone(),
        cached_session_for_worktree(&task_wt_str, transport.clone()),
    );

    cleanup_teamwork_run_integration_worktree(&fx.db, None, Some(&fx.acp), &fx.run_id).await;

    assert!(
        transport.closed.load(Ordering::SeqCst),
        "cached ACP child holding the task worktree must be evicted"
    );
    assert!(
        !task_wt.exists(),
        "merged task worktree must be removed by terminal cleanup"
    );
    assert!(!local_branch_exists(
        &fx.wt_path,
        &task_branch
    ));
    let worker = get_session(&fx.db, worker.id.clone()).await.unwrap();
    assert!(worker.worktree_path.is_none());
    assert!(fx.acp.sessions.lock().await.get(&worker.id).is_none());
    assert!(
        Path::new(&fx.wt_path).exists(),
        "integration worktree with commits ahead of main must be preserved"
    );
    let run = get_teamwork_run(&fx.db, &fx.run_id).await.unwrap();
    assert_eq!(
        run.integration_worktree_path.as_deref(),
        Some(fx.wt_path.as_str())
    );
}
