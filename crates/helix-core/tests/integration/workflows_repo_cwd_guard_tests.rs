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
        working_dir: None,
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
        working_dir: None,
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

    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 60).await;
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
        working_dir: None,
    };
    let started = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input)
        .await
        .expect("repo workflow launches from git worktree without project");
    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 60).await;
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

fn composite_deploy_yaml(step_id: &str, output: &str) -> String {
    let command = cmd_echo_stdout(output).replace('"', "\\\"");
    format!(
        r#"apiVersion: helix.workflow/v1
id: deploy
name: Deploy {step_id}
version: 1
category: release
mode: strict
stages:
  - id: preflight
    name: Preflight
    steps:
      - id: {step_id}
        kind: check
        title: Check Deploy Target
        command: "{command}"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#
    )
}

#[tokio::test]
async fn workspace_captain_composite_repo_workflow_launch_resolves_owning_project() {
    let dir_a = TempDir::new("helix-composite-launch-a");
    let dir_b = TempDir::new("helix-composite-launch-b");
    for (dir, step_id, output) in [
        (&dir_a, "deploy_a_check", "A_OK"),
        (&dir_b, "deploy_b_check", "B_OK"),
    ] {
        let workflows_dir = dir.path.join(".helix").join("workflows");
        fs::create_dir_all(&workflows_dir).expect("create workflows dir");
        fs::write(
            workflows_dir.join("deploy.yaml"),
            composite_deploy_yaml(step_id, output),
        )
        .expect("write deploy workflow");
    }

    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let project_a = service::create_project(
        &db,
        "Composite A".to_string(),
        String::new(),
        String::new(),
        dir_a.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project A");
    let project_b = service::create_project(
        &db,
        "Composite B".to_string(),
        String::new(),
        String::new(),
        dir_b.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project B");
    let session = service::create_session(&db, None, "Workspace Captain".to_string(), None)
        .await
        .expect("create workspace captain session");
    query("UPDATE sessions SET session_kind = 'captain' WHERE id = ?")
        .bind(&session.id)
        .execute(&db)
        .await
        .expect("mark session as captain");

    let composite_a = format!("repo:{}:deploy", project_a.id);
    let a_dir = dir_a.path.to_string_lossy().to_string();
    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: composite_a.clone(),
        inputs: BTreeMap::new(),
        project_id: Some(project_a.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: Some(a_dir.clone()),
    };

    // Preview resolves the composite id and owning project without not-found/guard errors.
    let preview = preview_workflow_run(&db, &input).await;
    assert!(
        preview
            .errors
            .iter()
            .all(|e| e.code != "WORKFLOW_NOT_FOUND" && e.code != "REPO_WORKFLOW_UNBOUND"),
        "preview errors: {:?}",
        preview.errors
    );

    let started = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input.clone())
        .await
        .expect("composite repo workflow launches from workspace captain");
    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 60).await;
    let task_keys: Vec<&str> = completed
        .tasks
        .iter()
        .map(|t| t.task_key.as_str())
        .collect();
    assert!(
        task_keys.contains(&"deploy_a_check"),
        "expected project A workflow, got tasks {:?}",
        task_keys
    );
    assert!(
        !task_keys.contains(&"deploy_b_check"),
        "must not resolve project B's same-slug workflow: {:?}",
        task_keys
    );
    let task = completed
        .tasks
        .iter()
        .find(|t| t.task_key == "deploy_a_check")
        .expect("deploy_a_check task");
    assert_eq!(task.status, "completed");
    let persisted: TeamworkRunConfig =
        serde_json::from_str(&completed.run.config_json).expect("parse persisted run config");
    assert_eq!(persisted.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(persisted.working_dir.as_deref(), Some(a_dir.as_str()));
    let resolved = resolve_run_working_dir(&db, &completed.run)
        .await
        .expect("composite run resolves working dir");
    assert_eq!(resolved, a_dir);

    // Fallback: project_id None + workingDir hint still passes repo guard and resolves A.
    let mut fallback = input.clone();
    fallback.project_id = None;
    let fallback_preview = preview_workflow_run(&db, &fallback).await;
    assert!(
        fallback_preview
            .errors
            .iter()
            .all(|e| e.code != "WORKFLOW_NOT_FOUND" && e.code != "REPO_WORKFLOW_UNBOUND"),
        "fallback preview errors: {:?}",
        fallback_preview.errors
    );
    let (fallback_run, fallback_tasks, fallback_plan) =
        compile_and_persist_workflow_run_detailed(None, &db, &fallback)
            .await
            .expect("workingDir hint fallback compiles");
    assert!(fallback_tasks.iter().any(|t| t.task_key == "deploy_a_check"));
    assert!(!fallback_tasks.iter().any(|t| t.task_key == "deploy_b_check"));
    assert_eq!(fallback_plan.run_config.project_id, None);
    assert_eq!(fallback_plan.run_config.working_dir.as_deref(), Some(a_dir.as_str()));
    let fallback_resolved = resolve_run_working_dir(&db, &fallback_run)
        .await
        .expect("fallback run resolves working dir from run config");
    assert_eq!(fallback_resolved, a_dir);

    // No project and no workingDir in a workspace session: existing repo guard still fires.
    let mut unbound = input.clone();
    unbound.project_id = None;
    unbound.working_dir = None;
    let unbound_preview = preview_workflow_run(&db, &unbound).await;
    assert!(
        unbound_preview
            .errors
            .iter()
            .any(|e| e.code == "REPO_WORKFLOW_UNBOUND"),
        "preview errors: {:?}",
        unbound_preview.errors
    );
    let unbound_err =
        start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), unbound.clone())
            .await
            .expect_err("projectless composite repo launch without workingDir must be rejected");
    assert_eq!(unbound_err.code, "REPO_WORKFLOW_UNBOUND");

    // Legacy repo:<slug> with project scope keeps working as before.
    let mut legacy = input.clone();
    legacy.workflow_id = "repo:deploy".to_string();
    legacy.working_dir = None;
    let legacy_preview = preview_workflow_run(&db, &legacy).await;
    assert!(
        legacy_preview
            .errors
            .iter()
            .all(|e| e.code != "WORKFLOW_NOT_FOUND" && e.code != "REPO_WORKFLOW_UNBOUND"),
        "legacy preview errors: {:?}",
        legacy_preview.errors
    );
    let (_legacy_run, legacy_tasks, legacy_plan) =
        compile_and_persist_workflow_run_detailed(None, &db, &legacy)
            .await
            .expect("legacy repo id with project scope compiles");
    assert!(legacy_tasks.iter().any(|t| t.task_key == "deploy_a_check"));
    assert!(!legacy_tasks.iter().any(|t| t.task_key == "deploy_b_check"));
    assert_eq!(legacy_plan.run_config.project_id.as_deref(), Some(project_a.id.as_str()));
    let _ = project_b;
}

