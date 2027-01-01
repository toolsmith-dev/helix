use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use tokio::sync::Notify;
use uuid::Uuid;

use helix_core::activity::{get_inbox_summary, list_action_needed_items, ActionNeededKind};
use helix_core::captain_wakeups::has_pending_wakeup;
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    cancel_teamwork_run, execute_loop_task_with_runner, execute_teamwork_dag_with_loop_runner,
    handle_worker_rework_or_failure, parse_loop_verdict_pass,
    reconcile_interrupted_teamwork_runs, resolve_effective_loop_max_iterations,
    resolve_workflow_gate, retry_teamwork_task, LoopIterationRecord, LoopPostFixCheckRecord,
    LoopSubstepPhase, LoopSubstepRequest, LoopSubstepResult, LoopSubstepRunner,
    LoopSubstepTelemetry, LOOP_OPTIMIZER_POST_FIX_CHECK_GUIDANCE, PostFixCheckLease,
    post_fix_check_lease_path, teamwork_run_artifacts_dir,
};
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_run_snapshot, get_teamwork_run_stats, get_teamwork_task,
    update_teamwork_task, LoopRoleOverridePatch, ResolveWorkflowGateInput, TeamworkRunConfig,
    UpdateTeamworkRoleOverrides, UpdateTeamworkTaskPatch, WorkflowGatePayload,
    EVENT_WORKFLOW_GATE_AWAITING, EVENT_WORKFLOW_GATE_RESOLVED,
};
use helix_core::workflows::{
    compile_and_persist_workflow_run, create_workflow_outbound_webhook,
    list_workflow_outbound_deliveries, parse_workflow_node_config, save_workflow,
    validate_workflow, CheckExpectation, CreateWorkflowOutboundWebhookInput, LoopExhaustedPolicy,
    SaveWorkflowInput, StartWorkflowRunInput, WorkflowFormat, WorkflowTargetScope,
    WORKFLOW_EVENT_RUN_FAILED,
};

// ---------------------------------------------------------------------------
// Temp directory & portable shell helpers (Windows PowerShell 5.1 + POSIX sh)
// ---------------------------------------------------------------------------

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

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn cmd_sleep_secs(secs: u64) -> String {
    format!("Start-Sleep -Seconds {}", secs)
}

#[cfg(not(windows))]
fn cmd_sleep_secs(secs: u64) -> String {
    format!("sleep {}", secs)
}

/// Checks that `marker_file` exists in cwd (and optionally contains `expected_content`).
/// Otherwise writes `err_msg` to stderr and exits with `fail_code`.
#[cfg(windows)]
fn cmd_verify_marker_or_stderr_exit(
    marker_file: &str,
    expected_content: Option<&str>,
    err_msg: &str,
    fail_code: i32,
) -> String {
    let f = marker_file.replace('\'', "''");
    let err = err_msg.replace('\'', "''");
    match expected_content {
        Some(content) => {
            let c = content.replace('\'', "''");
            format!(
                "if ((Test-Path '{f}') -and ((Get-Content -Raw '{f}').Trim() -eq '{c}')) {{ Write-Output 'MARKER_OK'; exit 0 }} else {{ [Console]::Error.WriteLine('{err}'); exit {fail_code} }}"
            )
        }
        None => format!(
            "if (Test-Path '{f}') {{ Write-Output 'MARKER_OK'; exit 0 }} else {{ [Console]::Error.WriteLine('{err}'); exit {fail_code} }}"
        ),
    }
}

#[cfg(not(windows))]
fn cmd_verify_marker_or_stderr_exit(
    marker_file: &str,
    expected_content: Option<&str>,
    err_msg: &str,
    fail_code: i32,
) -> String {
    let f = marker_file.replace('\'', "'\\''");
    let err = err_msg.replace('\'', "'\\''");
    match expected_content {
        Some(content) => {
            let c = content.replace('\'', "'\\''");
            format!(
                "if [ -f '{f}' ] && [ \"$(tr -d '\\r\\n' < '{f}')\" = '{c}' ]; then printf '%s\\n' 'MARKER_OK'; exit 0; else printf '%s\\n' '{err}' >&2; exit {fail_code}; fi"
            )
        }
        None => format!(
            "if [ -f '{f}' ]; then printf '%s\\n' 'MARKER_OK'; exit 0; else printf '%s\\n' '{err}' >&2; exit {fail_code}; fi"
        ),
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

fn init_temp_git_repo(prefix: &str) -> TempDir {
    let dir = TempDir::new(prefix);
    run_git(&dir.path, &["init"]);
    run_git(&dir.path, &["config", "user.email", "test@example.com"]);
    run_git(&dir.path, &["config", "user.name", "Test User"]);
    run_git(&dir.path, &["config", "core.autocrlf", "false"]);
    fs::write(dir.path.join(".gitignore"), ".helix-worktrees/\n").expect("write .gitignore");
    fs::write(dir.path.join("README.md"), "base\n").expect("write README.md");
    run_git(&dir.path, &["add", "."]);
    run_git(&dir.path, &["commit", "-m", "initial commit"]);
    dir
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
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().unwrap().push((event.to_string(), payload));
    }
}

#[derive(Debug, Clone)]
struct RecordedSubstepCall {
    phase: LoopSubstepPhase,
    iteration: u32,
    max_iterations: u32,
    interpolated_prompt: String,
    previous_findings: Vec<String>,
    previous_check_stderr: String,
    last_check_exit_code: Option<i64>,
    last_post_fix_passed: Option<bool>,
    working_dir: Option<String>,
    use_worktree: bool,
    worktree_branch: Option<String>,
}

type SubstepHandler = Box<
    dyn Fn(&LoopSubstepRequest) -> Result<LoopSubstepResult, String> + Send + Sync,
>;

struct ScriptedLoopRunner {
    calls: Mutex<Vec<RecordedSubstepCall>>,
    handler: SubstepHandler,
}

impl ScriptedLoopRunner {
    fn new<F>(handler: F) -> Arc<Self>
    where
        F: Fn(&LoopSubstepRequest) -> Result<LoopSubstepResult, String> + Send + Sync + 'static,
    {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        })
    }

    fn calls(&self) -> Vec<RecordedSubstepCall> {
        self.calls.lock().unwrap().clone()
    }

    fn evaluator_calls(&self) -> Vec<RecordedSubstepCall> {
        self.calls()
            .into_iter()
            .filter(|c| c.phase == LoopSubstepPhase::Evaluator)
            .collect()
    }

    fn optimizer_calls(&self) -> Vec<RecordedSubstepCall> {
        self.calls()
            .into_iter()
            .filter(|c| c.phase == LoopSubstepPhase::Optimizer)
            .collect()
    }
}

#[async_trait]
impl LoopSubstepRunner for ScriptedLoopRunner {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String> {
        let last_post_fix_passed = req
            .loop_context
            .last_post_fix_check
            .get("passed")
            .and_then(|v| v.as_bool());
        self.calls.lock().unwrap().push(RecordedSubstepCall {
            phase: req.phase,
            iteration: req.iteration,
            max_iterations: req.max_iterations,
            interpolated_prompt: req.interpolated_prompt.clone(),
            previous_findings: req.loop_context.previous_findings.clone(),
            previous_check_stderr: req.loop_context.previous_check_stderr.clone(),
            last_check_exit_code: req.loop_context.last_check_exit_code,
            last_post_fix_passed,
            working_dir: req.working_dir.clone(),
            use_worktree: req.use_worktree,
            worktree_branch: req.worktree_branch.clone(),
        });
        (self.handler)(&req)
    }
}

fn ok_substep_result(
    summary: &str,
    outputs: Option<Value>,
    telemetry: LoopSubstepTelemetry,
    duration_ms: u64,
) -> LoopSubstepResult {
    LoopSubstepResult {
        status: "completed".to_string(),
        summary: summary.to_string(),
        outputs,
        error: None,
        worker_session_id: None,
        worktree_branch: None,
        worktree_path: None,
        duration_ms,
        telemetry,
    }
}

async fn setup_project_and_session(
    db: &helix_core::db::Db,
    working_dir: &Path,
    label: &str,
) -> (String, String, String) {
    let agent = service::create_agent_connection(
        db,
        format!("{} Agent", label),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create dummy agent");

    let project = service::create_project(
        db,
        format!("{} Project", label),
        String::new(),
        String::new(),
        working_dir.to_string_lossy().to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        db,
        Some(project.id.clone()),
        format!("{} Session", label),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    (project.id, session.id, agent.id)
}

async fn save_and_compile_yaml(
    db: &helix_core::db::Db,
    project_id: &str,
    session_id: &str,
    raw_yaml: &str,
    inputs: BTreeMap<String, Value>,
) -> (helix_core::teamwork::TeamworkRun, Vec<helix_core::teamwork::TeamworkTask>) {
    let saved = save_workflow(
        db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project_id.to_string()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: raw_yaml.to_string(),
        },
    )
    .await
    .expect("save workflow");

    compile_and_persist_workflow_run(
        None,
        db,
        &StartWorkflowRunInput {
            session_id: session_id.to_string(),
            workflow_id: saved.summary.workflow_id,
            inputs,
            project_id: Some(project_id.to_string()),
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
    .expect("compile workflow")
}

fn new_ephemeral_acp_manager() -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )))
}

// ---------------------------------------------------------------------------
// 1. Immediate Pass on Iteration 1 (`APPROVE` and `pass`) + Downstream Unblock
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_immediate_pass_on_iteration_one_approve_and_pass_unblocks_downstream() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-iter1-pass");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Iter1 Pass").await;

    for (case_idx, (verdict_value, use_fixer_alias)) in
        [("APPROVE", true), ("pass", false)].into_iter().enumerate()
    {
        let fixer_key = if use_fixer_alias { "fixer" } else { "optimizer" };
        let downstream_cmd = cmd_echo_stdout(
            "VERDICT=${{ steps.review_loop.outputs.verdict }}|ITERS=${{ steps.review_loop.outputs.iterationsUsed }}|LEGACY=${{ steps.review_loop.outputs.iterations }}",
        );
        let wf_yaml = format!(
            r#"apiVersion: helix.workflow/v1
id: loop-iter1-pass-{case_idx}
name: Loop Iter 1 Pass ({verdict_value})
version: 1
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Eval iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}} prev=[${{{{ loop.previousFindings }}}}] stderr=[${{{{ loop.previousCheckStderr }}}}]"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX, pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
            confidence:
              type: string
              required: false
        {fixer_key}:
          role: implementer
          useWorktree: false
          prompt: "Fix findings: ${{{{ loop.previousFindings }}}}"
  - id: downstream
    name: Downstream Verification
    steps:
      - id: echo_summary
        kind: check
        title: Echo Loop Outputs
        command: |
          {downstream_cmd}
        expect: exit_0
"#
        );

        let (run, _tasks) =
            save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;

        let verdict_owned = verdict_value.to_string();
        let runner = ScriptedLoopRunner::new(move |req| {
            assert_eq!(
                req.phase,
                LoopSubstepPhase::Evaluator,
                "fixer/optimizer must never run when evaluator passes on iteration 1"
            );
            Ok(ok_substep_result(
                "Looks great on first pass",
                Some(json!({
                    "verdict": verdict_owned,
                    "findings": [],
                    "confidence": "high"
                })),
                LoopSubstepTelemetry {
                    turns: 1,
                    steps: 2,
                    input_tokens: 400,
                    output_tokens: 120,
                    cached_read_tokens: 50,
                    total_tokens: 520,
                    llm_ms: 85,
                    tool_ms: 15,
                },
                100,
            ))
        });

        let acp = new_ephemeral_acp_manager();
        execute_teamwork_dag_with_loop_runner(None, db.clone(), acp, run.id.clone(), runner.clone())
            .await;

        assert_eq!(runner.evaluator_calls().len(), 1);
        assert_eq!(
            runner.optimizer_calls().len(),
            0,
            "fixer must never run when iteration 1 passes"
        );
        let eval_call = &runner.evaluator_calls()[0];
        assert_eq!(eval_call.iteration, 1);
        assert_eq!(eval_call.max_iterations, 3);
        assert_eq!(
            eval_call.interpolated_prompt,
            "Eval iter=1/3 prev=[] stderr=[]"
        );

        let snap = get_teamwork_run_snapshot(&db, run.id.clone())
            .await
            .expect("snapshot");
        assert_eq!(snap.run.status, "completed");

        let loop_task = snap
            .tasks
            .iter()
            .find(|t| t.task_key == "review_loop")
            .expect("loop task");
        assert_eq!(loop_task.status, "completed");
        assert_eq!(loop_task.loop_group_id.as_deref(), Some("review_loop"));
        assert_eq!(loop_task.loop_iteration, 1);
        assert_eq!(loop_task.loop_max_iterations, Some(3));
        assert!(loop_task.gate_payload_json.is_none());

        let loop_outputs: Value =
            serde_json::from_str(loop_task.outputs_json.as_deref().expect("loop outputs_json"))
                .expect("parse loop outputs_json");
        assert_eq!(loop_outputs["verdict"], verdict_value);
        assert_eq!(loop_outputs["passed"], true);
        assert_eq!(loop_outputs["exhausted"], false);
        assert_eq!(loop_outputs["iterations"], 1);
        assert_eq!(loop_outputs["iterationsUsed"], 1);
        assert_eq!(loop_outputs["iterations_used"], 1);
        assert_eq!(loop_outputs["maxIterations"], 3);
        assert_eq!(loop_outputs["confidence"], "high");
        assert_eq!(loop_outputs["findings"], json!([]));
        let history = loop_outputs["history"].as_array().expect("history array");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["iteration"], 1);
        assert_eq!(history[0]["passed"], true);
        assert!(history[0].get("optimizerSummary").is_none());
        assert!(history[0].get("postFixCheck").is_none());

        // Downstream shell check step unblocked and interpolated loop outputs
        let downstream_task = snap
            .tasks
            .iter()
            .find(|t| t.task_key == "echo_summary")
            .expect("downstream task");
        assert_eq!(downstream_task.status, "completed");
        let ds_outputs: Value = serde_json::from_str(
            downstream_task
                .outputs_json
                .as_deref()
                .expect("downstream outputs"),
        )
        .expect("parse downstream outputs");
        let stdout_tail = ds_outputs["stdout_tail"].as_str().unwrap_or_default();
        let expected_marker = format!("VERDICT={}|ITERS=1|LEGACY=1", verdict_value);
        assert!(
            stdout_tail.contains(&expected_marker),
            "downstream stdout_tail `{}` did not contain `{}`",
            stdout_tail,
            expected_marker
        );

        // Snapshot stats aggregate loop telemetry cleanly
        let stats = get_teamwork_run_stats(&db, &run.id)
            .await
            .expect("run stats");
        assert_eq!(stats.total_turns, 1);
        assert_eq!(stats.total_steps, 2);
        assert_eq!(stats.input_tokens, 400);
        assert_eq!(stats.output_tokens, 120);
        assert_eq!(stats.total_tokens, 520);
        assert!(stats.by_task.contains_key(&loop_task.id));
    }
}

