use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::{json, Value};

use helix_core::activity::{
    get_inbox_summary, get_project_activity_summary, list_action_needed_items, ActionNeededKind,
    ProjectHealthState, WorkflowApprovalGateActionPayload,
};
use helix_core::app_control::mcp::{
    app_control_workspace_tool_definitions, validate_tool_params, WORKSPACE_TOOL_NAMES,
};
use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    build_safe_gate_artifact_preview, execute_teamwork_dag, reconcile_interrupted_teamwork_runs,
    resolve_workflow_gate,
};
use helix_core::teamwork::{
    get_teamwork_run_snapshot, list_teamwork_notes, ResolveWorkflowGateInput, WorkflowGatePayload,
    EVENT_WORKFLOW_GATE_AWAITING, EVENT_WORKFLOW_GATE_RESOLVED,
};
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

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn snapshot(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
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
        [0x55; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

async fn create_test_project(
    db: &helix_core::db::Db,
    name: &str,
    working_dir: &PathBuf,
) -> helix_core::models::Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        working_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project")
}

async fn wait_for_run_status(
    db: &helix_core::db::Db,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> helix_core::teamwork::TeamworkRunSnapshot {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = get_teamwork_run_snapshot(db, run_id.to_string())
            .await
            .expect("get snapshot");
        if expected.contains(&snap.run.status.as_str()) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run {} to reach {:?}; current status={} tasks={:?}",
            run_id,
            expected,
            snap.run.status,
            snap.tasks
                .iter()
                .map(|t| (&t.task_key, &t.status))
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

fn build_gate_workflow_yaml(slug: &str, outside_file: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Release Gate Pipeline
description: Shell check -> Durable human approval gate -> Post-approval shell check
version: 1
category: shipping
mode: strict
inputs:
  release_tag:
    type: string
    label: Release Tag
    required: true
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
        prompt: |
          Verify test output `${{{{ steps.run_tests.outputs.stdout_tail }}}}` for ${{{{ inputs.release_tag }}}}.
          Approve to finish release, or request changes.
        previewArtifacts:
          - docs/spec.md
          - preview.png
          - ../outside-secret.txt
          - "{outside_escaped}"
        actions:
          approve:
            label: Approve & Ship
            next: continue
          rework:
            label: Request Revisions
            routeTo: run_tests
          reject:
            label: Abort Release
            next: cancel
        timeoutHours: 24
  - id: ship
    name: Post-Approval Step
    steps:
      - id: finalize_ship
        kind: check
        title: Record Decision
        command: "{cmd_ship}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        slug = slug,
        cmd_tests = cmd_echo_stdout("TESTS_OK_${{ inputs.release_tag }}").replace('"', "\\\""),
        outside_escaped = outside_file.replace('\\', "/"),
        cmd_ship = cmd_echo_stdout(
            "DECISION=${{ steps.approve_release.outputs.decision }} NOTE=${{ steps.approve_release.outputs.note }} RESOLVED=${{ steps.approve_release.outputs.resolvedAt }}"
        )
        .replace('"', "\\\""),
    )
}

#[tokio::test]
async fn human_gate_durable_pause_interpolates_payload_collects_pills_and_safe_previews() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let workspace = TempDir::new("helix-gate-ws");
    let outside = TempDir::new("helix-gate-outside");
    fs::create_dir_all(workspace.path().join("docs")).expect("create docs dir");
    fs::write(
        workspace.path().join("docs/spec.md"),
        "# Release Spec\n\nEverything is verified and ready to ship.",
    )
    .expect("write spec.md");
    fs::write(
        workspace.path().join("preview.png"),
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
    )
    .expect("write preview.png");
    let outside_secret = outside.path().join("outside-secret.txt");
    fs::write(&outside_secret, "TOP_SECRET_DO_NOT_LEAK").expect("write outside secret");

    let proj = create_test_project(&db, "Gate Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Gate Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("release-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml(
                "release-gate-flow",
                &outside_secret.to_string_lossy(),
            ),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v2.5.0"));

    let (run, _tasks) = compile_and_persist_workflow_run(
        Some(&sink_dyn),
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
    .expect("compile workflow");

    sink.clear();
    // Executing DAG synchronously should run `run_tests`, pause at `approve_release`, and return cleanly!
    execute_teamwork_dag(Some(sink_dyn.clone()), db.clone(), acp.clone(), run.id.clone()).await;

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap.run.status, "awaiting_gate");

    let tests_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "run_tests")
        .expect("run_tests");
    assert_eq!(tests_task.status, "completed");

    let gate_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("approve_release");
    assert_eq!(gate_task.status, "awaiting_gate");

    let ship_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "finalize_ship")
        .expect("finalize_ship");
    assert_eq!(ship_task.status, "pending");

    // Verify persisted gate_payload_json
    let payload_raw = gate_task
        .gate_payload_json
        .as_deref()
        .expect("gate_payload_json persisted");
    let payload: WorkflowGatePayload =
        serde_json::from_str(payload_raw).expect("parse WorkflowGatePayload");
    assert_eq!(payload.run_id, run.id);
    assert_eq!(payload.task_id, gate_task.id);
    assert_eq!(payload.task_key, "approve_release");
    assert_eq!(payload.workflow_name.as_deref(), Some("Release Gate Pipeline"));
    assert_eq!(payload.stage_name.as_deref(), Some("Release Sign-Off"));
    assert_eq!(payload.title, "Approve Release v2.5.0");
    assert!(
        payload.prompt.contains("TESTS_OK_v2.5.0"),
        "expected interpolated prompt, got: {}",
        payload.prompt
    );
    assert_eq!(payload.available_actions.approve.label, "Approve & Ship");
    assert!(payload.available_actions.request_changes.enabled);
    assert_eq!(
        payload.available_actions.request_changes.route_to.as_deref(),
        Some("run_tests")
    );
    assert_eq!(payload.available_actions.abort.label, "Abort Release");

    // Verify summary pills include Shell Check exit code 0
    let check_pill = payload
        .summary_pills
        .iter()
        .find(|p| p.step_id == "run_tests")
        .expect("check summary pill");
    assert_eq!(check_pill.kind, "check");
    assert_eq!(check_pill.tone, "passed");
    assert_eq!(check_pill.exit_code, Some(0));

    // Verify path-contained preview artifacts (markdown read, image metadata only, outside/traversal blocked!)
    assert_eq!(payload.preview_artifacts.len(), 4);
    let spec_art = &payload.preview_artifacts[0];
    assert!(spec_art.exists);
    assert_eq!(spec_art.kind, "markdown");
    assert!(spec_art
        .snippet
        .as_deref()
        .unwrap_or("")
        .contains("# Release Spec"));

    let img_art = &payload.preview_artifacts[1];
    assert!(img_art.exists);
    assert_eq!(img_art.kind, "image");
    assert!(img_art.snippet.is_none());

    let traversal_art = &payload.preview_artifacts[2];
    assert!(!traversal_art.exists);
    assert_eq!(traversal_art.kind, "missing");
    assert!(traversal_art.snippet.is_none());

    let outside_art = &payload.preview_artifacts[3];
    assert!(!outside_art.exists);
    assert_eq!(outside_art.kind, "missing");
    assert!(outside_art.snippet.is_none());

    // Verify realtime events emitted
    let events = sink.snapshot();
    assert!(events
        .iter()
        .any(|(name, p)| name == "teamwork:task_updated" && p["status"] == "awaiting_gate"));
    assert!(events
        .iter()
        .any(|(name, p)| name == "teamwork:run_updated" && p["status"] == "awaiting_gate"));
    assert!(events.iter().any(|(name, _)| name == "inbox:updated"));
    assert!(events.iter().any(|(name, p)| {
        name == EVENT_WORKFLOW_GATE_AWAITING
            && p["taskId"] == gate_task.id
            && p["projectId"] == proj.id
    }));

    // Verify activity.rs Inbox & Project Activity rollup surface WorkflowApprovalGate
    let inbox = get_inbox_summary(&db, &acp).await.expect("get_inbox_summary");
    assert_eq!(inbox.action_needed_count, 1);
    let item = &inbox.action_needed[0];
    assert_eq!(item.kind, ActionNeededKind::WorkflowApprovalGate);
    assert_eq!(item.id, format!("workflow_gate:{}", gate_task.id));
    assert_eq!(item.project_id.as_deref(), Some(proj.id.as_str()));
    assert_eq!(item.title, "Approve Release v2.5.0");
    let typed_payload: WorkflowApprovalGateActionPayload =
        serde_json::from_value(item.payload.clone()).expect("deserialize action payload");
    assert_eq!(typed_payload.task_id, gate_task.id);
    assert_eq!(typed_payload.summary_pills.len(), 1);

    let filtered = list_action_needed_items(&db, &acp, Some(&proj.id))
        .await
        .expect("list_action_needed_items");
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].kind, ActionNeededKind::WorkflowApprovalGate);

    let proj_summary = get_project_activity_summary(&db, &acp, &proj.id)
        .await
        .expect("project activity summary");
    assert_eq!(proj_summary.workflow_gates_count, 1);
    assert_eq!(proj_summary.needs_attention_count, 1);
    assert_eq!(proj_summary.health_state, ProjectHealthState::NeedsYou);

    // Verify truncation cap on large text preview (> 4096 bytes)
    let large_file = workspace.path().join("docs/large.txt");
    fs::write(&large_file, "A".repeat(6000)).expect("write large file");
    let large_preview =
        build_safe_gate_artifact_preview("docs/large.txt", &[workspace.path().clone()]);
    assert!(large_preview.exists);
    assert!(large_preview.truncated);
    assert_eq!(large_preview.snippet.as_deref().unwrap().len(), 4096);
}

