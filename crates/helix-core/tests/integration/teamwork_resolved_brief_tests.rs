use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service;
use helix_core::teamwork::engine::build_worker_prompt_checked;
use helix_core::teamwork::{
    emit_task_updated, get_teamwork_run_snapshot, get_teamwork_task, list_teamwork_tasks,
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
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock().unwrap())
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

async fn create_dummy_agent(db: &helix_core::db::Db, name: &str) -> String {
    let agent = service::create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create dummy agent");
    agent.id
}

#[tokio::test]
async fn workflow_task_resolved_fields_match_rendered_prompt_and_fall_back_when_unresolved() {
    let db = init_memory_db().await.expect("init db");
    let workspace = TempDir::new("helix-resolved-brief");
    let agent_id = create_dummy_agent(&db, "Resolved Brief Agent").await;

    let project = service::create_project(
        &db,
        "Resolved Brief Project".into(),
        String::new(),
        String::new(),
        workspace.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Resolved Brief Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .expect("create session");

    let workflow_yaml = r#"apiVersion: helix.workflow/v1
id: resolved-brief-flow
name: Resolved Brief Flow
version: 1
mode: strict
inputs:
  release_version:
    type: string
    required: true
  release_notes:
    type: string
    required: true
stages:
  - id: build
    name: Build
    steps:
      - id: implement
        kind: agent
        title: "Implement ${{ inputs.release_version }}"
        role: implementer
        prompt: |
          Implement ${{ inputs.release_version }}
        outputs:
          summary:
            type: string
            required: true
  - id: qa
    name: QA
    steps:
      - id: qa_dogfood
        kind: agent
        title: "QA ${{ inputs.release_version }}"
        role: qa_dogfood
        prompt: |
          You are the independent QA/dogfood engineer for Helix release ${{ inputs.release_version }}. Release scope / notes: ${{ inputs.release_notes }}
          Write the full evidence report to ${{ run.artifactsDir }}/qa-evidence.md.
          Upstream summary: ${{ steps.implement.outputs.summary }}
        acceptanceCriteria: "Report covers ${{ inputs.release_version }} at ${{ run.artifactsDir }}/qa-evidence.md with ${{ steps.implement.outputs.summary }}"
        outputs:
          verdict:
            type: enum
            values: [pass, fail]
            required: true
  - id: approval
    name: Release Sign-Off
    steps:
      - id: approve_release
        kind: human_gate
        title: "Approve Release ${{ inputs.release_version }}"
        prompt: "Approve ${{ inputs.release_version }} after reviewing ${{ steps.implement.outputs.summary }} at ${{ run.artifactsDir }}/qa-evidence.md"
        actions:
          approve:
            label: Approve & Ship
            next: continue
          reject:
            label: Abort
            next: cancel
"#;

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: workflow_yaml.into(),
        },
    )
    .await
    .expect("save workflow");

    let inputs = BTreeMap::from([
        ("release_version".to_string(), json!("v0.1.149")),
        (
            "release_notes".to_string(),
            json!("QA sweep across workflows, teamwork, and release surfaces"),
        ),
    ]);
    let (run, _tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
            inputs,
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
    .expect("compile workflow");

    let artifacts_dir = helix_core::teamwork::engine::teamwork_run_artifacts_dir(&run.id)
        .to_string_lossy()
        .to_string();

    // Initial snapshot: task inputs + run.artifactsDir resolve immediately, but the pending
    // `steps.implement.outputs.summary` reference stays unresolved without error.
    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    let qa_initial = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "qa_dogfood")
        .expect("qa_dogfood task");
    assert_eq!(qa_initial.title, "QA ${{ inputs.release_version }}");
    assert_eq!(qa_initial.resolved_title.as_deref(), Some("QA v0.1.149"));
    assert!(qa_initial.description.contains("${{"));
    assert_eq!(
        qa_initial.resolved_description, None,
        "pending task referencing unknown upstream step outputs must stay unresolved"
    );
    assert_eq!(qa_initial.resolved_acceptance_criteria, None);

    let gate_initial = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("approve_release task");
    assert_eq!(
        gate_initial.resolved_title.as_deref(),
        Some("Approve Release v0.1.149")
    );
    assert_eq!(gate_initial.resolved_description, None);

    // Complete the upstream task with structured outputs; downstream + gate now resolve.
    let implement = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "implement")
        .expect("implement task");
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed', outputs_json = ? WHERE id = ?")
        .bind(json!({ "summary": "Build green" }).to_string())
        .bind(&implement.id)
        .execute(&db)
        .await
        .expect("mark upstream completed");

    let expected_brief = format!(
        "You are the independent QA/dogfood engineer for Helix release v0.1.149. Release scope / notes: QA sweep across workflows, teamwork, and release surfaces\nWrite the full evidence report to {artifacts_dir}/qa-evidence.md.\nUpstream summary: Build green\n"
    );
    let expected_criteria = format!(
        "Report covers v0.1.149 at {artifacts_dir}/qa-evidence.md with Build green"
    );
    let expected_gate_prompt = format!(
        "Approve v0.1.149 after reviewing Build green at {artifacts_dir}/qa-evidence.md"
    );

    let snap_after = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot after upstream completion");
    let qa_resolved = snap_after
        .tasks
        .iter()
        .find(|t| t.task_key == "qa_dogfood")
        .expect("qa_dogfood task");
    assert_eq!(qa_resolved.title, "QA ${{ inputs.release_version }}");
    assert_eq!(qa_resolved.resolved_title.as_deref(), Some("QA v0.1.149"));
    assert_eq!(
        qa_resolved.resolved_description.as_deref(),
        Some(expected_brief.as_str())
    );
    assert_eq!(
        qa_resolved.resolved_acceptance_criteria.as_deref(),
        Some(expected_criteria.as_str())
    );

    let gate_resolved = snap_after
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("approve_release task");
    assert_eq!(
        gate_resolved.resolved_title.as_deref(),
        Some("Approve Release v0.1.149")
    );
    assert_eq!(
        gate_resolved.resolved_description.as_deref(),
        Some(expected_gate_prompt.as_str())
    );

    // Single-task read + worker prompt use the exact same resolved text.
    let qa_row = get_teamwork_task(&db, &qa_resolved.id)
        .await
        .expect("get task");
    assert_eq!(
        qa_row.resolved_description.as_deref(),
        Some(expected_brief.as_str())
    );
    let worker_prompt = build_worker_prompt_checked(&db, &run, &qa_row, None)
        .await
        .expect("build worker prompt");
    assert!(worker_prompt.contains(&expected_brief));
    assert!(worker_prompt.contains("Assigned Task [qa_dogfood]: QA v0.1.149"));
    assert!(worker_prompt.contains(&expected_criteria));

    // Live update events carry the resolved fields and keep the raw template intact.
    let sink = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    emit_task_updated(Some(&sink_dyn), &qa_row);
    let events = sink.take();
    let (_, payload) = events
        .iter()
        .find(|(event, _)| event == "teamwork:task_updated")
        .expect("task updated event");
    assert_eq!(payload["title"], "QA ${{ inputs.release_version }}");
    assert_eq!(payload["resolved_title"], "QA v0.1.149");
    assert_eq!(payload["resolved_description"], expected_brief);
    assert_eq!(payload["resolved_acceptance_criteria"], expected_criteria);

    // List reads resolve every workflow task in the run.
    let listed = list_teamwork_tasks(&db, &run.id).await.expect("list tasks");
    let listed_qa = listed
        .iter()
        .find(|t| t.task_key == "qa_dogfood")
        .expect("listed qa task");
    assert_eq!(
        listed_qa.resolved_description.as_deref(),
        Some(expected_brief.as_str())
    );
}

#[tokio::test]
async fn plain_teamwork_task_without_templates_leaves_resolved_fields_empty() {
    let db = init_memory_db().await.expect("init db");
    let workspace = TempDir::new("helix-plain-task");
    let project = service::create_project(
        &db,
        "Plain Task Project".into(),
        String::new(),
        String::new(),
        workspace.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Plain Task Session".into(),
        None,
    )
    .await
    .expect("create session");
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let cfg_json = serde_json::to_string(&helix_core::teamwork::TeamworkRunConfig::default())
        .expect("serialize run config");
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Plain teamwork run', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind(&cfg_json)
    .bind(now)
    .bind(now)
    .execute(&db)
    .await
    .expect("insert teamwork run");

    helix_core::teamwork::upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![helix_core::teamwork::UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Plain task".into(),
            description: "Do plain work".into(),
            acceptance_criteria: "Works".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .expect("upsert tasks");

    let tasks = list_teamwork_tasks(&db, &run_id)
        .await
        .expect("list tasks");
    let t1 = tasks.iter().find(|t| t.task_key == "T1").unwrap();
    assert_eq!(t1.resolved_title, None);
    assert_eq!(t1.resolved_description, None);
    assert_eq!(t1.resolved_acceptance_criteria, None);
}