// ---------------------------------------------------------------------------
// 2. Multi-Iteration Pass + Real Git Worktree Auto-Merge + postFixCheck + passWhen
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_multi_iteration_fix_with_real_worktree_merge_postfix_check_and_pass_when() {
    let db = init_memory_db().await.expect("init db");
    let git_repo = init_temp_git_repo("helix-loop-multi-wt");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &git_repo.path, "Multi Iter WT").await;

    // Part A: NEEDS_FIX on iter 1 -> fixer patches in a real git worktree -> auto-commit &
    // auto-merge into integration worktree -> real postFixCheck passes -> APPROVE on iter 2.
    let postfix_cmd = cmd_verify_marker_or_stderr_exit(
        "fixed.marker",
        Some("MERGED_FIX_OK"),
        "POSTFIX_MISSING_MARKER",
        1,
    );
    let downstream_cmd = cmd_echo_stdout(
        "FINAL=${{ steps.review_fix.outputs.verdict }}:${{ steps.review_fix.outputs.iterationsUsed }}",
    );

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-multi-iter-wt
name: Multi-Iteration Worktree Loop
version: 1
mode: strict
team:
  autoMergeWorktrees: true
stages:
  - id: quality_loop
    name: Review-Fix Loop
    steps:
      - id: review_fix
        kind: loop
        title: Code Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: |
            Review iteration ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}.
            Prior findings: ${{{{ loop.previousFindings }}}}
            Prior check passed: ${{{{ loop.lastPostFixCheck.passed }}}}
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: true
          prompt: |
            Fix iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}
            PrevFindings=${{{{ loop.previousFindings }}}}
            EvalFindings=${{{{ loop.lastEvaluatorOutputs.findings }}}}
        postFixCheck:
          title: Verify Merged Fix Marker
          command: |
            {postfix_cmd}
          expect: exit_0
          timeoutSeconds: 60
  - id: finish
    name: Confirm Unblocked
    steps:
      - id: report_done
        kind: check
        title: Report Loop Done
        command: |
          {downstream_cmd}
        expect: exit_0
"#
    );

    let (run, _tasks) =
        save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;

    let wt_scratch = TempDir::new("helix-loop-fixer-wts");
    let wt_scratch_path = wt_scratch.path.clone();

    let runner = ScriptedLoopRunner::new(move |req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "Found 2 blocking issues on iteration 1",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": [
                    "src/auth.rs:42 missing null guard",
                    "tests/auth.rs:10 missing boundary test"
                ]
            })),
            LoopSubstepTelemetry {
                turns: 1,
                steps: 3,
                input_tokens: 500,
                output_tokens: 150,
                cached_read_tokens: 0,
                total_tokens: 650,
                llm_ms: 120,
                tool_ms: 20,
            },
            140,
        )),
        (LoopSubstepPhase::Optimizer, 1) => {
            assert!(req.use_worktree, "fixer should request worktree isolation");
            let branch = req
                .worktree_branch
                .clone()
                .expect("fixer worktree branch name");
            let base_dir = PathBuf::from(req.working_dir.as_deref().expect("integration wd"));
            let fixer_wt_dir = wt_scratch_path.join("fixer-iter-1");

            // Create a real git worktree branched from the integration worktree HEAD,
            // write `fixed.marker` WITHOUT committing it to verify engine auto-commit + merge!
            run_git(
                &base_dir,
                &[
                    "worktree",
                    "add",
                    "-b",
                    &branch,
                    &fixer_wt_dir.to_string_lossy(),
                    "HEAD",
                ],
            );
            fs::write(fixer_wt_dir.join("fixed.marker"), "MERGED_FIX_OK\n")
                .expect("write fixed.marker in fixer worktree");

            Ok(LoopSubstepResult {
                status: "completed".to_string(),
                summary: "Applied null guard & test fix in worktree".to_string(),
                outputs: None,
                error: None,
                worker_session_id: None,
                worktree_branch: Some(branch),
                worktree_path: Some(fixer_wt_dir.to_string_lossy().to_string()),
                duration_ms: 210,
                telemetry: LoopSubstepTelemetry {
                    turns: 2,
                    steps: 5,
                    input_tokens: 800,
                    output_tokens: 300,
                    cached_read_tokens: 100,
                    total_tokens: 1100,
                    llm_ms: 200,
                    tool_ms: 50,
                },
            })
        }
        (LoopSubstepPhase::Evaluator, 2) => {
            // Confirm fixer's worktree edit was merged into the integration worktree!
            let int_dir = PathBuf::from(req.working_dir.as_deref().expect("integration wd"));
            let marker = fs::read_to_string(int_dir.join("fixed.marker"))
                .expect("fixed.marker must exist in integration worktree after auto-merge");
            assert_eq!(marker.trim(), "MERGED_FIX_OK");

            Ok(ok_substep_result(
                "All findings cleanly resolved",
                Some(json!({
                    "verdict": "APPROVE",
                    "findings": []
                })),
                LoopSubstepTelemetry {
                    turns: 1,
                    steps: 2,
                    input_tokens: 450,
                    output_tokens: 90,
                    cached_read_tokens: 50,
                    total_tokens: 540,
                    llm_ms: 95,
                    tool_ms: 10,
                },
                105,
            ))
        }
        other => panic!("unexpected substep invocation: {:?}", other),
    });

    let acp = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(None, db.clone(), acp, run.id.clone(), runner.clone())
        .await;

    let eval_calls = runner.evaluator_calls();
    let opt_calls = runner.optimizer_calls();
    assert_eq!(eval_calls.len(), 2);
    assert_eq!(opt_calls.len(), 1);

    // Verify fixer prompt received exact iteration counters & structured findings
    let fix1 = &opt_calls[0];
    assert_eq!(fix1.iteration, 1);
    assert_eq!(fix1.max_iterations, 3);
    assert!(fix1.use_worktree);
    assert!(fix1.worktree_branch.as_deref().is_some_and(|b| b.contains("fix-1")));
    assert!(fix1.working_dir.as_deref().is_some_and(|d| !d.is_empty()));
    assert!(fix1.interpolated_prompt.contains("Fix iter=1/3"));
    assert!(fix1
        .interpolated_prompt
        .contains("src/auth.rs:42 missing null guard"));
    assert!(fix1
        .interpolated_prompt
        .contains("tests/auth.rs:10 missing boundary test"));
    assert_eq!(
        fix1.previous_findings,
        vec![
            "src/auth.rs:42 missing null guard".to_string(),
            "tests/auth.rs:10 missing boundary test".to_string()
        ]
    );

    // Verify iteration 2 evaluator saw iteration 2/3 & postFixCheck passed == true
    let eval2 = &eval_calls[1];
    assert_eq!(eval2.iteration, 2);
    assert_eq!(eval2.last_post_fix_passed, Some(true));
    assert_eq!(eval2.last_check_exit_code, Some(0));
    assert!(eval2.interpolated_prompt.contains("Review iteration 2/3"));
    assert!(eval2
        .interpolated_prompt
        .contains("Prior check passed: true"));

    // Verify SQLite + TeamworkRunSnapshot + telemetry rollup
    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap.run.status, "completed");

    // Main git repo checkout must remain untouched (all edits landed in integration worktree)
    assert!(
        !git_repo.path.join("fixed.marker").exists(),
        "main repo checkout must stay untouched; edits belong in integration worktree"
    );

    let loop_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "review_fix")
        .expect("loop task");
    assert_eq!(loop_task.status, "completed");
    assert_eq!(loop_task.loop_iteration, 2);
    assert_eq!(loop_task.loop_max_iterations, Some(3));
    assert_eq!(loop_task.loop_group_id.as_deref(), Some("review_fix"));

    let out: Value =
        serde_json::from_str(loop_task.outputs_json.as_deref().unwrap()).expect("parse outputs");
    assert_eq!(out["verdict"], "APPROVE");
    assert_eq!(out["passed"], true);
    assert_eq!(out["exhausted"], false);
    assert_eq!(out["iterationsUsed"], 2);
    assert_eq!(out["lastPostFixCheck"]["passed"], true);
    assert_eq!(out["lastPostFixCheck"]["exitCode"], 0);

    let history: Vec<LoopIterationRecord> =
        serde_json::from_value(out["history"].clone()).expect("deserialize history");
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].iteration, 1);
    assert!(!history[0].passed);
    assert_eq!(history[0].verdict, "NEEDS_FIX");
    assert_eq!(history[0].findings.len(), 2);
    assert!(history[0]
        .optimizer_summary
        .as_deref()
        .unwrap_or_default()
        .contains("null guard"));
    assert!(history[0].optimizer_worktree_branch.is_some());
    let pfc = history[0]
        .post_fix_check
        .as_ref()
        .expect("iter 1 post_fix_check");
    assert!(pfc.passed);
    assert_eq!(pfc.exit_code, 0);
    assert!(pfc.stdout_tail.contains("MARKER_OK"));

    assert_eq!(history[1].iteration, 2);
    assert!(history[1].passed);
    assert_eq!(history[1].verdict, "APPROVE");
    assert!(history[1].optimizer_summary.is_none());

    let stats = get_teamwork_run_stats(&db, &run.id)
        .await
        .expect("run stats");
    let loop_stats = stats.by_task.get(&loop_task.id).expect("loop task stats");
    assert_eq!(loop_stats.turns, 4); // 1 + 2 + 1
    assert_eq!(loop_stats.steps, 10); // 3 + 5 + 2
    assert_eq!(loop_stats.total_tokens, 650 + 1100 + 540);
    assert_eq!(loop_stats.llm_ms, 120 + 200 + 95);
    assert!(
        loop_stats.tool_ms >= 80 + pfc.duration_ms as i64,
        "loop tool_ms should include substep tool_ms + postFixCheck duration_ms"
    );

    let done_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "report_done")
        .expect("downstream task");
    assert_eq!(done_task.status, "completed");
    let done_out: Value = serde_json::from_str(done_task.outputs_json.as_deref().unwrap()).unwrap();
    assert!(done_out["stdout_tail"]
        .as_str()
        .unwrap_or_default()
        .contains("FINAL=APPROVE:2"));

    // Part B: Custom `passWhen` expression routing (requires score >= 90 && verdict == 'ship_it')
    let custom_yaml = r#"apiVersion: helix.workflow/v1
id: loop-custom-pass-when
name: Custom passWhen Loop
version: 1
mode: strict
stages:
  - id: quality
    name: Score-Gated Review Loop
    steps:
      - id: score_loop
        kind: loop
        title: Score Gated Loop
        maxIterations: 3
        passWhen: "${{ loop.lastEvaluatorOutputs.score >= 90 && loop.lastEvaluatorOutputs.verdict == 'ship_it' }}"
        onExhausted: fail
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Score iter ${{ loop.iteration }}/${{ loop.maxIterations }}"
          outputs:
            verdict:
              type: string
              required: true
            score:
              type: number
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Improve score from ${{ loop.lastEvaluatorOutputs.score }}: ${{ loop.previousFindings }}"
"#;
    let (pw_run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, custom_yaml, BTreeMap::new()).await;

    let pw_runner = ScriptedLoopRunner::new(|req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "Score 75 is below threshold 90",
            Some(json!({
                "verdict": "ship_it",
                "score": 75,
                "findings": ["Add missing edge case coverage"]
            })),
            LoopSubstepTelemetry::default(),
            40,
        )),
        (LoopSubstepPhase::Optimizer, 1) => {
            assert!(req.interpolated_prompt.contains("Improve score from 75"));
            Ok(ok_substep_result(
                "Improved coverage",
                None,
                LoopSubstepTelemetry::default(),
                50,
            ))
        }
        (LoopSubstepPhase::Evaluator, 2) => Ok(ok_substep_result(
            "Score 95 exceeds threshold",
            Some(json!({
                "verdict": "ship_it",
                "score": 95,
                "findings": []
            })),
            LoopSubstepTelemetry::default(),
            40,
        )),
        other => panic!("unexpected custom passWhen call: {:?}", other),
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        pw_run.id.clone(),
        pw_runner.clone(),
    )
    .await;

    assert_eq!(pw_runner.evaluator_calls().len(), 2);
    assert_eq!(pw_runner.optimizer_calls().len(), 1);
    let pw_snap = get_teamwork_run_snapshot(&db, pw_run.id.clone())
        .await
        .expect("pw snapshot");
    assert_eq!(pw_snap.run.status, "completed");
    let pw_task = &pw_snap.tasks[0];
    assert_eq!(pw_task.status, "completed");
    assert_eq!(pw_task.loop_iteration, 2);
    let pw_out: Value = serde_json::from_str(pw_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(pw_out["score"], 95);
    assert_eq!(pw_out["verdict"], "ship_it");
    assert_eq!(pw_out["passed"], true);
    assert_eq!(pw_out["iterationsUsed"], 2);
}

// ---------------------------------------------------------------------------
// 3. `postFixCheck` Failure Feeds Real `stderr_tail` & `exit_code` Into Loop
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_postfix_check_failure_feeds_real_stderr_and_exit_code_into_next_iteration() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-postfix-stderr");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "PostFix Stderr").await;

    let stderr_marker = "ERR_MARKER_E0425_MISSING_SYMBOL";
    let postfix_cmd = cmd_verify_marker_or_stderr_exit(
        "build_ok.marker",
        Some("FIXED_OK"),
        stderr_marker,
        2,
    );

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-postfix-stderr
name: PostFixCheck Stderr Feedback Loop
version: 1
mode: strict
stages:
  - id: review
    name: Review-Fix With Check Feedback
    steps:
      - id: review_with_check
        kind: loop
        title: Review & Build Check Loop
        maxIterations: 3
        onExhausted: fail
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: |
            Eval iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}
            prevStderr=[${{{{ loop.previousCheckStderr }}}}]
            lastStderr=[${{{{ loop.lastCheckStderr }}}}]
            pfcStderr=[${{{{ loop.lastPostFixCheck.stderr_tail }}}}]
            exit=[${{{{ loop.lastCheckExitCode }}}}]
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
          prompt: |
            Fix iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}
            findings=[${{{{ loop.previousFindings }}}}]
            prevStderr=[${{{{ loop.previousCheckStderr }}}}]
            pfcStderr=[${{{{ loop.lastPostFixCheck.stderr_tail }}}}]
            exit=[${{{{ loop.lastCheckExitCode }}}}]
        postFixCheck:
          title: Build Verification Shell Check
          command: |
            {postfix_cmd}
          expect: exit_0
          timeoutSeconds: 60
