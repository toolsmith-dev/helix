use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use sqlx::query;

use helix_core::activity::{get_inbox_summary, ActionNeededKind};
use helix_core::captain::{
    build_captain_wakeup_prompt, list_pending_captain_events, CaptainPendingChildEvent,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    execute_teamwork_dag, execute_teamwork_dag_with_loop_runner, retry_teamwork_task,
    LoopSubstepPhase, LoopSubstepRequest, LoopSubstepResult, LoopSubstepRunner,
    LoopSubstepTelemetry,
};
use helix_core::teamwork::{get_teamwork_run, list_teamwork_tasks};
use helix_core::workflows::{
    compile_and_persist_workflow_run, save_workflow, SaveWorkflowInput, StartWorkflowRunInput,
    WorkflowFormat, WorkflowTargetScope,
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

struct RecordingSink {
    events: StdMutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: StdMutex::new(Vec::new()),
        })
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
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

#[cfg(windows)]
fn cmd_fail_fast_with_stderr(token: &str) -> String {
    format!(
        "[Console]::Error.WriteLine('{}'); exit 3",
        token.replace('\'', "''")
    )
}

#[cfg(not(windows))]
fn cmd_fail_fast_with_stderr(token: &str) -> String {
    format!("printf '%s\\n' '{}' >&2; exit 3", token.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn cmd_sleep_then_succeed(secs: u64, token: &str) -> String {
    format!(
        "Start-Sleep -Seconds {}; Write-Output '{}'; exit 0",
        secs,
        token.replace('\'', "''")
    )
}

#[cfg(not(windows))]
fn cmd_sleep_then_succeed(secs: u64, token: &str) -> String {
    format!(
        "sleep {}; printf '%s\\n' '{}'; exit 0",
        secs,
        token.replace('\'', "'\\''")
    )
}

fn yaml_escape(cmd: &str) -> String {
    cmd.replace('"', "\\\"")
}

fn count_step_failure_live_events(events: &[(String, Value)]) -> usize {
    events
        .iter()
        .filter(|(event, payload)| {
            event == "captain-child-event"
                && payload
                    .get("summary")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.contains("Workflow step failed"))
        })
        .count()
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

#[tokio::test]
async fn fatal_check_failure_notifies_captain_immediately_while_parallel_sibling_runs() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    // Keep durable pending events buffered for the whole test so assertions observe
    // the raw enqueued events instead of a timed-out wakeup turn.
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    let temp_dir = TempDir::new("helix-wf-step-notify");
    let project = service::create_project(
        &db,
        "Step Notify Project".into(),
        String::new(),
        String::new(),
        temp_dir.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".into(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Workflow Child".into(),
        None,
        None,
        None,
        Some(captain.id.clone()),
    )
    .await
    .expect("create child session");

    let failing_cmd = cmd_fail_fast_with_stderr("CHECK_FAIL_TOKEN: assertion failed");
    let slow_cmd = cmd_sleep_then_succeed(2, "SLOW_BRANCH_OK");
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: step-failure-notify
name: Step Failure Notify
version: 1
mode: strict
team:
  maxParallelWorkers: 4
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
      - id: slow_check
        kind: check
        title: Slow Sibling Check
        command: "{}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        yaml_escape(&failing_cmd),
        yaml_escape(&slow_cmd),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("step-failure-notify".to_string()),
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
            session_id: child.id.clone(),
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

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let sink_for_retry: Arc<dyn EventSink> = sink.clone();
    let dag_handle = {
        let db = db.clone();
        let acp = acp.clone();
        let run_id = run_id.clone();
        tokio::spawn(async move {
            execute_teamwork_dag(Some(sink_dyn), db, acp, run_id).await;
        })
    };

    // Phase 1: failing_check fails fast while slow_check is still running.
    // Wait for the full failure-notify sequence, not just the DB status flip:
    // engine commits status='failed' before emitting the live captain event
    // and persisting the durable pending row, so poll for both artifacts.
    wait_for(
        Duration::from_secs(15),
        "failing_check to fail and notify captain",
        || {
            let db = db.clone();
            let run_id = run_id.clone();
            let sink = sink.clone();
            let captain_id = captain.id.clone();
            async move {
                let tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
                let failed = tasks
                    .iter()
                    .any(|t| t.task_key == "failing_check" && t.status == "failed");
                if !failed {
                    return false;
                }
                let live_notified = sink.events().iter().any(|(event, payload)| {
                    event == "captain-child-event"
                        && payload
                            .get("summary")
                            .and_then(Value::as_str)
                            .is_some_and(|s| {
                                s.contains("Workflow step failed")
                                    && s.contains("taskKey=failing_check")
                            })
                });
                if !live_notified {
                    return false;
                }
                list_pending_captain_events(&db, Some(&captain_id), false)
                    .await
                    .unwrap_or_default()
                    .iter()
                    .any(|ev| ev.event_kind == "workflow_step_failed")
            }
        },
    )
    .await;

    let mid_run = get_teamwork_run(&db, &run_id).await.expect("mid run");
    assert_eq!(
        mid_run.status, "running",
        "run must still be running while the slow sibling branch is in progress"
    );
    let mid_tasks = list_teamwork_tasks(&db, &run_id)
        .await
        .expect("mid tasks");
    let slow_task = mid_tasks
        .iter()
        .find(|t| t.task_key == "slow_check")
        .expect("slow_check task");
    assert_eq!(
        slow_task.status, "in_progress",
        "slow sibling must still be running when the fatal step failure is asserted"
    );

    // (a) live Captain child event emitted immediately
    let live_events = sink.events();
    let step_events: Vec<&(String, Value)> = live_events
        .iter()
        .filter(|(event, payload)| {
            event == "captain-child-event"
                && payload
                    .get("summary")
                    .and_then(Value::as_str)
                    .is_some_and(|s| {
                        s.contains("Workflow step failed") && s.contains("taskKey=failing_check")
                    })
        })
        .collect();
    assert_eq!(
        step_events.len(),
        1,
        "expected exactly one immediate step-failure captain-child-event before settle, got: {:?}",
        live_events
    );
    let live_payload = &step_events[0].1;
    assert_eq!(live_payload["captainSessionId"], captain.id);
    assert_eq!(live_payload["childSessionId"], child.id);
    assert_eq!(
        live_payload["eventKind"], "failed",
        "ui_event_kind for workflow_step_failed must be 'failed'"
    );

    // (b) durable pending Captain event enqueued immediately (new kind, separate from run failure)
    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("pending events");
    let step_pending: Vec<_> = pending
        .iter()
        .filter(|ev| ev.event_kind == "workflow_step_failed")
        .collect();
    assert_eq!(
        step_pending.len(),
        1,
        "expected one durable workflow_step_failed pending event, got: {:?}",
        pending
    );
    let step_payload: Value =
        serde_json::from_str(&step_pending[0].payload_json).expect("pending payload json");
    assert_eq!(step_payload["event_kind"], "workflow_step_failed");
    let summary = step_payload["summary"].as_str().expect("summary");
    assert!(summary.contains(&run_id), "summary should include run id: {summary}");
    assert!(
        summary.contains(&failing_task_id),
        "summary should include task id: {summary}"
    );
    assert!(summary.contains("taskKey=failing_check"), "summary: {summary}");
    assert!(summary.contains("exitCode=3"), "summary: {summary}");
    assert!(summary.contains("nodeKind=check"), "summary: {summary}");
    assert!(
        summary.contains("CHECK_FAIL_TOKEN"),
        "summary should carry the failure output tail: {summary}"
    );
    assert!(
        summary.chars().count() <= helix_core::captain::CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS,
        "summary must stay bounded, got {} chars",
        summary.chars().count()
    );

    // Captain wakeup batch rendering exposes the new event kind and the actionable ids.
    let pending_event: CaptainPendingChildEvent = serde_json::from_str(&step_pending[0].payload_json)
        .expect("deserialize pending captain event");
    let wakeup_prompt = build_captain_wakeup_prompt(&[pending_event]);
    assert!(
        wakeup_prompt.contains("[workflow_step_failed]"),
        "wakeup prompt should label the new event kind: {wakeup_prompt}"
    );
    assert!(
        wakeup_prompt.contains("taskKey=failing_check") && wakeup_prompt.contains("retry_task"),
        "wakeup prompt should include actionable retry ids: {wakeup_prompt}"
    );
    assert!(
        pending.iter().all(|ev| ev.event_kind != "error"),
        "run-failed follow-up must not be enqueued before the run settles: {:?}",
        pending
    );

    // (c) Inbox / Needs Attention surfaces the failed step immediately while the run is running
    let inbox = get_inbox_summary(&db, &acp).await.expect("inbox summary");
    let item = inbox
        .action_needed
        .iter()
        .find(|item| item.id == format!("teamwork:{}", failing_task_id))
        .expect("failed fatal check must appear in Inbox while run is still running");
    assert_eq!(item.kind, ActionNeededKind::TeamworkBlocked);
    assert_eq!(item.payload["runId"], run_id);
    assert_eq!(item.payload["taskKey"], "failing_check");
    assert_eq!(item.payload["taskStatus"], "failed");
    assert_eq!(item.payload["runStatus"], "running");
    assert_eq!(item.payload["canRetry"], true);
    assert_eq!(item.payload["canResume"], false);

    // Phase 2: slow sibling completes and the run settles failed with a run-failed follow-up.
    tokio::time::timeout(Duration::from_secs(20), dag_handle)
        .await
        .expect("DAG should finish promptly")
        .expect("DAG join");
    let settled_run = get_teamwork_run(&db, &run_id).await.expect("settled run");
    assert_eq!(settled_run.status, "failed");
    let settled_tasks = list_teamwork_tasks(&db, &run_id)
        .await
        .expect("settled tasks");
    assert_eq!(
        settled_tasks
            .iter()
            .find(|t| t.task_key == "slow_check")
            .expect("slow_check")
            .status,
        "completed"
    );
    let pending_after = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("pending after settle");
    assert!(
        pending_after.iter().any(|ev| ev.event_kind == "workflow_step_failed"),
        "step failure event must remain until delivered: {:?}",
        pending_after
    );
    assert!(
        pending_after.iter().any(|ev| {
            ev.event_kind == "error"
                && ev.payload_json.contains("failed")
                && ev.payload_json.contains("failing_check")
        }),
        "run-failed follow-up event must also be enqueued at settle: {:?}",
        pending_after
    );
    assert_eq!(
        count_step_failure_live_events(&sink.events()),
        1,
        "settle must not re-emit a duplicate step-failure event for the same attempt"
    );

    // Phase 3: retrying the failed check resets state and a second failure emits a fresh event.
    let retried = retry_teamwork_task(
        Some(sink_for_retry),
        db.clone(),
        acp.clone(),
        failing_task_id.clone(),
        None,
        None,
        None,
        None,
    )
    .await
    .expect("retry failed check");
    assert_eq!(retried.status, "pending");
    assert_eq!(retried.retry_count, 0);

    wait_for(
        Duration::from_secs(15),
        "second step failure event after retry",
        || {
            let sink = sink.clone();
            async move { count_step_failure_live_events(&sink.events()) >= 2 }
        },
    )
    .await;
    wait_for(
        Duration::from_secs(15),
        "retried run to settle failed again",
        || {
            let db = db.clone();
            let run_id = run_id.clone();
            async move {
                get_teamwork_run(&db, &run_id)
                    .await
                    .is_ok_and(|r| r.status == "failed")
            }
        },
    )
    .await;
    assert_eq!(
        count_step_failure_live_events(&sink.events()),
        2,
        "a retried attempt that fails again must emit exactly one fresh step-failure event"
    );
    let final_step_rows: Vec<_> = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("pending after retry")
        .into_iter()
        .filter(|ev| ev.event_kind == "workflow_step_failed")
        .collect();
    assert_eq!(
        final_step_rows.len(),
        1,
        "pending events coalesce by (child, kind); second failure updates the single row"
    );
    assert!(
        final_step_rows[0]
            .payload_json
            .contains("taskKey=failing_check"),
        "coalesced payload must still describe the failed step: {}",
        final_step_rows[0].payload_json
    );
}

struct AlwaysNeedsReworkRunner;

#[async_trait]
impl LoopSubstepRunner for AlwaysNeedsReworkRunner {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String> {
        assert_eq!(req.phase, LoopSubstepPhase::Evaluator);
        Ok(LoopSubstepResult {
            status: "completed".to_string(),
            summary: "Unresolved finding remains".to_string(),
            outputs: Some(json!({
                "verdict": "needs_rework",
                "findings": ["unresolved-loop-finding"]
            })),
            error: None,
            worker_session_id: None,
            worktree_branch: None,
            worktree_path: None,
            duration_ms: 10,
            telemetry: LoopSubstepTelemetry::default(),
        })
    }
}

#[tokio::test]
async fn loop_exhausted_fail_emits_step_failure_event_and_inbox_item() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    acp.captain_manager.set_wakeup_debounce_ms(60_000);
    let temp_dir = TempDir::new("helix-loop-exhaust-notify");
    let agent = service::create_agent_connection(
        &db,
        "Loop Test Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create dummy agent");
    let project = service::create_project(
        &db,
        "Loop Notify Project".into(),
        String::new(),
        String::new(),
        temp_dir.path.to_string_lossy().to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        Some(project.id.clone()),
        "Captain".into(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain");
    let child = service::create_session_with_worker_kind_and_parent(
        &db,
        Some(project.id.clone()),
        "Loop Workflow Child".into(),
        Some(agent.id.clone()),
        None,
        None,
        Some(captain.id.clone()),
    )
    .await
    .expect("create child session");

    let yaml = r#"apiVersion: helix.workflow/v1
id: loop-exhaust-notify
name: Loop Exhaust Notify
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_fail_loop
        kind: loop
        title: Fail-Fast Review Loop
        maxIterations: 1
        onExhausted: fail
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{ loop.iteration }}"
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{ loop.previousFindings }}"
"#;
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("loop-exhaust-notify".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save loop workflow");
    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: child.id.clone(),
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
    .expect("compile loop workflow run");
    let loop_task_id = tasks
        .iter()
        .find(|t| t.task_key == "review_fail_loop")
        .expect("loop task")
        .id
        .clone();

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn),
        db.clone(),
        acp.clone(),
        run.id.clone(),
        Arc::new(AlwaysNeedsReworkRunner),
    )
    .await;

    let settled_run = get_teamwork_run(&db, &run.id).await.expect("settled run");
    assert_eq!(settled_run.status, "failed");

    let pending = list_pending_captain_events(&db, Some(&captain.id), false)
        .await
        .expect("pending events");
    let step_pending: Vec<_> = pending
        .iter()
        .filter(|ev| ev.event_kind == "workflow_step_failed")
        .collect();
    assert_eq!(
        step_pending.len(),
        1,
        "loop onExhausted: fail must enqueue one immediate step-failure event: {:?}",
        pending
    );
    let step_payload: Value =
        serde_json::from_str(&step_pending[0].payload_json).expect("pending payload json");
    let summary = step_payload["summary"].as_str().expect("summary");
    assert!(summary.contains(&run.id), "summary: {summary}");
    assert!(summary.contains(&loop_task_id), "summary: {summary}");
    assert!(summary.contains("taskKey=review_fail_loop"), "summary: {summary}");
    assert!(summary.contains("nodeKind=loop"), "summary: {summary}");
    assert!(!summary.contains("exitCode="), "loop failure has no exit code: {summary}");
    assert!(summary.contains("unresolved-loop-finding"), "summary: {summary}");
    assert!(
        pending.iter().any(|ev| ev.event_kind == "error"),
        "run-failed follow-up must also be enqueued: {:?}",
        pending
    );
    assert_eq!(
        count_step_failure_live_events(&sink.events()),
        1,
        "exactly one live step-failure event for the exhausted loop attempt"
    );

    let inbox = get_inbox_summary(&db, &acp).await.expect("inbox");
    let item = inbox
        .action_needed
        .iter()
        .find(|item| item.id == format!("teamwork:{}", loop_task_id))
        .expect("exhausted loop must surface in Inbox");
    assert_eq!(item.payload["canRetry"], true);
    assert_eq!(item.payload["taskStatus"], "failed");
}