#[tokio::test]
async fn composite_repo_workflow_with_mismatched_project_and_worktree_session_is_rejected() {
    // Project A owns repo:deploy in dir_a. Project B has no repo workflow in dir_b,
    // but the project B session is attached to a git worktree that holds its own
    // file-keyed repo workflow. A composite repo:<A>:deploy launch scoped to project B
    // must be rejected, not resolved through project A's directory via the worktree
    // fallback.
    let dir_a = TempDir::new("helix-composite-mismatch-a");
    let workflows_dir = dir_a.path.join(".helix").join("workflows");
    fs::create_dir_all(&workflows_dir).expect("create workflows dir");
    fs::write(
        workflows_dir.join("deploy.yaml"),
        composite_deploy_yaml("deploy_a_check", "A_OK"),
    )
    .expect("write deploy workflow");
    let dir_b = TempDir::new("helix-composite-mismatch-b");
    let wt_dir = init_temp_git_repo(&composite_deploy_yaml("deploy_b_check", "B_OK"));

    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let project_a = service::create_project(
        &db,
        "Mismatch A".to_string(),
        String::new(),
        String::new(),
        dir_a.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project A");
    let project_b = service::create_project(
        &db,
        "Mismatch B".to_string(),
        String::new(),
        String::new(),
        dir_b.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project B");
    let session = service::create_session(
        &db,
        Some(project_b.id.clone()),
        "Mismatch Project B Session".to_string(),
        None,
    )
    .await
    .expect("create project B session");
    query("UPDATE sessions SET worktree_path = ? WHERE id = ?")
        .bind(wt_dir.to_string_lossy().to_string())
        .bind(&session.id)
        .execute(&db)
        .await
        .expect("attach git worktree path");

    let composite_a = format!("repo:{}:deploy", project_a.id);
    let input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: composite_a,
        inputs: BTreeMap::new(),
        project_id: Some(project_b.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };

    let preview = preview_workflow_run(&db, &input).await;
    assert!(
        preview.errors.iter().any(|e| {
            e.code == "WORKFLOW_NOT_FOUND"
                && e.message.contains("belongs to project")
                && e.message.contains(&project_a.id)
                && e.message.contains(&project_b.id)
        }),
        "preview errors: {:?}",
        preview.errors
    );

    let compile_err = compile_and_persist_workflow_run_detailed(None, &db, &input)
        .await
        .expect_err("mismatched composite repo id must not compile");
    assert_eq!(compile_err.code, "WORKFLOW_NOT_FOUND");
    assert!(
        compile_err.message.contains("belongs to project"),
        "message={}",
        compile_err.message
    );
    let launch_err = start_workflow_run_detailed(None, db.clone(), Arc::clone(&acp), input.clone())
        .await
        .expect_err("mismatched composite repo id must not launch");
    assert_eq!(launch_err.code, "WORKFLOW_NOT_FOUND");
    let run_count: i64 = query_scalar("SELECT COUNT(*) FROM teamwork_runs WHERE session_id = ?")
        .bind(&session.id)
        .fetch_one(&db)
        .await
        .expect("count runs");
    assert_eq!(run_count, 0, "rejected launch must not create a run");

    // The same composite id scoped to its owning project still resolves via project A.
    let mut owning = input.clone();
    owning.project_id = Some(project_a.id.clone());
    let owning_preview = preview_workflow_run(&db, &owning).await;
    assert!(
        owning_preview
            .errors
            .iter()
            .all(|e| e.code != "WORKFLOW_NOT_FOUND" && e.code != "REPO_WORKFLOW_UNBOUND"),
        "owning preview errors: {:?}",
        owning_preview.errors
    );
    let (_owning_run, owning_tasks, owning_plan) =
        compile_and_persist_workflow_run_detailed(None, &db, &owning)
            .await
            .expect("owning project composite id compiles");
    assert!(owning_tasks.iter().any(|t| t.task_key == "deploy_a_check"));
    assert!(!owning_tasks.iter().any(|t| t.task_key == "deploy_b_check"));
    assert_eq!(
        owning_plan.run_config.project_id.as_deref(),
        Some(project_a.id.as_str())
    );

    // Legacy repo:<key> scoped to project B still resolves through the session worktree
    // fallback and keeps project B attribution.
    let mut legacy = input.clone();
    legacy.workflow_id = "repo:guard-smoke".to_string();
    legacy.project_id = Some(project_b.id.clone());
    let legacy_preview = preview_workflow_run(&db, &legacy).await;
    assert!(
        legacy_preview
            .errors
            .iter()
            .all(|e| e.code != "WORKFLOW_NOT_FOUND" && e.code != "REPO_WORKFLOW_UNBOUND"),
        "legacy preview errors: {:?}",
        legacy_preview.errors
    );
    let (_legacy_run, legacy_tasks, legacy_plan) =
        compile_and_persist_workflow_run_detailed(None, &db, &legacy)
            .await
            .expect("legacy repo id resolves from the session worktree");
    assert!(legacy_tasks.iter().any(|t| t.task_key == "deploy_b_check"));
    assert!(!legacy_tasks.iter().any(|t| t.task_key == "deploy_a_check"));
    assert_eq!(
        legacy_plan.run_config.project_id.as_deref(),
        Some(project_b.id.as_str())
    );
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
        working_dir: None,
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
    let completed = wait_for_run_status(&db, &started.run.id, &["completed"], 60).await;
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