"#
    );

    let (run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;

    let runner = ScriptedLoopRunner::new(move |req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "Initial issue detected",
            Some(json!({
                "verdict": "needs_rework",
                "findings": ["parser.rs:12 unresolved identifier"]
            })),
            LoopSubstepTelemetry::default(),
            30,
        )),
        (LoopSubstepPhase::Optimizer, 1) => {
            // Deliberately do NOT write `build_ok.marker` yet so `postFixCheck` fails with real stderr!
            Ok(ok_substep_result(
                "Partial fix applied (build still broken)",
                None,
                LoopSubstepTelemetry::default(),
                40,
            ))
        }
        (LoopSubstepPhase::Evaluator, 2) => {
            // Verify real stderr_tail and exit_code == 2 arrived via ALL template aliases
            assert!(req.interpolated_prompt.contains(&format!("prevStderr=[{}]", stderr_marker))
                || req.interpolated_prompt.contains(stderr_marker));
            assert!(req.interpolated_prompt.contains("exit=[2]"));
            Ok(ok_substep_result(
                "Post-fix check failed with E0425",
                Some(json!({
                    "verdict": "needs_rework",
                    "findings": ["Fix missing symbol from postFixCheck stderr"]
                })),
                LoopSubstepTelemetry::default(),
                30,
            ))
        }
        (LoopSubstepPhase::Optimizer, 2) => {
            // Fixer now writes `build_ok.marker` with `FIXED_OK` so `postFixCheck` passes!
            let wd = PathBuf::from(req.working_dir.as_deref().expect("working_dir"));
            fs::write(wd.join("build_ok.marker"), "FIXED_OK\n").expect("write build_ok.marker");
            Ok(ok_substep_result(
                "Fixed missing symbol and verified marker",
                None,
                LoopSubstepTelemetry::default(),
                45,
            ))
        }
        (LoopSubstepPhase::Evaluator, 3) => Ok(ok_substep_result(
            "Build check passed and code is clean",
            Some(json!({
                "verdict": "pass",
                "findings": []
            })),
            LoopSubstepTelemetry::default(),
            25,
        )),
        other => panic!("unexpected substep call: {:?}", other),
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        run.id.clone(),
        runner.clone(),
    )
    .await;

    let evals = runner.evaluator_calls();
    let opts = runner.optimizer_calls();
    assert_eq!(evals.len(), 3);
    assert_eq!(opts.len(), 2);

    // Iteration 1 evaluator had no prior check stderr
    assert!(evals[0].previous_check_stderr.is_empty());
    assert_eq!(evals[0].last_check_exit_code, None);

    // Iteration 2 evaluator & optimizer BOTH saw real stderr_tail & exit_code == 2
    for call in [&evals[1], &opts[1]] {
        assert!(
            call.previous_check_stderr.contains(stderr_marker),
            "expected stderr marker in previous_check_stderr, got: {:?}",
            call.previous_check_stderr
        );
        assert_eq!(call.last_check_exit_code, Some(2));
        assert_eq!(call.last_post_fix_passed, Some(false));
        assert!(call.interpolated_prompt.contains(stderr_marker));
        assert!(call.interpolated_prompt.contains("exit=[2]"));
    }

    // Iteration 3 evaluator saw passing check (exit_code == 0, empty stderr)
    assert_eq!(evals[2].last_check_exit_code, Some(0));
    assert_eq!(evals[2].last_post_fix_passed, Some(true));
    assert!(evals[2].previous_check_stderr.trim().is_empty());

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap.run.status, "completed");
    let loop_task = &snap.tasks[0];
    assert_eq!(loop_task.status, "completed");
    assert_eq!(loop_task.loop_iteration, 3);

    let out: Value = serde_json::from_str(loop_task.outputs_json.as_deref().unwrap()).unwrap();
    let history: Vec<LoopIterationRecord> =
        serde_json::from_value(out["history"].clone()).expect("history");
    assert_eq!(history.len(), 3);

    let check1 = history[0].post_fix_check.as_ref().expect("iter 1 check");
    assert!(!check1.passed);
    assert_eq!(check1.exit_code, 2);
    assert!(check1.stderr_tail.contains(stderr_marker));

    let check2 = history[1].post_fix_check.as_ref().expect("iter 2 check");
    assert!(check2.passed);
    assert_eq!(check2.exit_code, 0);
    assert!(check2.stdout_tail.contains("MARKER_OK"));

    assert!(history[2].passed);
    assert_eq!(out["lastPostFixCheck"]["passed"], true);
    assert_eq!(out["lastPostFixCheck"]["exitCode"], 0);
}

// ---------------------------------------------------------------------------
// 4. Exhaustion Policies (`human_gate` and `fail`) + No Extra Fixer Turn
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_exhaustion_human_gate_and_fail_policies_without_extra_fixer_turn() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-exhaustion");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Exhaustion").await;

    // 4A. `onExhausted: human_gate`
    let gate_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-exhaust-human-gate
name: Exhausted Loop Human Gate
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_gate_loop
        kind: loop
        title: Strict Code Review Loop
        maxIterations: 2
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
  - id: ship
    name: Ship
    steps:
      - id: publish_step
        kind: check
        title: Downstream Publish Check
        command: |
          {downstream_cmd}
        expect: exit_0
"#,
        downstream_cmd = cmd_echo_stdout(
            "SHOULD_NOT_RUN PASSED=${{ steps.review_gate_loop.outputs.passed }} EXHAUSTED=${{ steps.review_gate_loop.outputs.exhausted }} MAX=${{ steps.review_gate_loop.outputs.maxIterations }} TOTAL=${{ steps.review_gate_loop.outputs.totalDurationMs }} TELEMETRY=${{ steps.review_gate_loop.outputs.telemetry }} POSTFIX=${{ steps.review_gate_loop.outputs.lastPostFixCheck }} DECISION=${{ steps.review_gate_loop.outputs.decision }} NOTE=${{ steps.review_gate_loop.outputs.note }} RESOLVED=${{ steps.review_gate_loop.outputs.resolvedAt }} APPROVED=${{ steps.review_gate_loop.outputs.approvedByHuman }}"
        )
    );

    let (gate_run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, &gate_yaml, BTreeMap::new()).await;

    let gate_runner = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            &format!("Still failing on iteration {}", req.iteration),
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": [format!("finding-iter-{}", req.iteration)]
            })),
            LoopSubstepTelemetry::default(),
            30,
        )),
        LoopSubstepPhase::Optimizer => {
            assert_eq!(
                req.iteration, 1,
                "fixer must NOT run after final evaluation (iteration 2/2)"
            );
            Ok(ok_substep_result(
                "Attempted fix on iteration 1",
                None,
                LoopSubstepTelemetry::default(),
                40,
            ))
        }
    });

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn),
        db.clone(),
        new_ephemeral_acp_manager(),
        gate_run.id.clone(),
        gate_runner.clone(),
    )
    .await;

    assert_eq!(gate_runner.evaluator_calls().len(), 2);
    assert_eq!(
        gate_runner.optimizer_calls().len(),
        1,
        "must not execute an unverified fixer turn after maxIterations"
    );

    let gate_snap = get_teamwork_run_snapshot(&db, gate_run.id.clone())
        .await
        .expect("gate snapshot");
    assert_eq!(
        gate_snap.run.status, "awaiting_gate",
        "run must transition cleanly to awaiting_gate"
    );

    let gate_loop_task = gate_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "review_gate_loop")
        .expect("loop task");
    assert_eq!(gate_loop_task.status, "awaiting_gate");
    assert_eq!(gate_loop_task.loop_iteration, 2);
    assert_eq!(gate_loop_task.loop_max_iterations, Some(2));

    let gate_loop_outputs: Value =
        serde_json::from_str(gate_loop_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(gate_loop_outputs["verdict"], "NEEDS_FIX");
    assert_eq!(gate_loop_outputs["passed"], false);
    assert_eq!(gate_loop_outputs["exhausted"], true);
    assert_eq!(gate_loop_outputs["iterationsUsed"], 2);
    assert_eq!(gate_loop_outputs["maxIterations"], 2);
    assert!(gate_loop_outputs["telemetry"].is_object());
    assert!(gate_loop_outputs["totalDurationMs"].is_number());
    assert!(gate_loop_outputs["history"].is_array());

    let gate_payload: Value = serde_json::from_str(
        gate_loop_task
            .gate_payload_json
            .as_deref()
            .expect("gate_payload_json must be persisted"),
    )
    .expect("parse gate_payload_json");
    assert_eq!(gate_payload["kind"], "loop_exhausted");
    assert_eq!(gate_payload["stepId"], "review_gate_loop");
    assert_eq!(gate_payload["iteration"], 2);
    assert_eq!(gate_payload["maxIterations"], 2);
    assert_eq!(gate_payload["lastVerdict"], "NEEDS_FIX");
    assert_eq!(gate_payload["remainingFindings"], json!(["finding-iter-2"]));
    assert_eq!(gate_payload["history"].as_array().unwrap().len(), 2);

    // Verify full #368 / PR #380 WorkflowGatePayload compatibility
    assert_eq!(gate_payload["runId"], gate_run.id);
    assert_eq!(gate_payload["taskId"], gate_loop_task.id);
    assert_eq!(gate_payload["taskKey"], "review_gate_loop");
    assert_eq!(gate_payload["sessionId"], session_id);
    assert_eq!(
        gate_payload["workflowId"].as_str(),
        gate_run.workflow_id.as_deref()
    );
    assert_eq!(gate_payload["workflowSlug"], "loop-exhaust-human-gate");
    assert!(gate_payload["workflowName"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty()));
    assert_eq!(gate_payload["stageId"], "quality");
    assert_eq!(gate_payload["stageName"], "Review Loop");
    assert!(gate_payload["title"]
        .as_str()
        .is_some_and(|s| s.contains("Human Gate")));
    assert!(gate_payload["prompt"]
        .as_str()
        .is_some_and(|s| s.contains("review_gate_loop")));
    assert!(gate_payload["summary"]
        .as_str()
        .is_some_and(|s| s.contains("2/2")));
    assert_eq!(gate_payload["previewArtifacts"], json!([]));
    assert!(gate_payload["upstreamOutputs"].is_object());
    assert_eq!(gate_payload["upstreamOutputs"]["verdict"], "NEEDS_FIX");
    assert_eq!(gate_payload["upstreamOutputs"]["iterationsUsed"], 2);
    let summary_pills = gate_payload["summaryPills"]
        .as_array()
        .expect("summaryPills array");
    let loop_pill = summary_pills
        .iter()
        .find(|p| p["kind"] == "loop")
        .expect("loop summary pill");
    assert_eq!(loop_pill["stepId"], "review_gate_loop");
    assert_eq!(loop_pill["verdict"], "NEEDS_FIX");
    assert_eq!(loop_pill["iteration"], 2);
    assert_eq!(loop_pill["maxIterations"], 2);
    assert_eq!(loop_pill["tone"], "warning");
    assert_eq!(gate_payload["availableActions"]["approve"]["enabled"], true);
    assert_eq!(
        gate_payload["availableActions"]["approve"]["label"],
        "Approve & Continue"
    );
    assert_eq!(
        gate_payload["availableActions"]["requestChanges"]["enabled"],
        false
    );
    assert_eq!(
        gate_payload["availableActions"]["requestChanges"]["label"],
        "Request Changes"
    );
    assert_eq!(gate_payload["availableActions"]["abort"]["enabled"], true);
    assert_eq!(gate_payload["availableActions"]["abort"]["label"], "Abort");
    let created_at_str = gate_payload["createdAt"]
        .as_str()
        .expect("createdAt RFC3339 string");
    assert!(
        DateTime::parse_from_rfc3339(created_at_str).is_ok(),
        "createdAt must be valid RFC3339 UTC timestamp, got: {}",
        created_at_str
    );

    let options = gate_payload["options"].as_array().expect("gate options");
    assert!(options.iter().any(|o| o["id"] == "approve" && o["next"] == "continue"));
    assert!(options.iter().any(|o| o["id"] == "abort" && o["next"] == "cancel"));
    assert_eq!(gate_payload["actions"]["approve"]["next"], "continue");
    assert_eq!(gate_payload["actions"]["abort"]["next"], "cancel");

    // Verify clean product wording (zero "0-token" jargon)
    let payload_str = gate_payload.to_string();
    assert!(!payload_str.to_ascii_lowercase().contains("0-token"));
    assert!(payload_str.contains("Human Gate"));

    // Downstream step remains pending (blocked behind gate)
    let publish_task = gate_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "publish_step")
        .expect("downstream task");
    assert_eq!(publish_task.status, "pending");

    // `handle_worker_rework_or_failure` must NOT reset an awaiting_gate loop task
    let retried = handle_worker_rework_or_failure(&db, None, &gate_loop_task.id)
        .await
        .expect("handle_worker_rework_or_failure");
    assert!(!retried);
    assert_eq!(
        get_teamwork_task(&db, &gate_loop_task.id)
            .await
            .unwrap()
            .status,
        "awaiting_gate"
    );

    // Verify emitted events include awaiting_gate for both task and run
    let events = sink.events();
    assert!(events.iter().any(|(name, payload)| {
        name == "teamwork:run_updated"
            && payload.get("status").and_then(Value::as_str) == Some("awaiting_gate")
    }));
    assert!(events.iter().any(|(name, payload)| {
        name == "teamwork:task_updated"
            && payload.get("status").and_then(Value::as_str) == Some("awaiting_gate")
    }));

    // 4B. `onExhausted: fail`
    let fail_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-exhaust-fail
name: Exhausted Loop Fail Policy
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_fail_loop
        kind: loop
        title: Fail-Fast Review Loop
        maxIterations: 2
        onExhausted: fail
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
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
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
  - id: ship
    name: Ship
    steps:
      - id: after_fail_step
        kind: check
        title: Downstream After Fail
        command: |
          {downstream_cmd}
        expect: exit_0
"#,
        downstream_cmd = cmd_echo_stdout(
            "SHOULD_NOT_RUN PASSED=${{ steps.review_fail_loop.outputs.passed }} EXHAUSTED=${{ steps.review_fail_loop.outputs.exhausted }} MAX=${{ steps.review_fail_loop.outputs.maxIterations }} TOTAL=${{ steps.review_fail_loop.outputs.totalDurationMs }} TELEMETRY=${{ steps.review_fail_loop.outputs.telemetry }} POSTFIX=${{ steps.review_fail_loop.outputs.lastPostFixCheck }}"
        )
    );

    let (fail_run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, &fail_yaml, BTreeMap::new()).await;

    let fail_runner = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            "Security issue remains",
            Some(json!({
                "verdict": "needs_rework",
                "findings": ["unresolved-security-bug"]
            })),
            LoopSubstepTelemetry::default(),
            20,
        )),
        LoopSubstepPhase::Optimizer => {
            assert_eq!(
                req.iteration, 1,
                "fixer must NOT run after final evaluation (iteration 2/2)"
            );
            Ok(ok_substep_result(
                "Partial fix attempt",
                None,
                LoopSubstepTelemetry::default(),
                25,
            ))
        }
    });

    let acp = new_ephemeral_acp_manager();
    let _outbound = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project_id.clone()),
            name: "Loop Exhaust Fail Receiver".to_string(),
            url: "http://127.0.0.1:1/loop-exhaust-fail".to_string(),
            events: vec![WORKFLOW_EVENT_RUN_FAILED.to_string()],
            max_retries: Some(0),
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn),
        db.clone(),
        acp.clone(),
        fail_run.id.clone(),
        fail_runner.clone(),
    )
    .await;

    assert_eq!(fail_runner.evaluator_calls().len(), 2);
    assert_eq!(fail_runner.optimizer_calls().len(), 1);

    let fail_snap = get_teamwork_run_snapshot(&db, fail_run.id.clone())
        .await
        .expect("fail snapshot");
    assert_eq!(
        fail_snap.run.status, "failed",
        "onExhausted: fail must terminate the run as failed (no Retry/Skip pause)"
    );
    assert!(fail_snap.run.completed_at.is_some());
    let fail_err = fail_snap.run.error.as_deref().unwrap_or_default();
    assert!(
        fail_err.contains("Review ⇄ Fix Loop exhausted on review_fail_loop (onExhausted=fail)")
            && fail_err.contains("unresolved-security-bug"),
        "expected terminal loop exhaustion error with findings, got: {:?}",
        fail_snap.run.error
    );
    let run_events = sink.events();
    assert!(
        run_events.iter().any(|(name, payload)| {
            name == "teamwork:run_updated"
                && payload["id"] == fail_run.id
                && payload["status"] == "failed"
        }),
        "expected terminal failed teamwork:run_updated event, got: {:?}",
        run_events
    );
    assert!(
        !run_events
            .iter()
            .any(|(name, payload)| name == "teamwork:run_updated"
                && payload["status"] == "paused"),
        "onExhausted: fail must not emit a paused run status"
    );

    let delivery_deadline = Instant::now() + Duration::from_secs(30);
    let failed_delivery = loop {
        let deliveries = list_workflow_outbound_deliveries(&db, None, Some(&fail_run.id), Some(20))
            .await
            .expect("list outbound deliveries");
        if let Some(delivery) = deliveries
            .into_iter()
            .find(|d| d.event_type == WORKFLOW_EVENT_RUN_FAILED)
        {
            break delivery;
        }
        assert!(
            Instant::now() < delivery_deadline,
            "timed out waiting for workflow.run.failed outbound delivery"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    let failed_event_payload: Value =
        serde_json::from_str(&failed_delivery.payload_json).expect("parse failed event payload");
    assert_eq!(failed_event_payload["run"]["status"], "failed");
    assert_eq!(failed_event_payload["data"]["status"], "failed");
    assert_eq!(
        failed_event_payload["data"]["failedTaskKeys"],
        json!(["review_fail_loop"])
    );
    assert_eq!(failed_event_payload["data"]["failedCheckKeys"], json!([]));
    assert_eq!(
        failed_event_payload["data"]["failedLoopKeys"],
        json!(["review_fail_loop"])
    );
    assert!(failed_event_payload["data"]["error"]
        .as_str()
        .unwrap_or("")
        .contains("onExhausted=fail"));

    let fail_loop_task = fail_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "review_fail_loop")
        .expect("fail loop task");
    assert_eq!(fail_loop_task.status, "failed");
    assert_eq!(fail_loop_task.loop_iteration, 2);
    assert!(fail_loop_task.gate_payload_json.is_none());
    assert!(fail_loop_task
        .result_summary
        .as_deref()
        .unwrap_or_default()
        .contains("2/2"));
    assert!(fail_loop_task
        .rework_feedback
        .as_deref()
        .unwrap_or_default()
        .contains("unresolved-security-bug"));

    let fail_out: Value =
        serde_json::from_str(fail_loop_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(fail_out["exhausted"], true);
    assert_eq!(fail_out["passed"], false);
    assert_eq!(fail_out["iterationsUsed"], 2);
    assert_eq!(fail_out["history"].as_array().unwrap().len(), 2);

    // Downstream task stays pending
    let after_fail_task = fail_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "after_fail_step")
        .expect("downstream after fail");
    assert_eq!(after_fail_task.status, "pending");

    // `handle_worker_rework_or_failure` must NEVER auto-retry an exhausted loop task
    let retried_fail = handle_worker_rework_or_failure(&db, None, &fail_loop_task.id)
        .await
        .expect("handle_worker_rework_or_failure");
    assert!(!retried_fail);
    assert_eq!(
        get_teamwork_task(&db, &fail_loop_task.id)
            .await
            .unwrap()
            .status,
        "failed"
    );
}