#[tokio::test]
async fn human_gate_survives_reconcile_interrupted_teamwork_runs_across_restarts() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-restart");

    let proj = create_test_project(&db, "Restart Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Restart Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("restart-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("restart-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v1.0.0"));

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
    .expect("compile workflow");

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let before = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot before restart");
    assert_eq!(before.run.status, "awaiting_gate");
    let gate_before = before
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate task");
    assert_eq!(gate_before.status, "awaiting_gate");
    let gate_payload_before = gate_before.gate_payload_json.clone();

    // 1. Simulated restart while entire run is `awaiting_gate`: MUST be untouched.
    let summary = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile");
    assert_eq!(summary.runs_reconciled, 0);
    assert_eq!(summary.tasks_reset, 0);

    let after = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot after restart");
    assert_eq!(after.run.status, "awaiting_gate");
    let gate_after = after
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate task after");
    assert_eq!(gate_after.status, "awaiting_gate");
    assert_eq!(gate_after.gate_payload_json, gate_payload_before);

    // 2. Simulated restart while a parallel sibling task was `in_progress` and the run was `running`:
    //    `in_progress` task is reset to `pending`, while `awaiting_gate` task stays completely untouched!
    let sibling_id = after
        .tasks
        .iter()
        .find(|t| t.task_key == "finalize_ship")
        .expect("sibling task")
        .id
        .clone();
    sqlx::query("UPDATE teamwork_runs SET status = 'running' WHERE id = ?")
        .bind(&run.id)
        .execute(&db)
        .await
        .expect("set run running");
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&sibling_id)
        .execute(&db)
        .await
        .expect("set sibling in_progress");

    let mixed_summary = reconcile_interrupted_teamwork_runs(&db, None)
        .await
        .expect("reconcile mixed");
    assert_eq!(mixed_summary.runs_reconciled, 1);
    assert_eq!(mixed_summary.tasks_reset, 1);

    let mixed_after = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot after mixed restart");
    assert_eq!(mixed_after.run.status, "paused");
    assert_eq!(
        mixed_after
            .tasks
            .iter()
            .find(|t| t.task_key == "finalize_ship")
            .unwrap()
            .status,
        "pending"
    );
    let gate_mixed = mixed_after
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .unwrap();
    assert_eq!(gate_mixed.status, "awaiting_gate");
    assert_eq!(gate_mixed.gate_payload_json, gate_payload_before);
}