#[tokio::test]
async fn inbox_surfaces_fatal_running_step_failures_but_excludes_retryable_worker_failures() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let now = Utc::now();

    let project = service::create_project(
        &db,
        "Inbox Filter Project".into(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Inbox Filter Session".into(),
        None,
    )
    .await
    .expect("create session");

    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES ('run-filter', ?, 'Goal', 'running', '{}', ?, ?)",
    )
    .bind(&session.id)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("insert run");

    let insert_task = |id: &'static str,
                       key: &'static str,
                       status: &'static str,
                       node_kind: &'static str,
                       node_config_json: Option<&'static str>,
                       outputs_json: Option<&'static str>,
                       retry_count: i64,
                       max_retries: i64| {
        let db = db.clone();
        let now = now;
        async move {
            query(
                "INSERT INTO teamwork_tasks
                    (id, run_id, task_key, title, description, acceptance_criteria, assigned_role,
                     depends_on_json, status, node_kind, node_config_json, outputs_json,
                     use_worktree, worktree_merged, retry_count, max_retries, position,
                     created_at, updated_at)
                 VALUES (?, 'run-filter', ?, ?, '', '', 'implementer', '[]', ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?)",
            )
            .bind(id)
            .bind(key)
            .bind(format!("Task {}", key))
            .bind(status)
            .bind(node_kind)
            .bind(node_config_json)
            .bind(outputs_json)
            .bind(retry_count)
            .bind(max_retries)
            .bind(now)
            .bind(now)
            .execute(&db)
            .await
            .expect("insert task");
        }
    };

    let fatal_check_cfg = r#"{"stageId":"verify","stageName":"Verify","onFail":{"action":"fail"}}"#;
    let fatal_loop_cfg = r#"{"stageId":"review","stageName":"Review","onExhausted":"fail"}"#;
    let gate_loop_cfg = r#"{"stageId":"review","stageName":"Review","onExhausted":"human_gate"}"#;
    let route_check_cfg = r#"{"stageId":"verify","stageName":"Verify","onFail":{"routeTo":"implement","action":"fail"}}"#;
    let agent_cfg = r#"{"stageId":"build","stageName":"Build"}"#;

    // 1. Fatal check (`onFail.action: fail`) failed while run is running -> included.
    insert_task(
        "task-fatal-check",
        "fatal_check",
        "failed",
        "check",
        Some(fatal_check_cfg),
        Some(r#"{"passed":false,"exit_code":3}"#),
        0,
        10,
    )
    .await;
    // 2. Loop exhausted under `onExhausted: fail` while run is running -> included.
    insert_task(
        "task-fatal-loop",
        "fatal_loop",
        "failed",
        "loop",
        Some(fatal_loop_cfg),
        Some(r#"{"exhausted":true,"iterations":3}"#),
        0,
        10,
    )
    .await;
    // 3. Loop exhausted under `onExhausted: human_gate` -> awaiting_gate, not failed; excluded here.
    insert_task(
        "task-gate-loop",
        "gate_loop",
        "awaiting_gate",
        "loop",
        Some(gate_loop_cfg),
        Some(r#"{"exhausted":true,"iterations":3}"#),
        0,
        10,
    )
    .await;
    // 4. Failed check with `onFail.routeTo` (takes precedence over action) -> excluded while running.
    insert_task(
        "task-route-check",
        "route_check",
        "failed",
        "check",
        Some(route_check_cfg),
        Some(r#"{"passed":false}"#),
        0,
        10,
    )
    .await;
    // 5. Failed check with omitted onFail (legacy Retry/Skip pause) -> excluded while running.
    insert_task(
        "task-default-check",
        "default_check",
        "failed",
        "check",
        Some(agent_cfg),
        Some(r#"{"passed":false}"#),
        0,
        10,
    )
    .await;
    // 6. Retryable worker failure under retry budget -> excluded while running.
    insert_task(
        "task-worker-retryable",
        "worker_retryable",
        "failed",
        "agent",
        Some(agent_cfg),
        None,
        0,
        3,
    )
    .await;
    // 7. Worker failure with retries exhausted -> included while running.
    insert_task(
        "task-worker-exhausted",
        "worker_exhausted",
        "failed",
        "agent",
        Some(agent_cfg),
        None,
        3,
        3,
    )
    .await;
    // 8. Blocked task -> included while running (existing behavior).
    insert_task(
        "task-blocked",
        "blocked_task",
        "blocked",
        "agent",
        Some(agent_cfg),
        None,
        0,
        3,
    )
    .await;

    let inbox = get_inbox_summary(&db, &acp).await.expect("inbox summary");
    let ids: Vec<&str> = inbox.action_needed.iter().map(|i| i.id.as_str()).collect();
    assert!(ids.contains(&"teamwork:task-fatal-check"), "ids: {ids:?}");
    assert!(ids.contains(&"teamwork:task-fatal-loop"), "ids: {ids:?}");
    assert!(ids.contains(&"teamwork:task-worker-exhausted"), "ids: {ids:?}");
    assert!(ids.contains(&"teamwork:task-blocked"), "ids: {ids:?}");
    assert!(!ids.contains(&"teamwork:task-worker-retryable"), "retryable worker failure must stay hidden: {ids:?}");
    assert!(!ids.contains(&"teamwork:task-route-check"), "routeTo failure must stay hidden while running: {ids:?}");
    assert!(!ids.contains(&"teamwork:task-default-check"), "omitted onFail failure pauses at settle: {ids:?}");
    assert!(!ids.contains(&"teamwork:task-gate-loop"), "awaiting_gate is not a failed task: {ids:?}");

    let fatal_item = inbox
        .action_needed
        .iter()
        .find(|i| i.id == "teamwork:task-fatal-check")
        .expect("fatal check item");
    assert_eq!(fatal_item.kind, ActionNeededKind::TeamworkBlocked);
    assert_eq!(fatal_item.payload["canRetry"], true);
    assert_eq!(fatal_item.payload["canResume"], false);
    assert_eq!(fatal_item.payload["taskStatus"], "failed");
    assert_eq!(fatal_item.payload["runStatus"], "running");

    // Existing behavior preserved: once the run settles failed, retryable worker failures and
    // routeTo/default check failures surface too.
    query("UPDATE teamwork_runs SET status = 'failed' WHERE id = 'run-filter'")
        .execute(&db)
        .await
        .expect("settle run");
    let settled_inbox = get_inbox_summary(&db, &acp).await.expect("settled inbox");
    let settled_ids: Vec<&str> = settled_inbox
        .action_needed
        .iter()
        .map(|i| i.id.as_str())
        .collect();
    assert!(settled_ids.contains(&"teamwork:task-worker-retryable"), "ids: {settled_ids:?}");
    assert!(settled_ids.contains(&"teamwork:task-route-check"), "ids: {settled_ids:?}");
    assert!(settled_ids.contains(&"teamwork:task-default-check"), "ids: {settled_ids:?}");
    assert!(settled_ids.contains(&"teamwork:task-fatal-check"), "ids: {settled_ids:?}");
    let settled_worker = settled_inbox
        .action_needed
        .iter()
        .find(|i| i.id == "teamwork:task-worker-retryable")
        .expect("settled worker item");
    assert_eq!(settled_worker.payload["runStatus"], "failed");
    assert_eq!(settled_worker.payload["canResume"], true);
}