// ---------------------------------------------------------------------------
// 5. Hard Runtime Cap (`1..=10`) Against Tampered DB Rows & Node Config
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_hard_runtime_cap_enforced_against_tampered_db_and_node_config() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-hard-cap");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Hard Cap").await;

    let base_yaml = |id: &str| {
        format!(
            r#"apiVersion: helix.workflow/v1
id: {id}
name: Hard Cap Test ({id})
version: 1
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: capped_loop
        kind: loop
        title: Capped Loop
        maxIterations: 3
        onExhausted: fail
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix iter ${{{{ loop.iteration }}}}"
"#
        )
    };

    // 5A. Tampered DB `loop_max_iterations = 99` and `node_config.maxIterations = 50` -> clamped to 10
    let (run_hi, tasks_hi) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        &base_yaml("cap-high"),
        BTreeMap::new(),
    )
    .await;
    let task_hi = &tasks_hi[0];
    let mut cfg_hi: Value =
        serde_json::from_str(task_hi.node_config_json.as_deref().unwrap()).unwrap();
    cfg_hi["maxIterations"] = json!(50);
    sqlx::query(
        "UPDATE teamwork_tasks SET loop_max_iterations = 99, node_config_json = ? WHERE id = ?",
    )
    .bind(cfg_hi.to_string())
    .bind(&task_hi.id)
    .execute(&db)
    .await
    .expect("tamper high cap");

    let tampered_hi = get_teamwork_task(&db, &task_hi.id).await.unwrap();
    let parsed_hi = parse_workflow_node_config(tampered_hi.node_config_json.as_deref()).unwrap();
    assert_eq!(resolve_effective_loop_max_iterations(&tampered_hi, &parsed_hi), 10);

    let runner_hi = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            "Still needs fix",
            Some(json!({ "verdict": "NEEDS_FIX" })),
            LoopSubstepTelemetry::default(),
            5,
        )),
        LoopSubstepPhase::Optimizer => Ok(ok_substep_result(
            "Attempted fix",
            None,
            LoopSubstepTelemetry::default(),
            5,
        )),
    });

    execute_loop_task_with_runner(
        None,
        db.clone(),
        None,
        run_hi.clone(),
        TeamworkRunConfig::default(),
        tampered_hi,
        runner_hi.clone(),
        None,
    )
    .await;

    assert_eq!(
        runner_hi.evaluator_calls().len(),
        10,
        "tampered maxIterations=99 must strictly cap at 10 evaluator iterations"
    );
    assert_eq!(runner_hi.optimizer_calls().len(), 9);
    let after_hi = get_teamwork_task(&db, &task_hi.id).await.unwrap();
    assert_eq!(after_hi.status, "failed");
    assert_eq!(after_hi.loop_iteration, 10);
    assert_eq!(after_hi.loop_max_iterations, Some(10));

    // 5B. Tampered DB `loop_max_iterations = 0` and `-1` -> clamped to 1
    for (suffix, bad_db_max) in [("zero", 0_i64), ("neg", -1_i64)] {
        let (run_lo, tasks_lo) = save_and_compile_yaml(
            &db,
            &project_id,
            &session_id,
            &base_yaml(&format!("cap-{}", suffix)),
            BTreeMap::new(),
        )
        .await;
        let task_lo = &tasks_lo[0];
        let mut cfg_lo: Value =
            serde_json::from_str(task_lo.node_config_json.as_deref().unwrap()).unwrap();
        cfg_lo["maxIterations"] = json!(0);
        sqlx::query(
            "UPDATE teamwork_tasks SET loop_max_iterations = ?, node_config_json = ? WHERE id = ?",
        )
        .bind(bad_db_max)
        .bind(cfg_lo.to_string())
        .bind(&task_lo.id)
        .execute(&db)
        .await
        .expect("tamper low cap");

        let tampered_lo = get_teamwork_task(&db, &task_lo.id).await.unwrap();
        let parsed_lo =
            parse_workflow_node_config(tampered_lo.node_config_json.as_deref()).unwrap();
        assert_eq!(resolve_effective_loop_max_iterations(&tampered_lo, &parsed_lo), 1);

        let runner_lo = ScriptedLoopRunner::new(|req| match req.phase {
            LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
                "Needs fix on sole iteration",
                Some(json!({ "verdict": "NEEDS_FIX" })),
                LoopSubstepTelemetry::default(),
                5,
            )),
            LoopSubstepPhase::Optimizer => {
                panic!("fixer must never run when maxIterations is clamped to 1")
            }
        });

        execute_loop_task_with_runner(
            None,
            db.clone(),
            None,
            run_lo.clone(),
            TeamworkRunConfig::default(),
            tampered_lo,
            runner_lo.clone(),
            None,
        )
        .await;

        assert_eq!(runner_lo.evaluator_calls().len(), 1);
        assert_eq!(runner_lo.optimizer_calls().len(), 0);
        let after_lo = get_teamwork_task(&db, &task_lo.id).await.unwrap();
        assert_eq!(after_lo.status, "failed");
        assert_eq!(after_lo.loop_iteration, 1);
        assert_eq!(after_lo.loop_max_iterations, Some(1));
    }
}

// ---------------------------------------------------------------------------
// 6. Crash / Restart Reconciliation Persistence (`loop_iteration`, history, `awaiting_gate`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_crash_restart_reconciliation_preserves_iteration_history_and_awaiting_gate() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-restart");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Restart Persistence").await;

    let make_loop_yaml = |id: &str, max_iter: u32| {
        format!(
            r#"apiVersion: helix.workflow/v1
id: {id}
name: Crash Recovery Loop ({id})
version: 1
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: resilient_loop
        kind: loop
        title: Resilient Review Loop
        maxIterations: {max_iter}
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Resume iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}} findings=[${{{{ loop.previousFindings }}}}] stderr=[${{{{ loop.previousCheckStderr }}}}]"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
"#
        )
    };

    // 6A. Simulate mid-loop crash at `loop_iteration = 2` (with maxIterations = 3)
    let (run, tasks) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        &make_loop_yaml("crash-mid-loop", 3),
        BTreeMap::new(),
    )
    .await;
    let task = &tasks[0];

    let persisted_history = vec![
        LoopIterationRecord {
            iteration: 1,
            started_at: Utc::now().to_rfc3339(),
            completed_at: Utc::now().to_rfc3339(),
            verdict: "NEEDS_FIX".to_string(),
            passed: false,
            findings: vec!["iter1-finding".to_string()],
            evaluator_summary: "Iter 1 review".to_string(),
            evaluator_outputs: BTreeMap::from([
                ("verdict".to_string(), json!("NEEDS_FIX")),
                ("findings".to_string(), json!(["iter1-finding"])),
            ]),
            evaluator_session_id: None,
            evaluator_agent_connection_id: None,
            evaluator_agent_name: None,
            evaluator_model: None,
            evaluator_duration_ms: 50,
            evaluator_telemetry: LoopSubstepTelemetry::default(),
            optimizer_summary: Some("Iter 1 fix".to_string()),
            optimizer_session_id: None,
            optimizer_agent_connection_id: None,
            optimizer_agent_name: None,
            optimizer_model: None,
            optimizer_worktree_branch: None,
            optimizer_duration_ms: Some(60),
            optimizer_telemetry: None,
            post_fix_check: Some(LoopPostFixCheckRecord {
                command: "cargo test".to_string(),
                expect: "exit_0".to_string(),
                exit_code: 1,
                passed: false,
                timed_out: false,
                duration_ms: 35,
                stdout_tail: String::new(),
                stderr_tail: "CRASH_PERSISTED_STDERR".to_string(),
                detail: "exit code 1".to_string(),
            }),
            duration_ms: 145,
            total_tokens: 0,
        },
        LoopIterationRecord {
            iteration: 2,
            started_at: Utc::now().to_rfc3339(),
            completed_at: Utc::now().to_rfc3339(),
            verdict: "NEEDS_FIX".to_string(),
            passed: false,
            findings: vec!["iter2-persisted-finding".to_string()],
            evaluator_summary: "Iter 2 review before crash".to_string(),
            evaluator_outputs: BTreeMap::from([
                ("verdict".to_string(), json!("NEEDS_FIX")),
                ("findings".to_string(), json!(["iter2-persisted-finding"])),
            ]),
            evaluator_session_id: None,
            evaluator_agent_connection_id: None,
            evaluator_agent_name: None,
            evaluator_model: None,
            evaluator_duration_ms: 45,
            evaluator_telemetry: LoopSubstepTelemetry::default(),
            optimizer_summary: None,
            optimizer_session_id: None,
            optimizer_agent_connection_id: None,
            optimizer_agent_name: None,
            optimizer_model: None,
            optimizer_worktree_branch: None,
            optimizer_duration_ms: None,
            optimizer_telemetry: None,
            post_fix_check: None,
            duration_ms: 45,
            total_tokens: 0,
        },
    ];
    let persisted_outputs = json!({
        "verdict": "NEEDS_FIX",
        "passed": false,
        "exhausted": false,
        "iterations": 2,
        "iterationsUsed": 2,
        "maxIterations": 3,
        "findings": ["iter2-persisted-finding"],
        "history": persisted_history
    })
    .to_string();

    sqlx::query("UPDATE teamwork_runs SET status = 'running' WHERE id = ?")
        .bind(&run.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', loop_iteration = 2, outputs_json = ? WHERE id = ?",
    )
    .bind(&persisted_outputs)
    .bind(&task.id)
    .execute(&db)
    .await
    .unwrap();

    // Run startup crash reconciliation
    let rec_summary = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile");
    assert_eq!(rec_summary.runs_reconciled, 1);
    assert_eq!(rec_summary.tasks_reset, 1);

    let reconciled_run = get_teamwork_run(&db, &run.id).await.unwrap();
    assert_eq!(reconciled_run.status, "paused");
    let reconciled_task = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(reconciled_task.status, "pending");
    assert_eq!(
        reconciled_task.loop_iteration, 2,
        "reconciliation MUST preserve loop_iteration=2 and never reset it to 0"
    );
    assert_eq!(
        reconciled_task.outputs_json.as_deref(),
        Some(persisted_outputs.as_str()),
        "reconciliation MUST preserve persisted outputs_json history"
    );

    // Resume execution: only iteration 3/3 remains; must NOT restart at iteration 1!
    sqlx::query("UPDATE teamwork_runs SET status = 'running' WHERE id = ?")
        .bind(&run.id)
        .execute(&db)
        .await
        .unwrap();

    let resume_runner = ScriptedLoopRunner::new(|req| {
        assert_eq!(req.phase, LoopSubstepPhase::Evaluator);
        assert_eq!(
            req.iteration, 3,
            "resumed loop must continue at iteration 3 (never reset to 1)"
        );
        assert_eq!(req.max_iterations, 3);
        Ok(ok_substep_result(
            "Still needs fix on final resumed iteration",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": ["iter3-final-finding"]
            })),
            LoopSubstepTelemetry::default(),
            30,
        ))
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        run.id.clone(),
        resume_runner.clone(),
    )
    .await;

    assert_eq!(resume_runner.evaluator_calls().len(), 1);
    assert_eq!(resume_runner.optimizer_calls().len(), 0);
    let resumed_eval = &resume_runner.evaluator_calls()[0];
    assert!(resumed_eval
        .interpolated_prompt
        .contains("Resume iter=3/3"));
    assert!(resumed_eval
        .interpolated_prompt
        .contains("iter2-persisted-finding"));
    assert!(resumed_eval
        .interpolated_prompt
        .contains("CRASH_PERSISTED_STDERR"));

    let resumed_snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("resumed snapshot");
    assert_eq!(resumed_snap.run.status, "awaiting_gate");
    let resumed_task = &resumed_snap.tasks[0];
    assert_eq!(resumed_task.status, "awaiting_gate");
    assert_eq!(resumed_task.loop_iteration, 3);
    let resumed_out: Value =
        serde_json::from_str(resumed_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(
        resumed_out["history"].as_array().unwrap().len(),
        3,
        "resumed history must preserve prior 2 iterations + append iteration 3"
    );

    // 6B. Verify `awaiting_gate` run & task survive subsequent restart reconciliation untouched!
    let gate_payload_before = resumed_task.gate_payload_json.clone();
    let rec_gate = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile awaiting_gate");
    assert_eq!(rec_gate.runs_reconciled, 0);
    assert_eq!(rec_gate.tasks_reset, 0);
    assert_eq!(get_teamwork_run(&db, &run.id).await.unwrap().status, "awaiting_gate");
    let gate_task_after = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(gate_task_after.status, "awaiting_gate");
    assert_eq!(gate_task_after.loop_iteration, 3);
    assert_eq!(gate_task_after.gate_payload_json, gate_payload_before);

    // 6C. Crash at `loop_iteration == maxIterations` -> resume immediately escalates with 0 calls
    let (cap_run, cap_tasks) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        &make_loop_yaml("crash-at-cap", 2),
        BTreeMap::new(),
    )
    .await;
    let cap_task = &cap_tasks[0];
    sqlx::query("UPDATE teamwork_runs SET status = 'running' WHERE id = ?")
        .bind(&cap_run.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'in_progress', loop_iteration = 2, outputs_json = ? WHERE id = ?",
    )
    .bind(&persisted_outputs)
    .bind(&cap_task.id)
    .execute(&db)
    .await
    .unwrap();

    let rec_cap = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile cap");
    assert_eq!(rec_cap.runs_reconciled, 1);
    assert_eq!(rec_cap.tasks_reset, 1);
    assert_eq!(get_teamwork_task(&db, &cap_task.id).await.unwrap().loop_iteration, 2);

    sqlx::query("UPDATE teamwork_runs SET status = 'running' WHERE id = ?")
        .bind(&cap_run.id)
        .execute(&db)
        .await
        .unwrap();

    let zero_call_runner = ScriptedLoopRunner::new(|req| {
        panic!("must NOT run any substep when persisted loop_iteration >= maxIterations: {:?}", req.phase)
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        cap_run.id.clone(),
        zero_call_runner.clone(),
    )
    .await;

    assert_eq!(zero_call_runner.calls().len(), 0);
    assert_eq!(
        get_teamwork_run(&db, &cap_run.id).await.unwrap().status,
        "awaiting_gate"
    );
    let cap_task_after = get_teamwork_task(&db, &cap_task.id).await.unwrap();
    assert_eq!(cap_task_after.status, "awaiting_gate");
    assert_eq!(cap_task_after.loop_iteration, 2);
}

