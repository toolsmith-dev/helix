use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};

use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::execute_teamwork_dag;
use helix_core::teamwork::{upsert_teamwork_tasks, TeamworkRunConfig, UpsertTeamworkTaskInput};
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
            Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &PathBuf {
        &self.path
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

fn new_test_acp_manager() -> Arc<AcpSessionManager> {
    let store = Arc::new(SecretStore::with_master_key(
        [0x42; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

fn build_paused_gate_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Workflow Status Inspection Pipeline
description: Verify check outputs and human gate payload via app_get_teamwork_status
version: 1
category: shipping
mode: strict
inputs:
  release_tag:
    type: string
    label: Release Tag
    required: true
  dry_run:
    type: boolean
    label: Dry Run
    default: false
stages:
  - id: verify
    name: Automated Checks
    steps:
      - id: run_tests
        kind: check
        title: Unit Test Suite
        command: "{cmd_tests}"
        expect: exit_0
        timeoutSeconds: 20
  - id: approval
    name: Release Sign-Off
    steps:
      - id: approve_release
        kind: human_gate
        title: "Approve Release ${{{{ inputs.release_tag }}}}"
        prompt: "Review test output `${{{{ steps.run_tests.outputs.stdout_tail }}}}` before shipping ${{{{ inputs.release_tag }}}}."
        actions:
          approve:
            label: Approve & Ship
            next: continue
          rework:
            label: Request Changes
            routeTo: run_tests
          reject:
            label: Abort Release
            next: cancel
  - id: ship
    name: Post-Approval Step
    steps:
      - id: finalize_ship
        kind: check
        title: Finalize Ship
        command: "{cmd_ship}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        slug = slug,
        cmd_tests = cmd_echo_stdout("TESTS_OK_${{ inputs.release_tag }}").replace('"', "\\\""),
        cmd_ship = cmd_echo_stdout("SHIPPED_${{ inputs.release_tag }}").replace('"', "\\\""),
    )
}

#[tokio::test]
async fn app_get_teamwork_status_exposes_workflow_metadata_gate_payload_and_outputs_on_paused_run()
{
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let app_control = Arc::new(AppControlManager::default());
    let workspace = TempDir::new("helix-tw-wf-status");

    let proj = service::create_project(
        &db,
        "Workflow Status Project".to_string(),
        String::new(),
        String::new(),
        workspace.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Workflow Run Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("status-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_paused_gate_workflow_yaml("status-gate-flow"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v2.4.0"));
    inputs.insert("dry_run".to_string(), json!(true));

    let (run, _tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs,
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
    .expect("compile workflow run");

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(sess.id.as_str()),
    };

    let args = json!({ "runId": run.id });
    let status = call_workspace_tool(&ctx, "app_get_teamwork_status", args.as_object().unwrap())
        .await
        .expect("app_get_teamwork_status");

    // 1. Run-level workflow metadata
    assert_eq!(status["run"]["id"], run.id);
    assert_eq!(status["run"]["status"], "awaiting_gate");
    assert_eq!(status["run"]["executionMode"], "strict_workflow");
    assert_eq!(status["run"]["workflowId"], saved.summary.workflow_id);
    assert_eq!(status["run"]["workflowSlug"], "status-gate-flow");
    assert_eq!(status["run"]["workflowVersion"], 1);
    assert_eq!(
        status["run"]["workflowInputs"],
        json!({
            "release_tag": "v2.4.0",
            "dry_run": true
        })
    );

    // 2. Summary counts + awaitingGate + activeStage pointing to the gate stage
    assert_eq!(status["summary"]["totalTasks"], 3);
    assert_eq!(status["summary"]["completed"], 1);
    assert_eq!(status["summary"]["inProgress"], 0);
    assert_eq!(status["summary"]["awaitingGate"], 1);
    assert_eq!(status["summary"]["pending"], 1);
    assert_eq!(status["summary"]["failed"], 0);
    assert_eq!(status["summary"]["blocked"], 0);
    assert_eq!(status["summary"]["skipped"], 0);
    assert_eq!(status["summary"]["activeStage"], 2);

    // 3. Per-task workflow fields across all 3 stages
    let stages = status["stages"].as_array().expect("stages array");
    assert_eq!(stages.len(), 3);

    // Stage 1: completed check task with parsed outputs
    let stage1_task = &stages[0]["tasks"][0];
    assert_eq!(stages[0]["stage"], 1);
    assert_eq!(stage1_task["taskKey"], "run_tests");
    assert_eq!(stage1_task["status"], "completed");
    assert_eq!(stage1_task["nodeKind"], "check");
    assert_eq!(stage1_task["loopIteration"], 0);
    assert!(stage1_task["loopMaxIterations"].is_null());
    assert!(stage1_task["gatePayload"].is_null());
    let outputs = stage1_task["outputs"]
        .as_object()
        .expect("parsed outputs object for completed check step");
    assert_eq!(outputs.get("exit_code"), Some(&json!(0)));
    assert!(
        outputs
            .get("stdout_tail")
            .and_then(Value::as_str)
            .unwrap_or("")
            .contains("TESTS_OK_v2.4.0"),
        "expected stdout_tail to include interpolated release tag, got {:?}",
        outputs
    );

    // Stage 2: paused human_gate task with parsed gatePayload
    let stage2_task = &stages[1]["tasks"][0];
    assert_eq!(stages[1]["stage"], 2);
    assert_eq!(stage2_task["taskKey"], "approve_release");
    assert_eq!(stage2_task["status"], "awaiting_gate");
    assert_eq!(stage2_task["nodeKind"], "human_gate");
    assert_eq!(stage2_task["loopIteration"], 0);
    assert!(stage2_task["loopMaxIterations"].is_null());
    assert!(stage2_task["outputs"].is_null());
    let gate_payload = stage2_task["gatePayload"]
        .as_object()
        .expect("parsed gatePayload object for awaiting_gate task");
    assert!(
        gate_payload
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .contains("v2.4.0"),
        "expected interpolated gate prompt, got {:?}",
        gate_payload
    );
    assert_eq!(
        gate_payload.get("title").and_then(Value::as_str),
        Some("Approve Release v2.4.0")
    );
    assert_eq!(
        gate_payload
            .get("availableActions")
            .and_then(|a| a.get("approve"))
            .and_then(|a| a.get("label"))
            .and_then(Value::as_str),
        Some("Approve & Ship")
    );
    assert_eq!(
        gate_payload
            .get("availableActions")
            .and_then(|a| a.get("requestChanges"))
            .and_then(|a| a.get("routeTo"))
            .and_then(Value::as_str),
        Some("run_tests")
    );
    assert!(
        gate_payload
            .get("summaryPills")
            .and_then(Value::as_array)
            .map(|pills| !pills.is_empty())
            .unwrap_or(false),
        "expected non-empty summaryPills in gatePayload, got {:?}",
        gate_payload
    );

    // Stage 3: downstream pending check task
    let stage3_task = &stages[2]["tasks"][0];
    assert_eq!(stages[2]["stage"], 3);
    assert_eq!(stage3_task["taskKey"], "finalize_ship");
    assert_eq!(stage3_task["status"], "pending");
    assert_eq!(stage3_task["nodeKind"], "check");
    assert!(stage3_task["outputs"].is_null());
    assert!(stage3_task["gatePayload"].is_null());
}

#[tokio::test]
async fn app_get_teamwork_status_prioritizes_awaiting_gate_stage_before_pending_and_exposes_loop_fields(
) {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let app_control = Arc::new(AppControlManager::default());

    let sess = service::create_session(&db, None, "Gate Priority Session".to_string(), None)
        .await
        .expect("create session");

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg_json = serde_json::to_string(&TeamworkRunConfig::default()).expect("cfg json");
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at)
         VALUES (?, ?, NULL, 'Auto DAG with gate + loop', 'awaiting_gate', ?, ?, NULL, ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&cfg_json)
    .bind(&now)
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
                task_key: "T1_done".to_string(),
                title: "Stage 1 Completed".to_string(),
                description: "Done".to_string(),
                acceptance_criteria: "OK".to_string(),
                assigned_role: "engineer".to_string(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T1_pending".to_string(),
                title: "Stage 1 Pending Sibling".to_string(),
                description: "Still pending in stage 1".to_string(),
                acceptance_criteria: "OK".to_string(),
                assigned_role: "engineer".to_string(),
                agent_connection_id: None,
                depends_on: vec![],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T2_gate".to_string(),
                title: "Stage 2 Human Gate".to_string(),
                description: "Paused gate in stage 2".to_string(),
                acceptance_criteria: "Approved".to_string(),
                assigned_role: "reviewer".to_string(),
                agent_connection_id: None,
                depends_on: vec!["T1_done".to_string()],
                use_worktree: false,
            },
            UpsertTeamworkTaskInput {
                task_key: "T3_ship".to_string(),
                title: "Stage 3 Pending Ship".to_string(),
                description: "Waits on gate".to_string(),
                acceptance_criteria: "Shipped".to_string(),
                assigned_role: "engineer".to_string(),
                agent_connection_id: None,
                depends_on: vec!["T2_gate".to_string()],
                use_worktree: false,
            },
        ],
    )
    .await
    .expect("upsert tasks");

    let t1_done = tasks.iter().find(|t| t.task_key == "T1_done").unwrap();
    let t2_gate = tasks.iter().find(|t| t.task_key == "T2_gate").unwrap();

    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&t1_done.id)
        .execute(&db)
        .await
        .expect("mark t1_done completed");

    let gate_json = json!({
        "prompt": "Confirm loop output before shipping",
        "actions": { "approve": { "label": "Ship" } }
    })
    .to_string();
    let outputs_json = json!({
        "checksPassed": true,
        "attempt": 2
    })
    .to_string();

    sqlx::query(
        "UPDATE teamwork_tasks
         SET status = 'awaiting_gate',
             node_kind = 'human_gate',
             loop_iteration = 2,
             loop_max_iterations = 5,
             outputs_json = ?,
             gate_payload_json = ?
         WHERE id = ?",
    )
    .bind(&outputs_json)
    .bind(&gate_json)
    .bind(&t2_gate.id)
    .execute(&db)
    .await
    .expect("update t2_gate");

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(sess.id.as_str()),
    };

    let args = json!({ "runId": run_id });
    let status = call_workspace_tool(&ctx, "app_get_teamwork_status", args.as_object().unwrap())
        .await
        .expect("app_get_teamwork_status");

    // Non-workflow run defaults
    assert_eq!(status["run"]["executionMode"], "auto_dag");
    assert!(status["run"]["workflowId"].is_null());
    assert!(status["run"]["workflowSlug"].is_null());
    assert!(status["run"]["workflowVersion"].is_null());
    assert!(status["run"]["workflowInputs"].is_null());

    // Stage 2 (awaiting_gate) MUST be prioritized before Stage 1 (pending sibling) and Stage 3 (pending)
    assert_eq!(status["summary"]["awaitingGate"], 1);
    assert_eq!(status["summary"]["pending"], 2);
    assert_eq!(status["summary"]["completed"], 1);
    assert_eq!(status["summary"]["activeStage"], 2);

    let stage2_task = &status["stages"][1]["tasks"][0];
    assert_eq!(stage2_task["taskKey"], "T2_gate");
    assert_eq!(stage2_task["nodeKind"], "human_gate");
    assert_eq!(stage2_task["loopIteration"], 2);
    assert_eq!(stage2_task["loopMaxIterations"], 5);
    assert_eq!(
        stage2_task["outputs"],
        json!({ "checksPassed": true, "attempt": 2 })
    );
    assert_eq!(
        stage2_task["gatePayload"]["prompt"],
        "Confirm loop output before shipping"
    );

    // Once the gate completes (no in_progress or awaiting_gate tasks remain), activeStage falls back to first pending stage (Stage 1).
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&t2_gate.id)
        .execute(&db)
        .await
        .expect("mark t2_gate completed");

    let status_after =
        call_workspace_tool(&ctx, "app_get_teamwork_status", args.as_object().unwrap())
            .await
            .expect("app_get_teamwork_status after gate completion");
    assert_eq!(status_after["summary"]["awaitingGate"], 0);
    assert_eq!(status_after["summary"]["activeStage"], 1);
}
