use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::runtime::Handle;

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{execute_teamwork_dag, retry_teamwork_task};
use helix_core::teamwork::{
    TeamworkRunConfig, TeamworkTask, UpsertTeamworkTaskInput, get_teamwork_run, get_teamwork_task,
    list_teamwork_tasks, upsert_teamwork_tasks,
};
use helix_core::workflows::{
    SaveWorkflowInput, StartWorkflowRunInput, WorkflowFormat, WorkflowTargetScope,
    compile_and_persist_workflow_run, save_workflow,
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
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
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

async fn wait_for<F, Fut>(deadline: Duration, label: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let started = Instant::now();
    loop {
        if check().await {
            return;
        }
        assert!(
            started.elapsed() < deadline,
            "timed out after {:?} waiting for {label}",
            deadline
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Mimics a retry arriving immediately after the run transitions to `failed`, while the
/// original DAG loop is still finishing its failure epilogue.
struct RetryOnFailedRunSink {
    db: helix_core::db::Db,
    acp: Arc<AcpSessionManager>,
    task_id: String,
    retried: AtomicBool,
    failed_run_errors: StdMutex<Vec<String>>,
    retried_task: StdMutex<Option<TeamworkTask>>,
    self_sink: StdMutex<Option<Weak<RetryOnFailedRunSink>>>,
}

impl EventSink for RetryOnFailedRunSink {
    fn emit(&self, event: &str, payload: Value) {
        if event != "teamwork:run_updated"
            || payload.get("status").and_then(Value::as_str) != Some("failed")
        {
            return;
        }
        let error = payload
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        self.failed_run_errors.lock().unwrap().push(error);
        if self.retried.swap(true, Ordering::SeqCst) {
            return;
        }
        let db = self.db.clone();
        let acp = self.acp.clone();
        let task_id = self.task_id.clone();
        let sink_for_retry = self
            .self_sink
            .lock()
            .unwrap()
            .as_ref()
            .and_then(Weak::upgrade)
            .map(|arc| arc as Arc<dyn EventSink>);
        let retried_task = tokio::task::block_in_place(|| {
            Handle::current().block_on(async move {
                retry_teamwork_task(sink_for_retry, db, acp, task_id, None, None, None, None).await
            })
        })
        .expect("retry_teamwork_task should succeed");
        *self.retried_task.lock().unwrap() = Some(retried_task);
    }
}

fn run_git(dir: &std::path::Path, args: &[&str]) -> String {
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

fn init_temp_git_repo(dir: &std::path::Path) {
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.email", "test@example.com"]);
    run_git(dir, &["config", "user.name", "Test User"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    fs::write(dir.join(".gitignore"), ".helix-worktrees/\n").unwrap();
    fs::write(dir.join("README.md"), "base\n").unwrap();
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

#[cfg(windows)]
fn cmd_append_line_and_fail(marker: &str) -> String {
    format!(
        "Start-Sleep -Milliseconds 1500; Add-Content -Path '{}' -Value 'run'; exit 1",
        marker.replace('\'', "''")
    )
}

#[cfg(not(windows))]
fn cmd_append_line_and_fail(marker: &str) -> String {
    format!(
        "sleep 1.5; printf 'run\\n' >> '{}'; exit 1",
        marker.replace('\'', "'\\''")
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retry_failed_strict_workflow_check_redispatches_instead_of_deadlock() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let temp_dir = TempDir::new("helix-wf-retry-deadlock");
    init_temp_git_repo(&temp_dir.path);
    let project = service::create_project(
        &db,
        "Retry Deadlock Project".into(),
        String::new(),
        String::new(),
        temp_dir.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Retry Deadlock Session".into(),
        None,
    )
    .await
    .expect("create session");

    let marker_path = temp_dir.path.join("failing-check-runs.txt");
    let marker = marker_path.to_string_lossy().replace('\\', "/");
    let failing_cmd = cmd_append_line_and_fail(&marker);
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: retry-deadlock
name: Retry Deadlock
version: 1
mode: strict
team:
  maxParallelWorkers: 1
stages:
  - id: verify
    name: Verify
    steps:
      - id: failing_check
        kind: check
        title: Failing Check
        command: "{}"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
      - id: downstream_check
        kind: check
        title: Downstream Check
        dependsOn:
          - failing_check
        command: "exit 0"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#,
        failing_cmd.replace('"', "\\\"")
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("retry-deadlock".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save workflow");
    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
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
    .expect("compile workflow run");
    let run_id = run.id.clone();
    let failing_task_id = tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("failing_check task")
        .id
        .clone();

    let sink = Arc::new(RetryOnFailedRunSink {
        db: db.clone(),
        acp: acp.clone(),
        task_id: failing_task_id.clone(),
        retried: AtomicBool::new(false),
        failed_run_errors: StdMutex::new(Vec::new()),
        retried_task: StdMutex::new(None),
        self_sink: StdMutex::new(None),
    });
    *sink.self_sink.lock().unwrap() = Some(Arc::downgrade(&sink));
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    execute_teamwork_dag(Some(sink_dyn), db.clone(), acp.clone(), run_id.clone()).await;

    // The original run failure triggers the retry; the retried check must run and fail
    // the run again instead of leaving the task stuck in_progress with a deadlock error.
    wait_for(
        Duration::from_secs(20),
        "retried check to run and settle the run again",
        || {
            let sink = sink.clone();
            let marker_path = marker_path.clone();
            async move {
                let failures = sink.failed_run_errors.lock().unwrap().len();
                let lines = fs::read_to_string(&marker_path)
                    .map(|s| s.lines().count())
                    .unwrap_or(0);
                failures >= 2 && lines >= 2
            }
        },
    )
    .await;

    let errors = sink.failed_run_errors.lock().unwrap().clone();
    for error in &errors {
        assert!(
            !error.contains("dependency deadlock"),
            "retry must not deadlock; errors: {errors:?}"
        );
    }
    let first_error = &errors[0];
    let retry_error = &errors[1];
    let retried = sink
        .retried_task
        .lock()
        .unwrap()
        .clone()
        .expect("retry task result must be captured");
    assert_eq!(retried.status, "pending");
    assert_eq!(retried.retry_count, 0);
    assert!(
        retried.outputs_json.is_none(),
        "retry must clear the old failed outputs, got: {:?}",
        retried.outputs_json
    );
    assert!(
        retried.result_summary.is_none(),
        "retry must clear the old failed result summary, got: {:?}",
        retried.result_summary
    );
    assert!(
        first_error.contains("Shell Check failed"),
        "expected Shell Check failure on the first attempt, got: {first_error}"
    );
    assert!(
        retry_error.contains("Shell Check failed"),
        "expected the retried check to run and fail again, got: {retry_error}"
    );
    let marker_lines = fs::read_to_string(&marker_path)
        .map(|s| s.lines().count())
        .unwrap_or(0);
    assert_eq!(
        marker_lines, 2,
        "retried check must be dispatched and executed again; run error: {retry_error}"
    );
    let run_after = get_teamwork_run(&db, &run_id)
        .await
        .expect("run after retry");
    assert_eq!(run_after.status, "failed");
    let task_after = get_teamwork_task(&db, &failing_task_id)
        .await
        .expect("task after retry");
    assert_eq!(task_after.status, "failed");
    assert_eq!(task_after.retry_count, 0);
    assert!(
        task_after
            .outputs_json
            .as_deref()
            .is_some_and(|outputs| outputs.contains("\"passed\":false")),
        "retried check should record the fresh failed output"
    );
    let all_tasks = list_teamwork_tasks(&db, &run_id)
        .await
        .expect("tasks after retry");
    let downstream = all_tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream task");
    assert_eq!(downstream.status, "pending");
}

#[tokio::test]
async fn deadlock_error_lists_blocking_tasks_with_status_and_dependencies() {
    let db = init_memory_db().await.expect("init db");
    let session = service::create_session(&db, None, "Deadlock Diagnostics".into(), None)
        .await
        .expect("create session");
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).expect("config json");
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Deadlock diagnostics', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert run");

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![
            UpsertTeamworkTaskInput {
                task_key: "T1".into(),
                title: "First".into(),
                description: String::new(),
                acceptance_criteria: String::new(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2".into(),
                title: "Second".into(),
                description: String::new(),
                acceptance_criteria: String::new(),
                assigned_role: "implementer".into(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
        ],
    )
    .await
    .expect("upsert tasks");
    sqlx::query("UPDATE teamwork_tasks SET depends_on_json = ? WHERE id = ?")
        .bind(r#"["T2"]"#)
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .expect("cycle T1");
    sqlx::query("UPDATE teamwork_tasks SET depends_on_json = ? WHERE id = ?")
        .bind(r#"["T1"]"#)
        .bind(&tasks[1].id)
        .execute(&db)
        .await
        .expect("cycle T2");

    execute_teamwork_dag(
        None,
        db.clone(),
        Arc::new(AcpSessionManager::default()),
        run_id.clone(),
    )
    .await;

    let run = get_teamwork_run(&db, &run_id).await.expect("run");
    assert_eq!(run.status, "failed");
    let error = run.error.unwrap_or_default();
    assert!(
        error.contains("No runnable tasks remaining (dependency deadlock)."),
        "deadlock error should keep its stable prefix, got: {error}"
    );
    assert!(
        error.contains("T1 (status=pending, dependsOn=[T2=pending])"),
        "deadlock error must name blocking task T1 with status and dependencies: {error}"
    );
    assert!(
        error.contains("T2 (status=pending, dependsOn=[T1=pending])"),
        "deadlock error must name blocking task T2 with status and dependencies: {error}"
    );
}