// ---------------------------------------------------------------------------
// 7. Built-In `feature-ship` & `pr-review-fix` Blueprint Loop Smoke Check + Verdict Parser
// ---------------------------------------------------------------------------

#[tokio::test]
async fn builtin_feature_ship_and_pr_review_fix_loop_compilation_smoke_check() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-blueprints");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Blueprints").await;

    // 7A. `builtin:feature-ship`
    let mut fs_inputs = BTreeMap::new();
    fs_inputs.insert("issue".to_string(), json!("#369"));
    fs_inputs.insert(
        "goal".to_string(),
        json!("Ship bounded Review-Fix loop stage"),
    );

    let (_fs_run, fs_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session_id.clone(),
            workflow_id: "builtin:feature-ship".to_string(),
            inputs: fs_inputs,
            project_id: Some(project_id.clone()),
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
    .expect("compile builtin:feature-ship");

    let fs_loop = fs_tasks
        .iter()
        .find(|t| t.task_key == "review_fix")
        .expect("feature-ship review_fix loop task");
    assert_eq!(fs_loop.node_kind, "loop");
    assert_eq!(fs_loop.loop_group_id.as_deref(), Some("review_fix"));
    assert_eq!(fs_loop.loop_iteration, 0);
    assert_eq!(fs_loop.loop_max_iterations, Some(3));
    assert!(!fs_loop.use_worktree);

    let fs_cfg = parse_workflow_node_config(fs_loop.node_config_json.as_deref())
        .expect("parse feature-ship loop config");
    assert_eq!(fs_cfg.max_iterations, Some(3));
    assert_eq!(fs_cfg.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
    let fs_eval = fs_cfg.evaluator.as_ref().expect("feature-ship evaluator");
    assert_eq!(fs_eval.role.as_deref(), Some("reviewer"));
    assert_eq!(fs_eval.use_worktree, Some(false));
    assert!(fs_eval.outputs.contains_key("verdict"));
    let fs_opt = fs_cfg.optimizer.as_ref().expect("feature-ship optimizer");
    assert_eq!(fs_opt.role.as_deref(), Some("implementer"));
    assert_eq!(fs_opt.use_worktree, Some(true));
    let fs_pfc = fs_cfg
        .post_fix_check
        .as_ref()
        .expect("feature-ship postFixCheck");
    assert_eq!(fs_pfc.command.trim(), "pnpm run build");
    assert_eq!(fs_pfc.expect, Some(CheckExpectation::Exit0));

    // 7B. `builtin:pr-review-fix`
    let mut pr_inputs = BTreeMap::new();
    pr_inputs.insert("pr_number".to_string(), json!("#369"));

    let (_pr_run, pr_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session_id.clone(),
            workflow_id: "builtin:pr-review-fix".to_string(),
            inputs: pr_inputs,
            project_id: Some(project_id.clone()),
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
    .expect("compile builtin:pr-review-fix");

    let pr_loop = pr_tasks
        .iter()
        .find(|t| t.task_key == "resolve_findings")
        .expect("pr-review-fix resolve_findings loop task");
    assert_eq!(pr_loop.node_kind, "loop");
    assert_eq!(pr_loop.loop_group_id.as_deref(), Some("resolve_findings"));
    assert_eq!(pr_loop.loop_iteration, 0);
    assert_eq!(pr_loop.loop_max_iterations, Some(3));
    assert!(!pr_loop.use_worktree);

    let pr_cfg = parse_workflow_node_config(pr_loop.node_config_json.as_deref())
        .expect("parse pr-review-fix loop config");
    assert_eq!(pr_cfg.max_iterations, Some(3));
    assert_eq!(pr_cfg.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
    let pr_eval = pr_cfg.evaluator.as_ref().expect("pr-review-fix evaluator");
    assert_eq!(pr_eval.role.as_deref(), Some("reviewer"));
    assert_eq!(pr_eval.use_worktree, Some(false));
    assert!(pr_eval.outputs.contains_key("verdict"));
    let pr_opt = pr_cfg.optimizer.as_ref().expect("pr-review-fix optimizer");
    assert_eq!(pr_opt.role.as_deref(), Some("implementer"));
    assert_eq!(pr_opt.use_worktree, Some(true));
    let pr_pfc = pr_cfg
        .post_fix_check
        .as_ref()
        .expect("pr-review-fix postFixCheck");
    assert_eq!(pr_pfc.command.trim(), "git diff --check");
    assert_eq!(pr_pfc.expect, Some(CheckExpectation::Exit0));

    // 7C. Verdict normalization matrix
    for v in ["pass", "PASS", "approve", "APPROVE", "approved", " Approved "] {
        assert_eq!(parse_loop_verdict_pass(v), Some(true), "verdict `{}`", v);
    }
    for v in [
        "needs_rework",
        "NEEDS_REWORK",
        "needs_fix",
        "NEEDS_FIX",
        "reject",
        "rejected",
        "fail",
        "failed",
    ] {
        assert_eq!(parse_loop_verdict_pass(v), Some(false), "verdict `{}`", v);
    }
    assert_eq!(parse_loop_verdict_pass("maybe"), None);
    assert_eq!(parse_loop_verdict_pass(""), None);
}

// ---------------------------------------------------------------------------
// 8. Mid-Loop Cancellation (`cancel_teamwork_run`) & `postFixCheck.pattern` Validation
// ---------------------------------------------------------------------------

struct BlockingCancelLoopRunner {
    started_notify: Arc<Notify>,
    eval_count: Arc<AtomicU64>,
    opt_count: Arc<AtomicU64>,
    block_on_phase: LoopSubstepPhase,
}

#[async_trait]
impl LoopSubstepRunner for BlockingCancelLoopRunner {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String> {
        match req.phase {
            LoopSubstepPhase::Evaluator => {
                self.eval_count.fetch_add(1, Ordering::SeqCst);
            }
            LoopSubstepPhase::Optimizer => {
                self.opt_count.fetch_add(1, Ordering::SeqCst);
            }
        }

        if req.phase == self.block_on_phase {
            self.started_notify.notify_one();
            // Simulate a slow in-flight agent turn that must be interrupted promptly on cancel.
            tokio::time::sleep(Duration::from_secs(30)).await;
        }

        match req.phase {
            LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
                "Needs fix before postFixCheck",
                Some(json!({
                    "verdict": "NEEDS_FIX",
                    "findings": ["trigger postFixCheck"]
                })),
                LoopSubstepTelemetry::default(),
                5,
            )),
            LoopSubstepPhase::Optimizer => {
                self.started_notify.notify_one();
                Ok(ok_substep_result(
                    "Applied fix before long postFixCheck",
                    None,
                    LoopSubstepTelemetry::default(),
                    5,
                ))
            }
        }
    }
}

#[tokio::test]
async fn loop_stage_mid_loop_cancellation_exits_promptly_and_preserves_cancelled_state() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-loop-cancel");
    let (project_id, session_id, _agent_id) =
        setup_project_and_session(&db, &temp_proj.path, "loop-cancel").await;

    // 8A. Cancel mid-loop while evaluator substep is running
    let yaml_substep = r#"apiVersion: helix.workflow/v1
id: loop-cancel-substep
name: Loop Cancel Substep Test
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_fix
        kind: loop
        title: Review and Fix
        maxIterations: 5
        onExhausted: human_gate
        evaluator:
          role: reviewer
          prompt: "Eval iter ${{ loop.iteration }}"
          outputs:
            verdict: { type: enum, values: [APPROVE, NEEDS_FIX], required: true }
            findings: { type: string_array, required: false }
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{ loop.previousFindings }}"
"#;

    let (run_a, tasks_a) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        yaml_substep,
        BTreeMap::new(),
    )
    .await;
    let task_a_id = tasks_a[0].id.clone();

    let started_a = Arc::new(Notify::new());
    let eval_count_a = Arc::new(AtomicU64::new(0));
    let opt_count_a = Arc::new(AtomicU64::new(0));
    let runner_a: Arc<dyn LoopSubstepRunner> = Arc::new(BlockingCancelLoopRunner {
        started_notify: started_a.clone(),
        eval_count: eval_count_a.clone(),
        opt_count: opt_count_a.clone(),
        block_on_phase: LoopSubstepPhase::Evaluator,
    });

    let acp_a = new_ephemeral_acp_manager();
    let db_bg = db.clone();
    let acp_bg = acp_a.clone();
    let run_a_id = run_a.id.clone();
    let dag_handle = tokio::spawn(async move {
        execute_teamwork_dag_with_loop_runner(None, db_bg, acp_bg, run_a_id, runner_a).await;
    });

    tokio::time::timeout(Duration::from_secs(5), started_a.notified())
        .await
        .expect("evaluator substep should start promptly");

    let cancel_started = Instant::now();
    let cancelled_run = cancel_teamwork_run(None, db.clone(), acp_a.clone(), run_a.id.clone())
        .await
        .expect("cancel_teamwork_run");
    assert_eq!(cancelled_run.status, "cancelled");

    tokio::time::timeout(Duration::from_secs(5), dag_handle)
        .await
        .expect("DAG must exit promptly on cancel_teamwork_run")
        .expect("DAG join");
    assert!(
        cancel_started.elapsed() < Duration::from_secs(5),
        "cancellation must not wait for 30s substep sleep"
    );

    assert_eq!(eval_count_a.load(Ordering::SeqCst), 1);
    assert_eq!(
        opt_count_a.load(Ordering::SeqCst),
        0,
        "fixer must not run after cancellation"
    );
    let final_run_a = get_teamwork_run(&db, &run_a.id).await.unwrap();
    let final_task_a = get_teamwork_task(&db, &task_a_id).await.unwrap();
    assert_eq!(final_run_a.status, "cancelled");
    assert_ne!(final_task_a.status, "in_progress");
    assert_ne!(final_task_a.status, "completed");
    assert_ne!(final_task_a.status, "awaiting_gate");
    assert_eq!(final_task_a.loop_iteration, 1);

    // 8B. Cancel mid-loop while a slow `postFixCheck` shell command is executing
    let sleep_cmd = cmd_sleep_secs(30);
    let yaml_pfc = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-cancel-pfc
name: Loop Cancel PostFixCheck Test
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_fix
        kind: loop
        title: Review and Fix With Slow Check
        maxIterations: 4
        onExhausted: fail
        evaluator:
          role: reviewer
          prompt: "Eval iter ${{{{ loop.iteration }}}}"
          outputs:
            verdict: {{ type: enum, values: [APPROVE, NEEDS_FIX], required: true }}
            findings: {{ type: string_array, required: false }}
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
        postFixCheck:
          command: "{}"
          expect: exit_0
          timeoutSeconds: 60
"#,
        sleep_cmd
    );

    let (run_b, tasks_b) =
        save_and_compile_yaml(&db, &project_id, &session_id, &yaml_pfc, BTreeMap::new()).await;
    let task_b_id = tasks_b[0].id.clone();

    let opt_done_b = Arc::new(Notify::new());
    let eval_count_b = Arc::new(AtomicU64::new(0));
    let opt_count_b = Arc::new(AtomicU64::new(0));
    let opt_done_b_clone = opt_done_b.clone();
    let eval_count_b_clone = eval_count_b.clone();
    let opt_count_b_clone = opt_count_b.clone();
    let runner_b = ScriptedLoopRunner::new(move |req| match req.phase {
        LoopSubstepPhase::Evaluator => {
            eval_count_b_clone.fetch_add(1, Ordering::SeqCst);
            Ok(ok_substep_result(
                "Needs fix",
                Some(json!({ "verdict": "NEEDS_FIX", "findings": ["check slow"] })),
                LoopSubstepTelemetry::default(),
                2,
            ))
        }
        LoopSubstepPhase::Optimizer => {
            opt_count_b_clone.fetch_add(1, Ordering::SeqCst);
            opt_done_b_clone.notify_one();
            Ok(ok_substep_result(
                "Applied fix",
                None,
                LoopSubstepTelemetry::default(),
                2,
            ))
        }
    });

    let acp_b = new_ephemeral_acp_manager();
    let db_bg = db.clone();
    let acp_bg = acp_b.clone();
    let run_b_id = run_b.id.clone();
    let dag_handle_b = tokio::spawn(async move {
        execute_teamwork_dag_with_loop_runner(None, db_bg, acp_bg, run_b_id, runner_b).await;
    });

    tokio::time::timeout(Duration::from_secs(5), opt_done_b.notified())
        .await
        .expect("optimizer should finish and enter postFixCheck");
    // Give postFixCheck a brief moment to spawn the shell process before cancelling.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let pfc_cancel_started = Instant::now();
    let cancelled_b = cancel_teamwork_run(None, db.clone(), acp_b.clone(), run_b.id.clone())
        .await
        .expect("cancel_teamwork_run during postFixCheck");
    assert_eq!(cancelled_b.status, "cancelled");

    tokio::time::timeout(Duration::from_secs(5), dag_handle_b)
        .await
        .expect("DAG must abort running postFixCheck promptly on cancel")
        .expect("DAG join b");
    assert!(
        pfc_cancel_started.elapsed() < Duration::from_secs(5),
        "cancellation must abort slow postFixCheck without waiting 30s"
    );

    assert_eq!(
        eval_count_b.load(Ordering::SeqCst),
        1,
        "must not start iteration 2 evaluator after cancellation"
    );
    assert_eq!(opt_count_b.load(Ordering::SeqCst), 1);
    let final_run_b = get_teamwork_run(&db, &run_b.id).await.unwrap();
    let final_task_b = get_teamwork_task(&db, &task_b_id).await.unwrap();
    assert_eq!(final_run_b.status, "cancelled");
    assert_ne!(final_task_b.status, "in_progress");
    assert_ne!(final_task_b.status, "completed");
    assert_ne!(final_task_b.status, "awaiting_gate");

    // 8C. Validator checks template references inside `postFixCheck.pattern`
    let bad_pattern_yaml = r#"apiVersion: helix.workflow/v1
id: bad-pfc-pattern
name: Bad PostFixCheck Pattern
mode: strict
inputs:
  expected_token:
    type: string
    default: OK