#[tokio::test]
async fn resolve_workflow_gate_approve_resumes_dag_and_is_idempotent() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let workspace = TempDir::new("helix-gate-approve");

    let proj = create_test_project(&db, "Approve Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Approve Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("approve-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("approve-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v3.0.0"));

    let (run, _tasks) = compile_and_persist_workflow_run(
        Some(&sink_dyn),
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
    .expect("compile workflow");

    execute_teamwork_dag(Some(sink_dyn.clone()), db.clone(), acp.clone(), run.id.clone()).await;

    let paused_snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("paused snapshot");
    let gate_task = paused_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate task");

    sink.clear();
    let res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "approve".to_string(),
            note: Some("LGTM ship it".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("approve gate");

    assert!(!res.already_resolved);
    assert_eq!(res.decision, "approve");
    assert_eq!(res.task_status, "completed");
    assert_eq!(res.note.as_deref(), Some("LGTM ship it"));

    let completed_snap = wait_for_run_status(&db, &run.id, &["completed"], 15).await;
    let ship_task = completed_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "finalize_ship")
        .expect("finalize_ship");
    assert_eq!(ship_task.status, "completed");
    let ship_outputs: Value = serde_json::from_str(
        ship_task
            .outputs_json
            .as_deref()
            .expect("ship outputs_json"),
    )
    .expect("parse ship outputs");
    let stdout = ship_outputs["stdout_tail"].as_str().unwrap_or("");
    assert!(
        stdout.contains("DECISION=approve NOTE=LGTM ship it"),
        "expected downstream check to interpolate gate outputs, got: {}",
        stdout
    );
    assert!(
        stdout.contains("RESOLVED=") && !stdout.contains("RESOLVED=${{"),
        "expected downstream check to interpolate gate resolvedAt, got: {}",
        stdout
    );

    // Inbox should be clear immediately after resolution
    let inbox_after = get_inbox_summary(&db, &acp).await.expect("inbox after");
    assert_eq!(inbox_after.action_needed_count, 0);

    // Event emitted
    let events = sink.snapshot();
    assert!(events.iter().any(|(name, p)| {
        name == EVENT_WORKFLOW_GATE_RESOLVED
            && p["taskId"] == gate_task.id
            && p["decision"] == "approve"
    }));

    // Duplicate click (even with a different decision) is idempotent and returns alreadyResolved: true
    let dup = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "abort".to_string(),
            note: Some("accidental second click".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("duplicate resolve should be idempotent");
    assert!(dup.already_resolved);
    assert_eq!(dup.decision, "approve");
    assert_eq!(dup.task_status, "completed");
    assert_eq!(dup.run_status, "completed");
}

#[tokio::test]
async fn shell_check_on_fail_human_gate_pauses_and_resolves_approve_or_abort() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let workspace = TempDir::new("helix-gate-check-onfail");

    let proj = create_test_project(&db, "Check OnFail Gate Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Check OnFail Gate Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: check-onfail-gate
name: Shell Check Gate Pipeline
version: 1
mode: strict
stages:
  - id: verify
    name: Verify
    steps:
      - id: failing_check
        kind: check
        title: Failing Check
        command: "exit 4"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: human_gate
  - id: after
    name: After Gate
    steps:
      - id: downstream_check
        kind: check
        title: Downstream After Approval
        command: "{}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_echo_stdout(
            "DOWNSTREAM_AFTER_APPROVE DECISION=${{ steps.failing_check.outputs.decision }} NOTE=${{ steps.failing_check.outputs.note }} HUMAN=${{ steps.failing_check.outputs.approvedByHuman }}"
        )
        .replace('"', "\\\"")
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("check-onfail-gate".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save check onFail gate workflow");

    let (run, _) = compile_and_persist_workflow_run(
        Some(&sink_dyn),
        &db,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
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
    .expect("compile check onFail gate workflow");

    execute_teamwork_dag(Some(sink_dyn.clone()), db.clone(), acp.clone(), run.id.clone()).await;

    let paused_snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("gate snapshot");
    assert_eq!(paused_snap.run.status, "awaiting_gate");
    assert!(paused_snap.run.error.is_none());

    let gate_task = paused_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("failing_check gate task");
    assert_eq!(gate_task.status, "awaiting_gate");
    assert!(gate_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("Human Gate required"));
    let downstream_before = paused_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream_check");
    assert_eq!(downstream_before.status, "pending");

    let payload_raw = gate_task
        .gate_payload_json
        .as_deref()
        .expect("gate_payload_json persisted");
    let payload_val: Value = serde_json::from_str(payload_raw).expect("parse raw gate payload");
    assert_eq!(payload_val["kind"], "check_failed");
    assert_eq!(payload_val["stepId"], "failing_check");
    assert!(payload_val["prompt"]
        .as_str()
        .unwrap_or("")
        .contains("Exit code: 4"));

    let payload: WorkflowGatePayload =
        serde_json::from_str(payload_raw).expect("parse WorkflowGatePayload");
    assert_eq!(payload.run_id, run.id);
    assert_eq!(payload.task_id, gate_task.id);
    assert_eq!(payload.task_key, "failing_check");
    assert_eq!(payload.workflow_name.as_deref(), Some("Shell Check Gate Pipeline"));
    assert_eq!(payload.stage_name.as_deref(), Some("Verify"));
    assert_eq!(payload.title, "Human Gate: Failing Check (Shell Check Failed)");
    assert!(payload.prompt.contains("Shell Check `failing_check`"));
    assert!(payload.prompt.contains("Exit code: 4"));
    assert!(payload
        .summary
        .as_deref()
        .unwrap_or("")
        .contains("Shell Check failed on failing_check"));
    assert!(payload.available_actions.approve.enabled);
    assert_eq!(
        payload.available_actions.approve.label,
        "Approve & Continue"
    );
    assert!(!payload.available_actions.request_changes.enabled);
    assert!(payload.available_actions.abort.enabled);
    assert_eq!(payload.available_actions.abort.label, "Abort");
    let check_pill = payload
        .summary_pills
        .iter()
        .find(|p| p.kind == "check")
        .expect("check summary pill");
    assert_eq!(check_pill.step_id, "failing_check");
    assert_eq!(check_pill.tone, "failed");
    assert_eq!(check_pill.exit_code, Some(4));
    assert_eq!(payload.upstream_outputs["failing_check"]["passed"], false);
    assert_eq!(payload.upstream_outputs["failing_check"]["exit_code"], 4);

    // Realtime events, inbox card, and task/run status persistence
    {
        let events = sink.snapshot();
        assert!(events.iter().any(|(name, p)| {
            name == EVENT_WORKFLOW_GATE_AWAITING
                && p["taskId"] == gate_task.id
                && p["taskKey"] == "failing_check"
                && p["projectId"] == proj.id
        }));
        assert!(events
            .iter()
            .any(|(name, p)| name == "teamwork:task_updated" && p["status"] == "awaiting_gate"));
        assert!(events
            .iter()
            .any(|(name, p)| name == "teamwork:run_updated" && p["status"] == "awaiting_gate"));
        assert!(events.iter().any(|(name, _)| name == "inbox:updated"));
    }
    let inbox = get_inbox_summary(&db, &acp).await.expect("get_inbox_summary");
    assert!(inbox.action_needed.iter().any(|i| {
        i.kind == ActionNeededKind::WorkflowApprovalGate
            && i.id == format!("workflow_gate:{}", gate_task.id)
    }));

    // Request Changes without an explicit routeTo is rejected for check failure gates
    let rework_err = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "request_changes".to_string(),
            note: Some("Please retry".to_string()),
            route_to: None,
        },
    )
    .await
    .expect_err("request_changes should be rejected on check failure gate");
    assert!(rework_err.contains("approve") && rework_err.contains("abort"));

    // Approve & Continue unblocks downstream and completes the run
    let approve_res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "approve".to_string(),
            note: Some("Accepted failed check output".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("approve check failure gate");
    assert!(!approve_res.already_resolved);
    assert_eq!(approve_res.decision, "approve");
    assert_eq!(approve_res.task_status, "completed");

    let completed_snap = wait_for_run_status(&db, &run.id, &["completed"], 15).await;
    let completed_check = completed_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("completed failing_check");
    assert_eq!(completed_check.status, "completed");
    let completed_out: Value = serde_json::from_str(
        completed_check
            .outputs_json
            .as_deref()
            .expect("approved check outputs"),
    )
    .expect("parse approved check outputs");
    assert_eq!(completed_out["passed"], false);
    assert_eq!(completed_out["decision"], "approve");
    assert_eq!(completed_out["note"], "Accepted failed check output");
    assert_eq!(completed_out["approvedByHuman"], true);
    assert!(
        completed_out["resolvedAt"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "Expected resolvedAt on approved check gate outputs: {:?}",
        completed_out
    );
    let completed_downstream = completed_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream_check");
    assert_eq!(completed_downstream.status, "completed");
    let downstream_out: Value = serde_json::from_str(
        completed_downstream
            .outputs_json
            .as_deref()
            .expect("downstream outputs"),
    )
    .expect("parse downstream outputs");
    let downstream_stdout = downstream_out["stdout_tail"].as_str().unwrap_or("");
    assert!(
        downstream_stdout.contains("DOWNSTREAM_AFTER_APPROVE"),
        "downstream stdout: {}",
        downstream_stdout
    );
    assert!(
        downstream_stdout.contains("DECISION=approve"),
        "downstream stdout: {}",
        downstream_stdout
    );
    assert!(
        downstream_stdout.contains("NOTE=Accepted failed check output"),
        "downstream stdout: {}",
        downstream_stdout
    );
    assert!(
        downstream_stdout.contains("HUMAN=true"),
        "downstream stdout: {}",
        downstream_stdout
    );

    let inbox_after = get_inbox_summary(&db, &acp).await.expect("inbox after approve");
    assert_eq!(inbox_after.action_needed_count, 0);

    // Abort at the check failure gate cancels the run and leaves downstream pending
    let sess2 = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Check OnFail Gate Abort Session".to_string(),
        None,
    )
    .await
    .expect("create abort session");
    let (abort_run, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess2.id.clone(),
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
    .expect("compile abort run");
    execute_teamwork_dag(None, db.clone(), acp.clone(), abort_run.id.clone()).await;

    let abort_snap = get_teamwork_run_snapshot(&db, abort_run.id.clone())
        .await
        .expect("abort gate snapshot");
    assert_eq!(abort_snap.run.status, "awaiting_gate");
    let abort_gate = abort_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("abort gate task");
    assert_eq!(abort_gate.status, "awaiting_gate");

    let abort_res = resolve_workflow_gate(
        Some(sink_dyn.clone()),
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: abort_run.id.clone(),
            task_id: abort_gate.id.clone(),
            decision: "abort".to_string(),
            note: Some("Do not continue".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("abort check failure gate");
    assert_eq!(abort_res.decision, "abort");
    assert_eq!(abort_res.task_status, "cancelled");
    assert_eq!(abort_res.run_status, "cancelled");

    let abort_final = get_teamwork_run_snapshot(&db, abort_run.id.clone())
        .await
        .expect("abort final snapshot");
    assert_eq!(abort_final.run.status, "cancelled");
    let abort_downstream = abort_final
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("abort downstream_check");
    assert_eq!(abort_downstream.status, "pending");
}

#[tokio::test]
async fn resolve_workflow_gate_request_changes_routes_back_resets_downstream_and_resumes() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-rework");

    let proj = create_test_project(&db, "Rework Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Rework Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: rework-gate-flow
name: Rework Gate Flow
description: Prepare -> Verify -> Gate (routeTo prepare) -> Ship
version: 1
category: shipping
mode: strict
stages:
  - id: s1
    name: Prepare
    steps:
      - id: prepare
        kind: check
        title: Prepare Step
        command: "{cmd_prep}"
        expect: exit_0
        timeoutSeconds: 20
  - id: s2
    name: Verify
    steps:
      - id: verify
        kind: check
        title: Verify Step
        command: "{cmd_ver}"
        expect: exit_0
        timeoutSeconds: 20
  - id: s3
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Before Ship
        prompt: "Review prepare=${{{{ steps.prepare.outputs.stdout_tail }}}} verify=${{{{ steps.verify.outputs.stdout_tail }}}}"
        actions:
          approve:
            label: Approve
          rework:
            label: Send Back
            routeTo: prepare
          reject:
            label: Abort
  - id: s4
    name: Ship
    steps:
      - id: ship
        kind: check
        title: Ship Step
        command: "{cmd_ship}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_prep = cmd_echo_stdout("PREP_OK").replace('"', "\\\""),
        cmd_ver = cmd_echo_stdout("VERIFY_OK").replace('"', "\\\""),
        cmd_ship = cmd_echo_stdout("SHIP_OK").replace('"', "\\\""),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("rework-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save workflow");

    let (run, _tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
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
    .expect("compile workflow");

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let paused = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("paused snapshot");
    assert_eq!(paused.run.status, "awaiting_gate");
    let gate_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "review_gate")
        .expect("review_gate");

    // Request changes using alias "rework" with steering note
    let rework_res = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "rework".to_string(),
            note: Some("Tighten edge-case validation in prepare".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("rework gate");

    assert!(!rework_res.already_resolved);
    assert_eq!(rework_res.decision, "request_changes");
    assert_eq!(rework_res.routed_to_task_key.as_deref(), Some("prepare"));
    assert_eq!(
        rework_res.reset_task_keys,
        vec!["prepare", "verify", "review_gate", "ship"]
    );
    assert_eq!(rework_res.task_status, "pending");

    // Verify rework_request note was recorded with steering feedback
    let notes = list_teamwork_notes(&db, &run.id).await.expect("notes");
    assert!(notes.iter().any(|n| {
        n.kind == "rework_request" && n.content.contains("Tighten edge-case validation in prepare")
    }));

    // Wait for resumed DAG to re-execute prepare -> verify -> pause at review_gate again
    let re_paused = wait_for_run_status(&db, &run.id, &["awaiting_gate"], 15).await;
    assert_eq!(
        re_paused
            .tasks
            .iter()
            .find(|t| t.task_key == "prepare")
            .unwrap()
            .status,
        "completed"
    );
    assert_eq!(
        re_paused
            .tasks
            .iter()
            .find(|t| t.task_key == "verify")
            .unwrap()
            .status,
        "completed"
    );
    let gate_again = re_paused
        .tasks
        .iter()
        .find(|t| t.task_key == "review_gate")
        .unwrap();
    assert_eq!(gate_again.status, "awaiting_gate");
    assert!(gate_again.gate_payload_json.is_some());

    // Now approve on second pass -> workflow completes
    let approve_res = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_again.id.clone(),
            decision: "approve".to_string(),
            note: None,
            route_to: None,
        },
    )
    .await
    .expect("approve after rework");
    assert!(!approve_res.already_resolved);

    let done = wait_for_run_status(&db, &run.id, &["completed"], 15).await;
    assert_eq!(
        done.tasks
            .iter()
            .find(|t| t.task_key == "ship")
            .unwrap()
            .status,
        "completed"
    );
}

#[tokio::test]
async fn resolve_workflow_gate_abort_and_atomic_concurrent_double_resolve() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-abort");

    let proj = create_test_project(&db, "Abort Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Abort Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("abort-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("abort-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v4.0.0"));

    // 1. Test abort flow + idempotency
    let (run1, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: inputs.clone(),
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
    .expect("compile run1");
    execute_teamwork_dag(None, db.clone(), acp.clone(), run1.id.clone()).await;

    let snap1 = get_teamwork_run_snapshot(&db, run1.id.clone())
        .await
        .expect("snap1");
    let gate1 = snap1
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate1");

    let abort_res = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run1.id.clone(),
            task_id: gate1.id.clone(),
            decision: "abort".to_string(),
            note: Some("Hold release".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("abort gate");
    assert!(!abort_res.already_resolved);
    assert_eq!(abort_res.decision, "abort");
    assert_eq!(abort_res.task_status, "cancelled");
    assert_eq!(abort_res.run_status, "cancelled");

    let inbox = get_inbox_summary(&db, &acp).await.expect("inbox");
    assert_eq!(inbox.action_needed_count, 0);

    let abort_dup = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run1.id.clone(),
            task_id: gate1.id.clone(),
            decision: "abort".to_string(),
            note: None,
            route_to: None,
        },
    )
    .await
    .expect("duplicate abort");
    assert!(abort_dup.already_resolved);
    assert_eq!(abort_dup.decision, "abort");

    // 2. Test concurrent atomic double-resolution (approve vs abort racing at the same instant)
    let (run2, _) = compile_and_persist_workflow_run(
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
    .expect("compile run2");
    execute_teamwork_dag(None, db.clone(), acp.clone(), run2.id.clone()).await;

    let snap2 = get_teamwork_run_snapshot(&db, run2.id.clone())
        .await
        .expect("snap2");
    let gate2 = snap2
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate2");

    let (r_a, r_b) = tokio::join!(
        resolve_workflow_gate(
            None,
            db.clone(),
            acp.clone(),
            ResolveWorkflowGateInput {
                run_id: run2.id.clone(),
                task_id: gate2.id.clone(),
                decision: "approve".to_string(),
                note: Some("From Desktop".to_string()),
                route_to: None,
            },
        ),
        resolve_workflow_gate(
            None,
            db.clone(),
            acp.clone(),
            ResolveWorkflowGateInput {
                run_id: run2.id.clone(),
                task_id: gate2.id.clone(),
                decision: "abort".to_string(),
                note: Some("From Telegram".to_string()),
                route_to: None,
            },
        ),
    );
    let r_a = r_a.expect("race call A");
    let r_b = r_b.expect("race call B");
    assert_ne!(
        r_a.already_resolved, r_b.already_resolved,
        "exactly one concurrent caller must win the atomic WHERE status='awaiting_gate' transition"
    );

    // Wait for run2 to settle to terminal status
    let _ = wait_for_run_status(&db, &run2.id, &["completed", "cancelled"], 15).await;
}

#[tokio::test]
async fn app_resolve_workflow_gate_mcp_tool_registry_validation_and_dispatch() {
    assert!(WORKSPACE_TOOL_NAMES.contains(&"app_resolve_workflow_gate"));
    let defs = app_control_workspace_tool_definitions();
    let arr = defs.as_array().expect("workspace tool defs array");
    assert!(arr.iter().any(|t| t["name"] == "app_resolve_workflow_gate"));

    assert!(validate_tool_params(
        "app_resolve_workflow_gate",
        &json!({ "runId": "r1", "taskId": "t1", "decision": "approve", "note": "ok" })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_resolve_workflow_gate",
        &json!({ "runId": "r1", "taskId": "t1", "decision": "bogus" })
    )
    .is_err());

    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let app_control = AppControlManager::with_timeout(Duration::from_secs(5));
    let workspace = TempDir::new("helix-gate-mcp");

    let proj = create_test_project(&db, "MCP Gate Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "MCP Gate Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("mcp-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("mcp-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v5.0.0"));

    let (run, _) = compile_and_persist_workflow_run(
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
    .expect("compile workflow");
    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snap");
    let gate = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate");

    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(&sess.id),
    };
    let args = json!({
        "runId": run.id,
        "taskId": gate.id,
        "decision": "approve",
        "note": "Approved via MCP"
    });
    let res = call_workspace_tool(
        &ctx,
        "app_resolve_workflow_gate",
        args.as_object().unwrap(),
    )
    .await
    .expect("MCP dispatch succeeded");
    assert_eq!(res["alreadyResolved"], json!(false));
    assert_eq!(res["decision"], json!("approve"));
    assert_eq!(res["taskStatus"], json!("completed"));

    let _ = wait_for_run_status(&db, &run.id, &["completed"], 15).await;
}

#[tokio::test]
async fn human_gate_collects_review_verdict_pill_and_activity_fallback_without_gate_payload() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-pills");

    let proj = create_test_project(&db, "Pills Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Pills Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    let gate_agent = service::create_agent_connection(
        &db,
        "Gate Test Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create gate test agent");

    let yaml = r#"apiVersion: helix.workflow/v1
id: review-pill-flow
name: Review Pill Pipeline
description: Review step -> Human Gate
version: 1
category: shipping
mode: strict
stages:
  - id: review_stage
    name: Code Review
    steps:
      - id: review_code
        kind: agent
        title: Code Review
        role: reviewer
        prompt: Review code
        outputs:
          verdict:
            type: enum
            values: [approve, needs_rework]
            required: true
  - id: gate_stage
    name: Final Gate
    steps:
      - id: merge_gate
        kind: human_gate
        title: Ready to Merge?
        prompt: "Review verdict was ${{ steps.review_code.outputs.verdict }}."
        actions:
          approve:
            label: Approve & Merge
          rework:
            label: Request Changes
            routeTo: review_code
          reject:
            label: Abort
"#;

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("review-pill-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save workflow");

    // Compile and persist without calling validate_teamwork_agents by using compile_workflow_plan + persist_compiled_workflow_plan
    let plan = helix_core::workflows::compile_workflow_plan(
        &db,
        &saved,
        &StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(proj.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: Some(gate_agent.id.clone()),
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
        &BTreeMap::new(),
    )
    .await
    .expect("compile plan");
    let (run, tasks) =
        helix_core::workflows::persist_compiled_workflow_plan(None, &db, &sess.id, &plan)
            .await
            .expect("persist plan");

    let review_task = tasks
        .iter()
        .find(|t| t.task_key == "review_code")
        .expect("review_code");
    let gate_task = tasks
        .iter()
        .find(|t| t.task_key == "merge_gate")
        .expect("merge_gate");

    // Mark review_code completed with a structured verdict and loop metadata
    sqlx::query(
        "UPDATE teamwork_tasks
         SET status = 'completed',
             outputs_json = ?,
             result_summary = '0 blocking issues',
             loop_iteration = 2,
             loop_max_iterations = 3
         WHERE id = ?",
    )
    .bind(json!({ "verdict": "approve", "findings": [] }).to_string())
    .bind(&review_task.id)
    .execute(&db)
    .await
    .expect("complete review_code");

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snap");
    assert_eq!(snap.run.status, "awaiting_gate");
    let gate = snap
        .tasks
        .iter()
        .find(|t| t.id == gate_task.id)
        .expect("gate");
    let payload: WorkflowGatePayload =
        serde_json::from_str(gate.gate_payload_json.as_deref().unwrap()).expect("payload");
    assert!(payload.prompt.contains("approve"));
    let review_pill = payload
        .summary_pills
        .iter()
        .find(|p| p.step_id == "review_code")
        .expect("review pill");
    assert_eq!(review_pill.kind, "review");
    assert_eq!(review_pill.tone, "passed");
    assert_eq!(review_pill.verdict.as_deref(), Some("approve"));
    assert_eq!(review_pill.iteration, Some(2));
    assert_eq!(review_pill.max_iterations, Some(3));
    assert_eq!(review_pill.label, "Review: APPROVE (2/3)");

    // Also verify activity.rs falls back cleanly if gate_payload_json is NULL
    sqlx::query("UPDATE teamwork_tasks SET gate_payload_json = NULL WHERE id = ?")
        .bind(&gate_task.id)
        .execute(&db)
        .await
        .expect("clear gate_payload_json");

    let inbox = get_inbox_summary(&db, &acp).await.expect("inbox fallback");
    assert_eq!(inbox.action_needed_count, 1);
    assert_eq!(
        inbox.action_needed[0].kind,
        ActionNeededKind::WorkflowApprovalGate
    );
    assert_eq!(inbox.action_needed[0].title, "Ready to Merge?");
}

struct FastResolveOnGateAwaitingSink {
    db: helix_core::db::Db,
    acp: Arc<AcpSessionManager>,
    delay_ms: u64,
    triggered: std::sync::atomic::AtomicBool,
}

impl EventSink for FastResolveOnGateAwaitingSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == EVENT_WORKFLOW_GATE_AWAITING
            && !self.triggered.swap(true, Ordering::SeqCst)
        {
            let run_id = payload["runId"].as_str().unwrap_or_default().to_string();
            let task_id = payload["taskId"].as_str().unwrap_or_default().to_string();
            let db = self.db.clone();
            let acp = self.acp.clone();
            let delay_ms = self.delay_ms;
            tokio::spawn(async move {
                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                let _ = resolve_workflow_gate(
                    None,
                    db,
                    acp,
                    ResolveWorkflowGateInput {
                        run_id,
                        task_id,
                        decision: "approve".to_string(),
                        note: Some("fast-race-approve".to_string()),
                        route_to: None,
                    },
                )
                .await;
            });
        }
    }
}

#[tokio::test]
async fn fast_resolve_workflow_gate_during_pause_window_never_stalls_or_overwrites_status() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-fast-race");

    let proj = create_test_project(&db, "Fast Race Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Fast Race Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("fast-race-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("fast-race-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    // Exercise multiple timings right inside the pause_human_gate_task -> join_set.is_empty() window
    // to verify zero lost DAG resumes and zero stale `awaiting_gate` overwrites.
    for (idx, delay_ms) in [0u64, 0, 1, 2, 5].into_iter().enumerate() {
        let mut inputs = BTreeMap::new();
        inputs.insert("release_tag".to_string(), json!(format!("v9.0.{}", idx)));

        let sink: Arc<dyn EventSink> = Arc::new(FastResolveOnGateAwaitingSink {
            db: db.clone(),
            acp: acp.clone(),
            delay_ms,
            triggered: std::sync::atomic::AtomicBool::new(false),
        });

        let (run, _tasks) = compile_and_persist_workflow_run(
            Some(&sink),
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
        .expect("compile workflow");

        execute_teamwork_dag(Some(sink), db.clone(), acp.clone(), run.id.clone()).await;

        let done = wait_for_run_status(&db, &run.id, &["completed"], 15).await;
        assert_eq!(done.run.status, "completed");
        let ship_task = done
            .tasks
            .iter()
            .find(|t| t.task_key == "finalize_ship")
            .expect("finalize_ship");
        assert_eq!(ship_task.status, "completed");
        let ship_out = ship_task.outputs_json.as_deref().unwrap_or("");
        assert!(
            ship_out.contains("DECISION=approve NOTE=fast-race-approve"),
            "run {} (delay={}ms) should complete with interpolated approval output, got: {}",
            idx,
            delay_ms,
            ship_out
        );

        // Verify both internal run-tracking maps are cleanly empty once completed.
        assert!(!acp.teamwork_run_notifiers.lock().await.contains_key(&run.id));
        assert!(!acp.teamwork_cancel_tokens.lock().await.contains_key(&run.id));
    }
}

#[tokio::test]
async fn resolve_workflow_gate_rejects_unreached_pending_gate_with_explicit_error() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-gate-unreached");

    let proj = create_test_project(&db, "Unreached Gate Project", workspace.path()).await;
    let sess = service::create_session(
        &db,
        Some(proj.id.clone()),
        "Unreached Gate Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("unreached-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_gate_workflow_yaml("unreached-gate-flow", "/nonexistent"),
        },
    )
    .await
    .expect("save workflow");

    let mut inputs = BTreeMap::new();
    inputs.insert("release_tag".to_string(), json!("v0.1.0"));

    let (run, tasks) = compile_and_persist_workflow_run(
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
    .expect("compile workflow");

    let gate_task = tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("approve_release task");
    assert_eq!(gate_task.status, "pending");
    assert!(gate_task.started_at.is_none());

    let err = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "approve".to_string(),
            note: None,
            route_to: None,
        },
    )
    .await
    .expect_err("unreached pending gate must return an explicit error");
    assert!(
        err.contains("pending") && err.contains("not been reached"),
        "unexpected error message: {}",
        err
    );

    let snap = get_teamwork_run_snapshot(&db, run.id)
        .await
        .expect("snapshot");
    let still_pending = snap
        .tasks
        .iter()
        .find(|t| t.id == gate_task.id)
        .expect("gate task");
    assert_eq!(still_pending.status, "pending");
}
