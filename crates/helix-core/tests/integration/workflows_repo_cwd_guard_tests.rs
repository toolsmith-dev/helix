use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::Value;
use sqlx::{query, query_scalar};

use helix_core::db::{init_memory_db, Db};
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::resolve_run_working_dir;
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_run_snapshot, TeamworkRunConfig, TeamworkRunSnapshot,
};
use helix_core::workflows::{
    compile_and_persist_workflow_run_detailed, preview_workflow_run, save_workflow,
    start_workflow_run_detailed, SaveWorkflowInput, StartWorkflowRunInput, WorkflowFormat,
    WorkflowTargetScope,
};

struct TempDir {
    path: PathBuf,
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let unique = format!(
            "{}-{}-{}-{}",
            prefix,
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn new_test_acp_manager() -> Arc<AcpSessionManager> {
    let store = Arc::new(SecretStore::with_master_key(
        [0x66; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn guard_smoke_yaml() -> String {
    let command = cmd_echo_stdout("REPO_OK").replace('"', "\\\"");
    format!(
        r#"apiVersion: helix.workflow/v1
id: guard-smoke
name: Guard Smoke
version: 1
category: release
mode: strict
stages:
  - id: preflight
    name: Preflight
    steps:
      - id: repo_check
        kind: check
        title: Verify Repository Checkout
        command: "{command}"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#
    )
}

fn init_temp_git_repo(workflow_yaml: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-repo-cwd-guard-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("create temp repo dir");
    run_git(&dir, &["init"]);
    run_git(&dir, &["config", "user.email", "test@example.com"]);
    run_git(&dir, &["config", "user.name", "Test User"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    fs::write(dir.join(".gitignore"), ".helix-worktrees/\n").expect("write gitignore");
    fs::write(dir.join("README.md"), "repo fixture\n").expect("write readme");
    let workflows_dir = dir.join(".helix").join("workflows");
    fs::create_dir_all(&workflows_dir).expect("create workflows dir");
    fs::write(workflows_dir.join("guard-smoke.yaml"), workflow_yaml)
        .expect("write guard smoke workflow");
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-m", "initial commit"]);
    dir
}

async fn wait_for_run_status(
    db: &Db,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> TeamworkRunSnapshot {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = get_teamwork_run_snapshot(db, run_id.to_string())
            .await
            .expect("get run snapshot");
        if expected.contains(&snap.run.status.as_str()) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run {} to reach {:?}; current status={}",
            run_id,
            expected,
            snap.run.status
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn insert_workflow_run_row(
    db: &Db,
    session_id: &str,
    workflow_id: Option<&str>,
    workflow_slug: Option<&str>,
    config: &TeamworkRunConfig,
) -> String {
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(config).expect("serialize config");
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, workflow_id, workflow_slug, created_at, updated_at) VALUES (?, ?, 'Repo cwd guard fixture', 'running', ?, ?, ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(&cfg_json)
    .bind(workflow_id)
    .bind(workflow_slug)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .expect("insert teamwork run");
    run_id
}

#[tokio::test]
async fn repo_workflow_launch_from_projectless_session_without_worktree_is_rejected() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let session = service::create_session(&db, None, "Workspace Captain".to_string(), None)
        .await
        .expect("create project-less session");

    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: "repo:release-qa".to_string(),
        inputs: BTreeMap::new(),
        project_id: None,
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
    };

    // Preview surfaces the same actionable failure before any launch attempt.
    let preview = preview_workflow_run(&db, &input).await;
    assert!(
        preview
            .errors
            .iter()
            .any(|e| e.code == "REPO_WORKFLOW_UNBOUND"),
        "preview errors: {:?}",
        preview.errors
    );

    let launch_err = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input.clone())
        .await
        .expect_err("unbound repo workflow launch must be rejected");
    assert_eq!(launch_err.code, "REPO_WORKFLOW_UNBOUND");
    assert!(
        launch_err.message.contains(
            "Repository workflow 'release-qa' requires a project or git worktree; bind a project before launching (refusing to run in"
        ),
        "unexpected error message: {}",
        launch_err.message
    );

    let compile_err = compile_and_persist_workflow_run_detailed(None, &db, &input)
        .await
        .expect_err("unbound repo workflow compile must be rejected");
    assert_eq!(compile_err.code, "REPO_WORKFLOW_UNBOUND");
    assert_eq!(compile_err.message, launch_err.message);

    // Rejected launches must not leave orphaned runs behind.
    let run_count: i64 =
        query_scalar("SELECT COUNT(*) FROM teamwork_runs WHERE session_id = ?")
            .bind(&session.id)
            .fetch_one(&db)
            .await
            .expect("count runs");
    assert_eq!(run_count, 0);

    // A non-git session worktree with no project binding is also refused with the directory.
    let non_git_dir = TempDir::new("helix-repo-cwd-guard-nongit-wt");
    query("UPDATE sessions SET worktree_path = ? WHERE id = ?")
        .bind(non_git_dir.path.to_string_lossy().to_string())
        .bind(&session.id)
        .execute(&db)
        .await
        .expect("set non-git worktree path");
    let non_git_err =
        start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input.clone())
            .await
            .expect_err("non-git worktree without project binding must be rejected");
    assert_eq!(non_git_err.code, "REPO_WORKFLOW_UNBOUND");
    assert!(
        non_git_err
            .message
            .contains(&non_git_dir.path.to_string_lossy().to_string()),
        "error must name the refusing directory: {}",
        non_git_err.message
    );
}

#[tokio::test]
async fn resolve_run_working_dir_rejects_unbound_repo_runs_but_not_workspace_runs() {
    let db = init_memory_db().await.expect("init memory db");
    let session = service::create_session(&db, None, "Workspace Captain".to_string(), None)
        .await
        .expect("create project-less session");

    let repo_run_id = insert_workflow_run_row(
        &db,
        &session.id,
        Some("repo:release-qa"),
        Some("release-qa"),
        &TeamworkRunConfig::default(),
    )
    .await;
    let repo_run = get_teamwork_run(&db, &repo_run_id).await.expect("load repo run");
    let repo_err = resolve_run_working_dir(&db, &repo_run)
        .await
        .expect_err("unbound repo run must not fall back to '.'");
    assert!(
        repo_err.contains(
            "Repository workflow 'release-qa' requires a project or git worktree; bind a project before launching (refusing to run in"
        ),
        "unexpected error: {}",
        repo_err
    );

    let workspace_run_id = insert_workflow_run_row(
        &db,
        &session.id,
        Some("workspace:abc"),
        Some("workspace-only"),
        &TeamworkRunConfig::default(),
    )
    .await;
    let workspace_run = get_teamwork_run(&db, &workspace_run_id)
        .await
        .expect("load workspace run");
    let workspace_dir = resolve_run_working_dir(&db, &workspace_run)
        .await
        .expect("workspace run keeps legacy '.' fallback");
    assert_eq!(workspace_dir, ".");

    // A repo run whose recorded project no longer exists has no binding and also errors.
    let missing_project_run_id = insert_workflow_run_row(
        &db,
        &session.id,
        Some("repo:release-qa"),
        Some("release-qa"),
        &TeamworkRunConfig {
            project_id: Some("11111111-2222-3333-4444-555555555555".to_string()),
            ..Default::default()
        },
    )
    .await;
    let missing_project_run = get_teamwork_run(&db, &missing_project_run_id)
        .await
        .expect("load missing project run");
    let missing_project_err = resolve_run_working_dir(&db, &missing_project_run)
        .await
        .expect_err("repo run with missing project must error");
    assert!(missing_project_err.contains("Repository workflow 'release-qa'"));
}

#[tokio::test]
async fn repo_workflow_with_project_binding_resolves_and_runs_normally() {
    let repo_dir = init_temp_git_repo(&guard_smoke_yaml());
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();

    let project = service::create_project(
        &db,
        "Repo Guard Project".to_string(),
        String::new(),
        String::new(),
        repo_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Repo Guard Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: "repo:guard-smoke".to_string(),
        inputs: BTreeMap::new(),
        project_id: Some(project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
    };
    let preview = preview_workflow_run(&db, &input).await;
    assert!(
        !preview
            .errors
            .iter()
            .any(|e| e.code == "REPO_WORKFLOW_UNBOUND"),
        "bound repo workflow must pass launch guard: {:?}",
        preview.errors
    );

    let started = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input)
        .await
        .expect("bound repo workflow launches");
    assert_eq!(started.run.workflow_id.as_deref(), Some("repo:guard-smoke"));

    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 20).await;
    let task = completed
        .tasks
        .iter()
        .find(|t| t.task_key == "repo_check")
        .expect("repo_check task");
    assert_eq!(task.status, "completed");
    let outputs: Value =
        serde_json::from_str(task.outputs_json.as_deref().expect("outputs json"))
            .expect("parse outputs");
    assert_eq!(outputs["passed"].as_bool(), Some(true));

    let resolved = resolve_run_working_dir(&db, &completed.run)
        .await
        .expect("bound repo run resolves working dir");
    assert_ne!(resolved, ".");
    assert!(Path::new(&resolved).is_dir(), "resolved dir must exist: {}", resolved);

    let _ = fs::remove_dir_all(&repo_dir);
}

#[tokio::test]
async fn repo_workflow_with_git_session_worktree_and_no_project_runs_normally() {
    let wt_dir = init_temp_git_repo(&guard_smoke_yaml());
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let session = service::create_session(&db, None, "Worktree Captain".to_string(), None)
        .await
        .expect("create project-less session");
    query("UPDATE sessions SET worktree_path = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(&session.id)
        .execute(&db)
        .await
        .expect("attach git worktree path");

    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: "repo:guard-smoke".to_string(),
        inputs: BTreeMap::new(),
        project_id: None,
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
    };
    let started = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input)
        .await
        .expect("repo workflow launches from git worktree without project");
    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 20).await;
    let task = completed
        .tasks
        .iter()
        .find(|t| t.task_key == "repo_check")
        .expect("repo_check task");
    assert_eq!(task.status, "completed");
    let resolved = resolve_run_working_dir(&db, &completed.run)
        .await
        .expect("git worktree binding resolves");
    assert_eq!(resolved, wt_dir.to_string_lossy().to_string());

    let _ = fs::remove_dir_all(&wt_dir);
}

#[tokio::test]
async fn workspace_scoped_workflow_outside_git_is_unaffected_by_repo_guard() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let session = service::create_session(&db, None, "Workspace Captain".to_string(), None)
        .await
        .expect("create project-less session");

    let command = cmd_echo_stdout("WORKSPACE_OK").replace('"', "\\\"");
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: workspace-outside-git
name: Workspace Outside Git
version: 1
category: ops
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: echo_check
        kind: check
        title: Echo Check
        command: "{command}"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#
    );
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save workspace workflow");
    assert!(saved.summary.workflow_id.starts_with("workspace:"));

    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: saved.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: None,
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
    };
    let preview = preview_workflow_run(&db, &input).await;
    assert!(
        preview.errors.is_empty(),
        "workspace workflow preview must stay unaffected: {:?}",
        preview.errors
    );

    let started = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input)
        .await
        .expect("workspace workflow outside git launches");
    assert_eq!(
        started.run.workflow_id.as_deref(),
        Some(saved.summary.workflow_id.as_str())
    );
    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 20).await;
    let task = completed
        .tasks
        .iter()
        .find(|t| t.task_key == "echo_check")
        .expect("echo_check task");
    assert_eq!(task.status, "completed");
    let outputs: Value =
        serde_json::from_str(task.outputs_json.as_deref().expect("outputs json"))
            .expect("parse outputs");
    assert_eq!(outputs["passed"].as_bool(), Some(true));

    let resolved = resolve_run_working_dir(&db, &completed.run)
        .await
        .expect("workspace workflow keeps '.' fallback");
    assert_eq!(resolved, ".");
}