stages:
  - id: review
    name: Review
    steps:
      - id: review_fix
        kind: loop
        title: Review Loop
        maxIterations: 2
        evaluator:
          prompt: "Review"
          outputs:
            verdict: { type: enum, values: [APPROVE, NEEDS_FIX], required: true }
        fixer:
          prompt: "Fix"
        postFixCheck:
          command: "echo OK"
          expect: output_matches
          pattern: "${{ inputs.nonexistent_pattern_var }}"
"#;
    let bad_res = validate_workflow(bad_pattern_yaml, Some(WorkflowFormat::Yaml));
    assert!(!bad_res.valid);
    assert!(
        bad_res
            .diagnostics
            .iter()
            .any(|d| d.code == "UNKNOWN_INPUT_REFERENCE"
                && d.path.contains("postFixCheck.pattern")),
        "expected UNKNOWN_INPUT_REFERENCE on postFixCheck.pattern, got: {:?}",
        bad_res.diagnostics
    );

    let good_pattern_yaml =
        bad_pattern_yaml.replace("inputs.nonexistent_pattern_var", "inputs.expected_token");
    let good_res = validate_workflow(&good_pattern_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        good_res.valid,
        "expected valid workflow with inputs.expected_token in postFixCheck.pattern, got: {:?}",
        good_res.diagnostics
    );
}

// ---------------------------------------------------------------------------
// 9. Exhausted Loop Gate Interop with #368 Inbox & `resolve_workflow_gate`
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_exhausted_human_gate_surfaces_in_inbox_and_resolves_via_approve_and_abort() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-gate-interop");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "GateInterop").await;

    let make_yaml = |slug: &str| {
        format!(
            r#"apiVersion: helix.workflow/v1
id: {slug}
name: Loop Gate Interop Pipeline
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_fix
        kind: loop
        title: Review and Fix Cycle
        maxIterations: 2
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
  - id: ship
    name: Ship
    steps:
      - id: finalize_check
        kind: check
        title: Downstream Check After Approved Loop
        command: |
          {downstream_cmd}
        expect: exit_0
"#,
            slug = slug,
            downstream_cmd = cmd_echo_stdout(
                "DOWNSTREAM_VERDICT=${{ steps.review_fix.outputs.verdict }} ITERS=${{ steps.review_fix.outputs.iterationsUsed }} EXHAUSTED=${{ steps.review_fix.outputs.exhausted }} PASSED=${{ steps.review_fix.outputs.passed }} MAX=${{ steps.review_fix.outputs.maxIterations }} DECISION=${{ steps.review_fix.outputs.decision }} APPROVED=${{ steps.review_fix.outputs.approvedByHuman }} RESOLVED=${{ steps.review_fix.outputs.resolvedAt }}"
            )
        )
    };

    // 9A. Exhaust -> Inbox surfaces WorkflowApprovalGate -> resolve_workflow_gate("approve") -> downstream runs & completes
    let (run_approve, _) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        &make_yaml("loop-gate-approve"),
        BTreeMap::new(),
    )
    .await;

    let always_needs_fix = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            "Still needs work",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": [format!("finding-{}", req.iteration)]
            })),
            LoopSubstepTelemetry::default(),
            4,
        )),
        LoopSubstepPhase::Optimizer => Ok(ok_substep_result(
            "Partial fix",
            None,
            LoopSubstepTelemetry::default(),
            4,
        )),
    });

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let acp = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        run_approve.id.clone(),
        always_needs_fix.clone(),
    )
    .await;

    let snap_paused = get_teamwork_run_snapshot(&db, run_approve.id.clone())
        .await
        .expect("paused snapshot");
    assert_eq!(snap_paused.run.status, "awaiting_gate");
    let loop_task = snap_paused
        .tasks
        .iter()
        .find(|t| t.task_key == "review_fix")
        .expect("loop task");
    assert_eq!(loop_task.status, "awaiting_gate");

    // Verify realtime EVENT_WORKFLOW_GATE_AWAITING & inbox:updated were emitted immediately
    {
        let events = sink.events.lock().unwrap();
        assert!(
            events.iter().any(|(name, p)| {
                name == EVENT_WORKFLOW_GATE_AWAITING
                    && p["taskId"] == loop_task.id
                    && p["taskKey"] == "review_fix"
                    && p["projectId"] == project_id
            }),
            "expected EVENT_WORKFLOW_GATE_AWAITING for exhausted loop gate"
        );
        assert!(
            events.iter().any(|(name, _)| name == "inbox:updated"),
            "expected inbox:updated event"
        );
    }

    // Verify activity.rs surfaces the exhausted loop gate in Unified Inbox / Focus Deck / Mobile
    let action_items = list_action_needed_items(&db, &acp, None)
        .await
        .expect("list_action_needed_items");
    let gate_item = action_items
        .iter()
        .find(|item| {
            item.kind == ActionNeededKind::WorkflowApprovalGate
                && item.id == format!("workflow_gate:{}", loop_task.id)
        })
        .expect("exhausted loop gate must appear in action_needed");
    let parsed_gate: WorkflowGatePayload =
        serde_json::from_value(gate_item.payload.clone()).expect("deserialize WorkflowGatePayload");
    assert_eq!(parsed_gate.run_id, run_approve.id);
    assert_eq!(parsed_gate.task_id, loop_task.id);
    assert_eq!(parsed_gate.task_key, "review_fix");
    assert_eq!(
        parsed_gate.workflow_name.as_deref(),
        Some("Loop Gate Interop Pipeline")
    );
    assert_eq!(parsed_gate.stage_name.as_deref(), Some("Review Loop"));
    assert!(parsed_gate.available_actions.approve.enabled);
    assert!(!parsed_gate.available_actions.request_changes.enabled);
    assert!(parsed_gate.available_actions.abort.enabled);
    assert!(parsed_gate
        .summary_pills
        .iter()
        .any(|p| p.kind == "loop" && p.iteration == Some(2) && p.max_iterations == Some(2)));

    let inbox_before = get_inbox_summary(&db, &acp)
        .await
        .expect("get_inbox_summary before");
    assert!(inbox_before.action_needed.iter().any(|i| {
        i.kind == ActionNeededKind::WorkflowApprovalGate
            && i.id == format!("workflow_gate:{}", loop_task.id)
    }));

    // Request Changes without explicit routeTo is rejected cleanly when disabled on loop gate
    let rework_err = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run_approve.id.clone(),
            task_id: loop_task.id.clone(),
            decision: "request_changes".to_string(),
            note: Some("Please retry".to_string()),
            route_to: None,
        },
    )
    .await
    .expect_err("request_changes should be rejected when disabled on loop gate");
    assert!(rework_err.contains("approve") && rework_err.contains("abort"));

    // Resolve via "approve" -> loop completes preserving loop outputs + downstream check runs & completes run!
    let approve_res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run_approve.id.clone(),
            task_id: loop_task.id.clone(),
            decision: "approve".to_string(),
            note: Some("Ship as-is and follow up".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("resolve_workflow_gate approve");
    assert!(!approve_res.already_resolved);
    assert_eq!(approve_res.decision, "approve");
    assert_eq!(approve_res.task_status, "completed");
    assert_eq!(approve_res.run_status, "running");

    // Wait for resumed DAG to finish downstream `finalize_check` step
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let cur = get_teamwork_run(&db, &run_approve.id).await.unwrap();
        if cur.status == "completed" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for approved loop run to complete (status={})",
            cur.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let snap_done = get_teamwork_run_snapshot(&db, run_approve.id.clone())
        .await
        .expect("completed snapshot");
    assert_eq!(snap_done.run.status, "completed");
    let approved_loop_task = snap_done
        .tasks
        .iter()
        .find(|t| t.task_key == "review_fix")
        .unwrap();
    let approved_outputs: Value =
        serde_json::from_str(approved_loop_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(approved_outputs["decision"], "approve");
    assert_eq!(approved_outputs["approvedByHuman"], true);
    assert_eq!(approved_outputs["verdict"], "NEEDS_FIX");
    assert_eq!(approved_outputs["iterationsUsed"], 2);
    assert_eq!(approved_outputs["history"].as_array().unwrap().len(), 2);

    let downstream_task = snap_done
        .tasks
        .iter()
        .find(|t| t.task_key == "finalize_check")
        .unwrap();
    assert_eq!(downstream_task.status, "completed");
    let downstream_out: Value =
        serde_json::from_str(downstream_task.outputs_json.as_deref().unwrap()).unwrap();
    let stdout = downstream_out["stdout_tail"].as_str().unwrap_or_default();
    assert!(
        stdout.contains("DOWNSTREAM_VERDICT=NEEDS_FIX")
            && stdout.contains("ITERS=2")
            && stdout.contains("EXHAUSTED=true")
            && stdout.contains("PASSED=false")
            && stdout.contains("MAX=2")
            && stdout.contains("DECISION=approve")
            && stdout.contains("APPROVED=true")
            && stdout.contains("RESOLVED=")
            && !stdout.contains("RESOLVED=${{"),
        "expected downstream check to interpolate preserved loop + gate outputs, got: {}",
        stdout
    );

    {
        let events = sink.events.lock().unwrap();
        assert!(events.iter().any(|(name, p)| {
            name == EVENT_WORKFLOW_GATE_RESOLVED
                && p["taskId"] == loop_task.id
                && p["decision"] == "approve"
        }));
    }

    // Inbox no longer shows the resolved loop gate
    let inbox_after = get_inbox_summary(&db, &acp)
        .await
        .expect("get_inbox_summary after approve");
    assert!(!inbox_after.action_needed.iter().any(|i| {
        i.kind == ActionNeededKind::WorkflowApprovalGate
            && i.id == format!("workflow_gate:{}", loop_task.id)
    }));

    // 9B. Exhaust -> resolve_workflow_gate("abort") cancels task & run cleanly
    let (run_abort, _) = save_and_compile_yaml(
        &db,
        &project_id,
        &session_id,
        &make_yaml("loop-gate-abort"),
        BTreeMap::new(),
    )
    .await;
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        run_abort.id.clone(),
        always_needs_fix.clone(),
    )
    .await;

    let snap_abort_paused = get_teamwork_run_snapshot(&db, run_abort.id.clone())
        .await
        .expect("abort paused snapshot");
    let abort_loop_task = snap_abort_paused
        .tasks
        .iter()
        .find(|t| t.task_key == "review_fix")
        .unwrap();
    assert_eq!(abort_loop_task.status, "awaiting_gate");

    let abort_res = resolve_workflow_gate(
        Some(sink_dyn),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run_abort.id.clone(),
            task_id: abort_loop_task.id.clone(),
            decision: "abort".to_string(),
            note: Some("Too risky to proceed".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("resolve_workflow_gate abort");
    assert!(!abort_res.already_resolved);
    assert_eq!(abort_res.decision, "abort");
    assert_eq!(abort_res.task_status, "cancelled");
    assert_eq!(abort_res.run_status, "cancelled");

    let inbox_final = get_inbox_summary(&db, &acp)
        .await
        .expect("get_inbox_summary after abort");
    assert!(!inbox_final.action_needed.iter().any(|i| {
        i.kind == ActionNeededKind::WorkflowApprovalGate
            && i.id == format!("workflow_gate:{}", abort_loop_task.id)
    }));
}

// ---------------------------------------------------------------------------
// 10. Loop `lastPostFixCheck` Output Parity (null when absent, object when run)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn loop_exhausted_max_iterations_one_without_postfix_check_emits_null_and_interpolates_after_approve()
{
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-max1-no-pfc");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "MaxOneNoPfc").await;

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-max1-no-pfc
name: Loop Max1 No PostFixCheck
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Single Iteration Review Loop
        maxIterations: 1
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
  - id: ship
    name: Ship
    steps:
      - id: downstream_check
        kind: check
        title: Downstream Check
        command: |
          {downstream_cmd}
        expect: exit_0
"#,
        downstream_cmd = cmd_echo_stdout(
            "PFC=[${{ steps.review_loop.outputs.lastPostFixCheck }}] PFC_PASSED=[${{ steps.review_loop.outputs.lastPostFixCheck.passed }}] VERDICT=${{ steps.review_loop.outputs.verdict }} PASSED=${{ steps.review_loop.outputs.passed }} EXHAUSTED=${{ steps.review_loop.outputs.exhausted }} MAX=${{ steps.review_loop.outputs.maxIterations }} DECISION=${{ steps.review_loop.outputs.decision }} APPROVED=${{ steps.review_loop.outputs.approvedByHuman }}"
        )
    );

    let validation = validate_workflow(&wf_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        validation.valid,
        "workflow must validate: {:?}",
        validation.diagnostics
    );
    assert!(
        !validation
            .diagnostics
            .iter()
            .any(|d| d.code == "UNKNOWN_OUTPUT_REFERENCE"),
        "lastPostFixCheck reference must be allowed: {:?}",
        validation.diagnostics
    );

    let (run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;

    let runner = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            "Still failing on sole iteration",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": ["remaining-finding"]
            })),
            LoopSubstepTelemetry::default(),
            10,
        )),
        LoopSubstepPhase::Optimizer => {
            panic!("optimizer must not run when maxIterations is 1 and the sole evaluation needs fix")
        }
    });

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let acp = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        run.id.clone(),
        runner.clone(),
    )
    .await;

    assert_eq!(runner.evaluator_calls().len(), 1);
    assert_eq!(runner.optimizer_calls().len(), 0);

    let snap_paused = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("paused snapshot");
    assert_eq!(snap_paused.run.status, "awaiting_gate");
    let loop_task = snap_paused
        .tasks
        .iter()
        .find(|t| t.task_key == "review_loop")
        .expect("loop task");
    assert_eq!(loop_task.status, "awaiting_gate");
    let loop_task_id = loop_task.id.clone();

    let outputs: Value =
        serde_json::from_str(loop_task.outputs_json.as_deref().expect("loop outputs_json"))
            .expect("parse loop outputs");
    for key in [
        "verdict",
        "passed",
        "exhausted",
        "findings",
        "iterations",
        "iterationsUsed",
        "iterations_used",
        "maxIterations",
        "history",
        "telemetry",
        "totalDurationMs",
    ] {
        assert!(
            outputs.get(key).is_some(),
            "loop outputs missing built-in key '{}': {}",
            key,
            outputs
        );
    }
    assert_eq!(
        outputs.get("lastPostFixCheck"),
        Some(&Value::Null),
        "lastPostFixCheck key must be present as null when no post-fix check ran: {}",
        outputs
    );

    let gate_payload: Value = serde_json::from_str(
        loop_task
            .gate_payload_json
            .as_deref()
            .expect("gate_payload_json"),
    )
    .expect("parse gate payload");
    assert_eq!(gate_payload.get("lastPostFixCheck"), Some(&Value::Null));
    assert_eq!(
        gate_payload["upstreamOutputs"].get("lastPostFixCheck"),
        Some(&Value::Null)
    );

    let approve_res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: loop_task_id,
            decision: "approve".to_string(),
            note: Some("Ship as-is".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("resolve_workflow_gate approve");
    assert!(!approve_res.already_resolved);
    assert_eq!(approve_res.decision, "approve");
    assert_eq!(approve_res.task_status, "completed");
    assert_eq!(approve_res.run_status, "running");

    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let cur = get_teamwork_run(&db, &run.id).await.unwrap();
        if cur.status == "completed" {
            break;
        }
        assert!(
            matches!(cur.status.as_str(), "running" | "synthesizing"),
            "approved run stopped before completing: status={} error={:?}",
            cur.status,
            cur.error
        );
        assert!(
            Instant::now() < deadline,
            "timed out waiting for approved loop run to complete (status={})",
            cur.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let snap_done = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("completed snapshot");
    assert_eq!(snap_done.run.status, "completed");
    let approved_loop_task = snap_done
        .tasks
        .iter()
        .find(|t| t.task_key == "review_loop")
        .expect("approved loop task");
    let approved_outputs: Value =
        serde_json::from_str(approved_loop_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(approved_outputs.get("lastPostFixCheck"), Some(&Value::Null));
    assert_eq!(approved_outputs["decision"], "approve");
    assert_eq!(approved_outputs["approvedByHuman"], true);

    let downstream = snap_done
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream task");
    assert_eq!(downstream.status, "completed");
    let downstream_out: Value =
        serde_json::from_str(downstream.outputs_json.as_deref().unwrap()).unwrap();
    let stdout = downstream_out["stdout_tail"].as_str().unwrap_or_default();
    assert!(
        stdout.contains("PFC=[]")
            && stdout.contains("PFC_PASSED=[]")
            && stdout.contains("VERDICT=NEEDS_FIX")
            && stdout.contains("PASSED=false")
            && stdout.contains("EXHAUSTED=true")
            && stdout.contains("MAX=1")
            && stdout.contains("DECISION=approve")
            && stdout.contains("APPROVED=true"),
        "downstream check must interpolate null lastPostFixCheck cleanly, got stdout: {} (error: {:?})",
        stdout,
        downstream_out["error"]
    );
    assert!(
        !stdout.contains("Unresolved template reference") && !stdout.contains("${{"),
        "downstream output must not contain unresolved template errors: {}",
        stdout
    );
}

#[tokio::test]
async fn loop_configured_postfix_check_never_run_still_emits_null_key() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-max1-pfc-never-run");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "MaxOnePfcNeverRun").await;

    let wf_yaml = r#"apiVersion: helix.workflow/v1
id: loop-max1-pfc-never-run
name: Loop Max1 Configured PostFixCheck Never Run
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Single Iteration Review Loop With PostFixCheck
        maxIterations: 1
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{ loop.iteration }}/${{ loop.maxIterations }}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{ loop.previousFindings }}"
        postFixCheck:
          title: Never Run Post Fix Check
          command: "echo SHOULD_NEVER_RUN"
          expect: exit_0
          timeoutSeconds: 30
"#;

    let validation = validate_workflow(wf_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        validation.valid,
        "workflow must validate: {:?}",
        validation.diagnostics
    );

    let (run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, wf_yaml, BTreeMap::new()).await;

    let runner = ScriptedLoopRunner::new(|req| match req.phase {
        LoopSubstepPhase::Evaluator => Ok(ok_substep_result(
            "Still failing on sole iteration",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": ["remaining-finding"]
            })),
            LoopSubstepTelemetry::default(),
            10,
        )),
        LoopSubstepPhase::Optimizer => {
            panic!("optimizer and its postFixCheck must not run when maxIterations is 1")
        }
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        run.id.clone(),
        runner.clone(),
    )
    .await;

    assert_eq!(runner.evaluator_calls().len(), 1);
    assert_eq!(runner.optimizer_calls().len(), 0);

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("paused snapshot");
    assert_eq!(snap.run.status, "awaiting_gate");
    let loop_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "review_loop")
        .expect("loop task");
    assert_eq!(loop_task.status, "awaiting_gate");

    let outputs: Value =
        serde_json::from_str(loop_task.outputs_json.as_deref().expect("loop outputs_json"))
            .expect("parse loop outputs");
    assert_eq!(
        outputs.get("lastPostFixCheck"),
        Some(&Value::Null),
        "configured-but-never-run postFixCheck must still expose lastPostFixCheck as null: {}",
        outputs
    );
    let history = outputs["history"].as_array().expect("history array");
    assert_eq!(history.len(), 1);
    assert!(
        history[0].get("postFixCheck").map(Value::is_null).unwrap_or(true),
        "sole iteration must not record a postFixCheck: {}",
        history[0]
    );
}

#[tokio::test]
async fn loop_with_actual_postfix_check_preserves_object_and_interpolates_downstream() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-real-pfc");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "RealPfc").await;

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-real-postfix-object
name: Loop Real PostFixCheck Object
version: 1
mode: strict
stages:
  - id: quality
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Two Iteration Review Loop With PostFixCheck
        maxIterations: 2
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Review iter ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
        postFixCheck:
          title: Real Post Fix Check
          command: "echo PFC_REAL_OK"
          expect: exit_0
          timeoutSeconds: 30
  - id: ship
    name: Ship
    steps:
      - id: downstream_check
        kind: check
        title: Downstream Check
        command: |
          {downstream_cmd}
        expect: exit_0
"#,
        downstream_cmd = cmd_echo_stdout(
            "PFC_PASSED=${{ steps.review_loop.outputs.lastPostFixCheck.passed }} PFC_EXIT=${{ steps.review_loop.outputs.lastPostFixCheck.exitCode }} PFC_CMD=${{ steps.review_loop.outputs.lastPostFixCheck.command }}"
        )
    );

    let validation = validate_workflow(&wf_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        validation.valid,
        "workflow must validate: {:?}",
        validation.diagnostics
    );

    let (run, _) =
        save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;

    let runner = ScriptedLoopRunner::new(|req| match (req.phase.clone(), req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "Needs a fix",
            Some(json!({
                "verdict": "NEEDS_FIX",
                "findings": ["fix-me"]
            })),
            LoopSubstepTelemetry::default(),
            10,
        )),
        (LoopSubstepPhase::Optimizer, 1) => Ok(ok_substep_result(
            "Applied fix",
            None,
            LoopSubstepTelemetry::default(),
            10,
        )),
        (LoopSubstepPhase::Evaluator, 2) => Ok(ok_substep_result(
            "Looks good now",
            Some(json!({
                "verdict": "APPROVE",
                "findings": []
            })),
            LoopSubstepTelemetry::default(),
            10,
        )),
        other => panic!("unexpected substep call: {:?}", other),
    });

    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        new_ephemeral_acp_manager(),
        run.id.clone(),
        runner.clone(),
    )
    .await;

    assert_eq!(runner.evaluator_calls().len(), 2);
    assert_eq!(runner.optimizer_calls().len(), 1);

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("completed snapshot");
    assert_eq!(snap.run.status, "completed");
    let loop_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "review_loop")
        .expect("loop task");
    assert_eq!(loop_task.status, "completed");
    let outputs: Value =
        serde_json::from_str(loop_task.outputs_json.as_deref().expect("loop outputs_json"))
            .expect("parse loop outputs");
    let pfc = &outputs["lastPostFixCheck"];
    assert!(
        pfc.is_object(),
        "real post-fix record must remain an object, got: {}",
        pfc
    );
    assert_eq!(pfc["command"], "echo PFC_REAL_OK");
    assert_eq!(pfc["passed"], true);
    assert_eq!(pfc["exitCode"], 0);
    assert!(pfc["stdoutTail"]
        .as_str()
        .unwrap_or("")
        .contains("PFC_REAL_OK"));

    let downstream = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream task");
    assert_eq!(downstream.status, "completed");
    let downstream_out: Value =
        serde_json::from_str(downstream.outputs_json.as_deref().unwrap()).unwrap();
    let stdout = downstream_out["stdout_tail"].as_str().unwrap_or_default();
    assert!(
        stdout.contains("PFC_PASSED=true")
            && stdout.contains("PFC_EXIT=0")
            && stdout.contains("PFC_CMD=echo PFC_REAL_OK"),
        "downstream check must interpolate real lastPostFixCheck object fields, got: {}",
        stdout
    );
}

// ---------------------------------------------------------------------------
// 14. Live Loop Phase Events & Transient Status (#462)
// ---------------------------------------------------------------------------

fn loop_task_updated_events(sink: &RecordingSink, loop_task_id: &str) -> Vec<Value> {
    sink.events()
        .into_iter()
        .filter(|(name, payload)| {
            name == "teamwork:task_updated"
                && payload.get("id").and_then(Value::as_str) == Some(loop_task_id)
        })
        .map(|(_, payload)| payload)
        .collect()
}

fn loop_phase_of(task_event: &Value) -> Option<String> {
    task_event
        .get("outputs_json")
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|out| {
            out.get("currentPhase")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
}

#[tokio::test]
async fn loop_task_updated_events_never_complete_between_passes_and_track_live_phase() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-live-phase");
    let (project_id, session_id, agent_id) =
        setup_project_and_session(&db, &temp_dir.path, "Live Phase").await;
    let postfix_cmd = cmd_echo_stdout("POSTFIX_OK");
    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-live-phase-events
name: Loop Live Phase Events
version: 1
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          role: reviewer
          agentConnectionId: {agent_id}
          useWorktree: false
          prompt: "Eval iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{{{ loop.previousFindings }}}}"
        postFixCheck:
          command: |
            {postfix_cmd}
          expect: exit_0
          timeoutSeconds: 30
"#
    );
    let (run, tasks) =
        save_and_compile_yaml(&db, &project_id, &session_id, &wf_yaml, BTreeMap::new()).await;
    let loop_task_id = tasks[0].id.clone();

    let runner = ScriptedLoopRunner::new(|req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "Found one issue",
            Some(json!({"verdict": "NEEDS_FIX", "findings": ["iter1 issue"]})),
            LoopSubstepTelemetry::default(),
            10,
        )),
        (LoopSubstepPhase::Optimizer, 1) => Ok(ok_substep_result(
            "Applied fix",
            None,
            LoopSubstepTelemetry::default(),
            10,
        )),
        (LoopSubstepPhase::Evaluator, 2) => Ok(ok_substep_result(
            "Looks good now",
            Some(json!({"verdict": "APPROVE", "findings": []})),
            LoopSubstepTelemetry::default(),
            10,
        )),
        (phase, iter) => panic!("unexpected substep {:?} on iteration {}", phase, iter),
    });

    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let acp = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(
        Some(sink_dyn),
        db.clone(),
        acp,
        run.id.clone(),
        runner.clone(),
    )
    .await;

    let task_events = loop_task_updated_events(&sink, &loop_task_id);
    assert!(!task_events.is_empty(), "loop task must emit task updates");

    // No transient COMPLETED between iterations: exactly one completed event, last.
    let completed_positions: Vec<usize> = task_events
        .iter()
        .enumerate()
        .filter(|(_, ev)| ev.get("status").and_then(Value::as_str) == Some("completed"))
        .map(|(idx, _)| idx)
        .collect();
    assert_eq!(
        completed_positions,
        vec![task_events.len() - 1],
        "only the final loop exit may emit completed; got events: {:?}",
        task_events
            .iter()
            .map(|ev| (ev.get("status").cloned(), ev.get("loop_iteration").cloned()))
            .collect::<Vec<_>>()
    );
    for (idx, ev) in task_events.iter().enumerate() {
        if idx + 1 == task_events.len() {
            continue;
        }
        assert_ne!(
            ev.get("status").and_then(Value::as_str),
            Some("completed"),
            "unexpected completed event at index {}: {}",
            idx,
            ev
        );
        assert_eq!(
            ev.get("status").and_then(Value::as_str),
            Some("in_progress"),
            "loop task must stay in_progress between substeps at index {}: {}",
            idx,
            ev
        );
    }

    let phases: Vec<String> = task_events.iter().filter_map(loop_phase_of).collect();
    assert!(
        phases.iter().any(|p| p == "evaluator"),
        "missing evaluator live phase: {:?}",
        phases
    );
    assert!(
        phases.iter().any(|p| p == "optimizer"),
        "missing optimizer live phase: {:?}",
        phases
    );
    assert!(
        phases.iter().any(|p| p == "post_fix_check"),
        "missing post_fix_check live phase: {:?}",
        phases
    );

    // Pass 2's evaluator start must advance iterationsUsed + loop_iteration and clear stale verdict.
    let pass2_eval = task_events
        .iter()
        .find(|ev| {
            ev.get("loop_iteration").and_then(Value::as_i64) == Some(2)
                && loop_phase_of(ev).as_deref() == Some("evaluator")
        })
        .expect("pass 2 evaluator live-phase event");
    let pass2_out: Value =
        serde_json::from_str(pass2_eval["outputs_json"].as_str().unwrap()).unwrap();
    assert_eq!(pass2_out["iterationsUsed"], 2);
    assert_eq!(pass2_out["verdict"], Value::Null);
    assert_eq!(pass2_out["passed"], Value::Null);
    assert_eq!(pass2_out["findings"], json!([]));
    assert_eq!(pass2_out["currentPhase"], "evaluator");
    assert_eq!(pass2_out["history"].as_array().unwrap().len(), 1);

    let final_task = get_teamwork_task(&db, &loop_task_id).await.unwrap();
    assert_eq!(final_task.status, "completed");
    let final_outputs: Value =
        serde_json::from_str(final_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(final_outputs["verdict"], "APPROVE");
    assert_eq!(final_outputs["iterationsUsed"], 2);
    assert!(final_outputs.get("currentPhase").is_none());
    let history = final_outputs["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["verdict"], "NEEDS_FIX");
    assert_eq!(history[0]["evaluatorAgentConnectionId"], agent_id);
    assert_eq!(history[1]["verdict"], "APPROVE");
}

// ---------------------------------------------------------------------------
// 15. Role-Scoped Overrides & Mid-Loop Config Pickup (#457)
// ---------------------------------------------------------------------------

struct MidLoopSwitchRunner {
    db: Db,
    task_id: String,
    seen_evaluator_models: Mutex<Vec<Option<String>>>,
    seen_optimizer_models: Mutex<Vec<Option<String>>>,
}

#[async_trait]
impl LoopSubstepRunner for MidLoopSwitchRunner {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String> {
        match req.phase {
            LoopSubstepPhase::Evaluator => {
                let call_index = {
                    self.seen_evaluator_models
                        .lock()
                        .unwrap()
                        .push(req.spec.model.clone());
                    self.seen_evaluator_models.lock().unwrap().len()
                };
                if call_index == 1 {
                    // Switch both roles while the evaluator substep is in flight.
                    update_teamwork_task(
                        &self.db,
                        None,
                        self.task_id.clone(),
                        UpdateTeamworkTaskPatch {
                            role_overrides: Some(UpdateTeamworkRoleOverrides {
                                evaluator: Some(LoopRoleOverridePatch {
                                    model: Some(Some("pass2-model".to_string())),
                                    ..Default::default()
                                }),
                                optimizer: Some(LoopRoleOverridePatch {
                                    model: Some(Some("fix-model-2".to_string())),
                                    ..Default::default()
                                }),
                            }),
                            ..Default::default()
                        },
                    )
                    .await?;
                    Ok(ok_substep_result(
                        "Needs another pass",
                        Some(json!({"verdict": "NEEDS_FIX", "findings": ["x"]})),
                        LoopSubstepTelemetry::default(),
                        5,
                    ))
                } else {
                    Ok(ok_substep_result(
                        "Pass on iteration 2",
                        Some(json!({"verdict": "APPROVE", "findings": []})),
                        LoopSubstepTelemetry::default(),
                        5,
                    ))
                }
            }
            LoopSubstepPhase::Optimizer => {
                self.seen_optimizer_models
                    .lock()
                    .unwrap()
                    .push(req.spec.model.clone());
                Ok(ok_substep_result(
                    "Applied fix",
                    None,
                    LoopSubstepTelemetry::default(),
                    5,
                ))
            }
        }
    }
}

#[tokio::test]
async fn loop_role_overrides_persist_per_role_and_apply_without_restart() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-role-switch");
    let (project_id, session_id, _agent_id) =
        setup_project_and_session(&db, &temp_dir.path, "Role Switch").await;
    let reviewer_b = service::create_agent_connection(
        &db,
        "Reviewer Agent B".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create second agent");

    let wf_yaml = r#"apiVersion: helix.workflow/v1
id: loop-role-override
name: Loop Role Override
version: 1
mode: strict
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_loop
        kind: loop
        title: Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: "Eval iter=${{ loop.iteration }}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          role: implementer
          useWorktree: false
          prompt: "Fix ${{ loop.previousFindings }}"
"#;
    let (run, tasks) =
        save_and_compile_yaml(&db, &project_id, &session_id, wf_yaml, BTreeMap::new()).await;
    let loop_task_id = tasks[0].id.clone();

    let before = get_teamwork_task(&db, &loop_task_id).await.unwrap();
    let before_cfg: Value =
        serde_json::from_str(before.node_config_json.as_deref().unwrap()).unwrap();
    let original_optimizer = before_cfg["optimizer"].clone();

    // Evaluator-only patch must not touch the optimizer spec.
    let patched = update_teamwork_task(
        &db,
        None,
        loop_task_id.clone(),
        UpdateTeamworkTaskPatch {
            role_overrides: Some(UpdateTeamworkRoleOverrides {
                evaluator: Some(LoopRoleOverridePatch {
                    agent_connection_id: Some(Some(reviewer_b.id.clone())),
                    model: Some(Some("review-model".to_string())),
                    config_options: Some(HashMap::from([
                        ("model".to_string(), "review-model".to_string()),
                        ("effort".to_string(), "high".to_string()),
                    ])),
                    target_node_id: None,
                }),
                optimizer: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let patched_cfg: Value =
        serde_json::from_str(patched.node_config_json.as_deref().unwrap()).unwrap();
    assert_eq!(patched_cfg["evaluator"]["agentConnectionId"], reviewer_b.id);
    assert_eq!(patched_cfg["evaluator"]["agentName"], "Reviewer Agent B");
    assert_eq!(patched_cfg["evaluator"]["model"], "review-model");
    assert_eq!(
        patched_cfg["evaluator"]["configOptions"]["model"], "review-model"
    );
    assert_eq!(patched_cfg["evaluator"]["configOptions"]["effort"], "high");
    assert_eq!(
        patched_cfg["optimizer"], original_optimizer,
        "switching the evaluator must leave the optimizer config untouched"
    );

    let acp = new_ephemeral_acp_manager();
    let runner = Arc::new(MidLoopSwitchRunner {
        db: db.clone(),
        task_id: loop_task_id.clone(),
        seen_evaluator_models: Mutex::new(Vec::new()),
        seen_optimizer_models: Mutex::new(Vec::new()),
    });
    execute_teamwork_dag_with_loop_runner(
        None,
        db.clone(),
        acp.clone(),
        run.id.clone(),
        runner.clone(),
    )
    .await;

    // Pass 1 used the patched evaluator model; the mid-pass switch applied to
    // pass 2's evaluator AND to pass 1's optimizer without restarting the loop.
    assert_eq!(
        *runner.seen_evaluator_models.lock().unwrap(),
        vec![
            Some("review-model".to_string()),
            Some("pass2-model".to_string())
        ]
    );
    assert_eq!(
        *runner.seen_optimizer_models.lock().unwrap(),
        vec![Some("fix-model-2".to_string())]
    );

    let final_task = get_teamwork_task(&db, &loop_task_id).await.unwrap();
    assert_eq!(final_task.status, "completed");
    let final_outputs: Value =
        serde_json::from_str(final_task.outputs_json.as_deref().unwrap()).unwrap();
    let history = final_outputs["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["evaluatorAgentConnectionId"], reviewer_b.id);
    assert_eq!(history[0]["evaluatorModel"], "review-model");
    assert_eq!(history[0]["optimizerModel"], "fix-model-2");
    assert_eq!(history[1]["evaluatorModel"], "pass2-model");

    // Retry contract also accepts role-scoped overrides and persists them.
    let retried = retry_teamwork_task(
        None,
        db.clone(),
        acp,
        loop_task_id.clone(),
        None,
        None,
        None,
        Some(UpdateTeamworkRoleOverrides {
            evaluator: None,
            optimizer: Some(LoopRoleOverridePatch {
                model: Some(Some("retry-opt-model".to_string())),
                ..Default::default()
            }),
        }),
    )
    .await
    .unwrap();
    assert_eq!(retried.status, "pending");
    assert_eq!(retried.loop_iteration, 0);
    let retried_cfg: Value =
        serde_json::from_str(retried.node_config_json.as_deref().unwrap()).unwrap();
    assert_eq!(retried_cfg["optimizer"]["model"], "retry-opt-model");
    assert_eq!(
        retried_cfg["evaluator"]["model"], "pass2-model",
        "retrying with an optimizer override must keep the evaluator config"
    );
}

// ---------------------------------------------------------------------------
// Loop hardening: optimizer prompt postFixCheck ownership guidance, child
// wakeup cleanup on loop termination, and postFixCheck lease serialization.
// ---------------------------------------------------------------------------

/// Minimal loop workflow: evaluator needs rework on iteration 1, optimizer runs
/// once, evaluator approves on iteration 2. `with_postfix` toggles the
/// `postFixCheck` block so guidance-injection behavior can be compared.
fn loop_hardening_yaml(id: &str, with_postfix: bool) -> String {
    let postfix = if with_postfix {
        format!(
            "        postFixCheck:\n          title: Verify Fix\n          command: |\n            {}\n          expect: exit_0\n          timeoutSeconds: 60\n",
            cmd_echo_stdout("POSTFIX_OK")
        )
    } else {
        String::new()
    };
    format!(
        r#"apiVersion: helix.workflow/v1
id: {id}
name: Loop Hardening
version: 1
mode: strict
stages:
  - id: quality_loop
    name: Review-Fix Loop
    steps:
      - id: review_fix
        kind: loop
        title: Code Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          role: reviewer
          useWorktree: false
          prompt: |
            Review iteration ${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
        optimizer:
          role: implementer
          useWorktree: false
          prompt: |
            Fix iter=${{{{ loop.iteration }}}}/${{{{ loop.maxIterations }}}}
{postfix}"#
    )
}

fn hardening_telemetry() -> LoopSubstepTelemetry {
    LoopSubstepTelemetry {
        turns: 1,
        steps: 2,
        input_tokens: 100,
        output_tokens: 50,
        cached_read_tokens: 0,
        total_tokens: 150,
        llm_ms: 20,
        tool_ms: 5,
    }
}

/// Evaluator needs rework on iter 1, optimizer completes (optionally claiming a
/// child session id for wakeup-cleanup assertions), evaluator approves on iter 2.
fn hardening_pass_runner(child_session: Option<String>) -> Arc<ScriptedLoopRunner> {
    ScriptedLoopRunner::new(move |req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "needs work",
            Some(json!({ "verdict": "NEEDS_FIX", "findings": ["fix it"] })),
            hardening_telemetry(),
            10,
        )),
        (LoopSubstepPhase::Optimizer, 1) => {
            let mut res =
                ok_substep_result("fixed", None, hardening_telemetry(), 10);
            res.worker_session_id = child_session.clone();
            Ok(res)
        }
        (LoopSubstepPhase::Evaluator, 2) => Ok(ok_substep_result(
            "approved",
            Some(json!({ "verdict": "APPROVE", "findings": [] })),
            hardening_telemetry(),
            10,
        )),
        other => panic!("unexpected substep invocation: {:?}", other),
    })
}

/// Same shape, but the iteration 2 evaluator fails so the loop task ends `failed`.
fn hardening_fail_runner(child_session: String) -> Arc<ScriptedLoopRunner> {
    ScriptedLoopRunner::new(move |req| match (req.phase, req.iteration) {
        (LoopSubstepPhase::Evaluator, 1) => Ok(ok_substep_result(
            "needs work",
            Some(json!({ "verdict": "NEEDS_FIX", "findings": ["fix it"] })),
            hardening_telemetry(),
            10,
        )),
        (LoopSubstepPhase::Optimizer, 1) => {
            let mut res = ok_substep_result("fixed", None, hardening_telemetry(), 10);
            res.worker_session_id = Some(child_session.clone());
            Ok(res)
        }
        (LoopSubstepPhase::Evaluator, 2) => Ok(LoopSubstepResult {
            status: "failed".to_string(),
            summary: "evaluator blew up".to_string(),
            outputs: None,
            error: Some("synthetic evaluator failure".to_string()),
            worker_session_id: None,
            worktree_branch: None,
            worktree_path: None,
            duration_ms: 10,
            telemetry: hardening_telemetry(),
        }),
        other => panic!("unexpected substep invocation: {:?}", other),
    })
}

/// Inserts a far-future `pending` wakeup row for `session_id` (FK requires a real session).
async fn seed_pending_wakeup(db: &Db, session_id: &str) {
    sqlx::query(
        "INSERT INTO captain_wakeups (id, session_id, reason, fire_at, status) VALUES (?, ?, 'loop child wakeup', ?, 'pending')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(session_id)
    .bind(Utc::now() + ChronoDuration::seconds(3600))
    .execute(db)
    .await
    .expect("seed pending wakeup");
}

#[tokio::test]
async fn loop_optimizer_prompt_carries_postfix_check_ownership_guidance() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-loop-guidance");
    let (project_id, session_id, _) =
        setup_project_and_session(&db, &temp_dir.path, "Guidance").await;

    // With postFixCheck: the engine appends the ownership guidance to the optimizer prompt.
    let with_check = loop_hardening_yaml("loop-guidance-check", true);
    let (run, _tasks) =
        save_and_compile_yaml(&db, &project_id, &session_id, &with_check, BTreeMap::new()).await;
    let runner = hardening_pass_runner(None);
    let acp = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(None, db.clone(), acp, run.id.clone(), runner.clone())
        .await;
    let opt = runner.optimizer_calls();
    assert_eq!(opt.len(), 1, "optimizer should run exactly once");
    assert!(
        opt[0]
            .interpolated_prompt
            .contains(LOOP_OPTIMIZER_POST_FIX_CHECK_GUIDANCE),
        "optimizer prompt must carry the engine postFixCheck ownership guidance"
    );
    assert!(
        opt[0].interpolated_prompt.contains("Fix iter=1/3"),
        "authored optimizer prompt must still be present (guidance is additive)"
    );
    assert!(
        !post_fix_check_lease_path(&run.id, "review_fix").exists(),
        "postFixCheck lease must be released after the loop run"
    );

    // Without postFixCheck: no guidance is injected.
    let without_check = loop_hardening_yaml("loop-guidance-none", false);
    let (run2, _tasks2) =
        save_and_compile_yaml(&db, &project_id, &session_id, &without_check, BTreeMap::new()).await;
    let runner2 = hardening_pass_runner(None);
    let acp2 = new_ephemeral_acp_manager();
    execute_teamwork_dag_with_loop_runner(None, db.clone(), acp2, run2.id.clone(), runner2.clone())
        .await;
    let opt2 = runner2.optimizer_calls();
    assert_eq!(opt2.len(), 1);
    assert!(
        !opt2[0].interpolated_prompt.contains("postFixCheck"),
        "optimizer prompt must not carry postFixCheck guidance when the loop has none"
    );
}

#[tokio::test]
async fn loop_terminal_state_cancels_pending_child_wakeups() {
    // Subcase A: loop completes -> pending wakeups on its child sessions are cancelled.
    {
        let db = init_memory_db().await.expect("init db");
        let temp_dir = TempDir::new("helix-loop-wakeup-cancel");
        let (project_id, session_id, _) =
            setup_project_and_session(&db, &temp_dir.path, "Wakeup Cancel").await;
        seed_pending_wakeup(&db, &session_id).await;
        assert!(has_pending_wakeup(&db, &session_id).await.unwrap());

        let wf = loop_hardening_yaml("loop-wakeup-cancel", false);
        let (run, _tasks) =
            save_and_compile_yaml(&db, &project_id, &session_id, &wf, BTreeMap::new()).await;
        let runner = hardening_pass_runner(Some(session_id.clone()));
        let acp = new_ephemeral_acp_manager();
        execute_teamwork_dag_with_loop_runner(None, db.clone(), acp, run.id.clone(), runner).await;

        let snap = get_teamwork_run_snapshot(&db, run.id.clone())
            .await
            .expect("snapshot");
        let loop_task = snap
            .tasks
            .iter()
            .find(|t| t.task_key == "review_fix")
            .expect("loop task");
        assert_eq!(loop_task.status, "completed");
        assert!(
            !has_pending_wakeup(&db, &session_id).await.unwrap(),
            "loop completion must cancel pending wakeups on its child sessions"
        );
    }

    // Subcase B: loop fails on iteration 2 -> pending wakeups are still cancelled.
    {
        let db = init_memory_db().await.expect("init db");
        let temp_dir = TempDir::new("helix-loop-wakeup-fail");
        let (project_id, session_id, _) =
            setup_project_and_session(&db, &temp_dir.path, "Wakeup Fail").await;
        seed_pending_wakeup(&db, &session_id).await;

        let wf = loop_hardening_yaml("loop-wakeup-fail", false);
        let (run, _tasks) =
            save_and_compile_yaml(&db, &project_id, &session_id, &wf, BTreeMap::new()).await;
        let runner = hardening_fail_runner(session_id.clone());
        let acp = new_ephemeral_acp_manager();
        execute_teamwork_dag_with_loop_runner(None, db.clone(), acp, run.id.clone(), runner).await;

        let snap = get_teamwork_run_snapshot(&db, run.id.clone())
            .await
            .expect("snapshot");
        let loop_task = snap
            .tasks
            .iter()
            .find(|t| t.task_key == "review_fix")
            .expect("loop task");
        assert_eq!(loop_task.status, "failed");
        assert!(
            !has_pending_wakeup(&db, &session_id).await.unwrap(),
            "loop failure must cancel pending wakeups on its child sessions"
        );
    }
}

#[test]
fn post_fix_check_lease_serializes_concurrent_runs_and_releases() {
    let run_id = format!("lease-run-{}", Uuid::new_v4().simple());
    let task_key = "Video Review Loop";
    let path = post_fix_check_lease_path(&run_id, task_key);

    // First acquire wins; a second live acquire is rejected with a clear message.
    let lease = PostFixCheckLease::acquire(&run_id, task_key, 30).expect("first acquire must win");
    assert!(path.exists(), "lease file must exist while held");
    let err = PostFixCheckLease::acquire(&run_id, task_key, 30)
        .expect_err("a second live acquire must be rejected");
    assert!(
        err.contains("held by another live run"),
        "unexpected contention error: {err}"
    );
    assert!(err.contains(task_key), "contention error must name the loop task: {err}");

    // Dropping the lease releases it; a subsequent acquire succeeds.
    drop(lease);
    assert!(
        !path.exists(),
        "dropping the lease must remove the lock file"
    );
    assert!(
        PostFixCheckLease::acquire(&run_id, task_key, 30).is_ok(),
        "re-acquire after release must succeed"
    );

    // A stale lock from a crashed holder (older than timeout + grace) is stolen.
    {
        use std::io::Write;
        let mut stale = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .expect("recreate stale lock");
        stale
            .write_all(b"{\"pid\":999999,\"runId\":\"dead\"}")
            .expect("write stale lock");
        stale
            .set_modified(SystemTime::now() - Duration::from_secs(3600))
            .expect("age the stale lock");
    }
    let stolen =
        PostFixCheckLease::acquire(&run_id, task_key, 30).expect("stale lease must be stolen");
    assert!(path.exists());
    drop(stolen);

    let _ = std::fs::remove_dir_all(teamwork_run_artifacts_dir(&run_id));
}
