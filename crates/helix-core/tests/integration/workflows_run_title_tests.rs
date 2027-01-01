use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use serde_json::{json, Value};

use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::workflows::{
    build_workflow_run_title_prompt, derive_workflow_run_title,
    derive_workflow_run_title_detailed, save_workflow, should_refine_workflow_run_title,
    workflow_title_fragment, SaveWorkflowInput, WorkflowFormat, WorkflowInputSpec,
    WorkflowInputType, WorkflowTargetScope, WORKFLOW_RUN_TITLE_MAX_CHARS,
    WORKFLOW_TITLE_PROMPT_VALUE_MAX_CHARS,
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
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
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

fn input_spec(
    input_type: WorkflowInputType,
    required: bool,
    primary: bool,
    default: Option<Value>,
) -> WorkflowInputSpec {
    WorkflowInputSpec {
        input_type,
        label: None,
        placeholder: None,
        description: None,
        default,
        required,
        primary,
        values: Vec::new(),
    }
}

fn labeled_spec(
    input_type: WorkflowInputType,
    label: &str,
    required: bool,
    primary: bool,
) -> WorkflowInputSpec {
    let mut spec = input_spec(input_type, required, primary, None);
    spec.label = Some(label.to_string());
    spec
}

fn string_values(pairs: &[(&str, &str)]) -> BTreeMap<String, Value> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), Value::String((*v).to_string())))
        .collect()
}

fn feature_ship_inputs() -> BTreeMap<String, WorkflowInputSpec> {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "issue".to_string(),
        input_spec(
            WorkflowInputType::String,
            true,
            false,
            Some(Value::String("#364".to_string())),
        ),
    );
    inputs.insert(
        "goal".to_string(),
        input_spec(WorkflowInputType::Text, true, true, None),
    );
    inputs
}

#[test]
fn primary_input_fragment_wins_over_required_secondary_input() {
    let inputs = feature_ship_inputs();
    let values = string_values(&[("issue", "#370"), ("goal", "Ship the workflow in a child workstream")]);
    let detailed = derive_workflow_run_title_detailed(
        "Feature Ship Pipeline",
        Some("repo:feature-ship"),
        &inputs,
        &values,
        None,
    );
    assert!(detailed.has_fragment);
    assert_eq!(
        detailed.title,
        "Feature Ship Pipeline: Ship the workflow in a child workstr…"
    );
    assert_eq!(detailed.title.chars().count(), WORKFLOW_RUN_TITLE_MAX_CHARS);

    let short_values = string_values(&[("issue", "#370"), ("goal", "Build title helper")]);
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &short_values, None),
        "Feature Ship Pipeline: Build title helper"
    );
}

#[test]
fn goal_override_wins_over_primary_and_required_inputs() {
    let inputs = feature_ship_inputs();
    let values = string_values(&[("issue", "#370"), ("goal", "Primary goal")]);
    assert_eq!(
        derive_workflow_run_title(
            "Feature Ship Pipeline",
            &inputs,
            &values,
            Some("  Override   goal. ")
        ),
        "Feature Ship Pipeline: Override goal"
    );
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &values, Some("   ")),
        "Feature Ship Pipeline: Primary goal"
    );
}

#[test]
fn falls_back_to_first_required_string_or_text_input() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "a_flag".to_string(),
        input_spec(WorkflowInputType::Boolean, true, false, None),
    );
    inputs.insert(
        "b_count".to_string(),
        input_spec(WorkflowInputType::Number, true, false, None),
    );
    inputs.insert(
        "c_tag".to_string(),
        input_spec(WorkflowInputType::String, true, false, None),
    );
    inputs.insert(
        "d_notes".to_string(),
        input_spec(WorkflowInputType::Text, true, false, None),
    );
    let values: BTreeMap<String, Value> = BTreeMap::from([
        ("a_flag".to_string(), json!(true)),
        ("b_count".to_string(), json!(3)),
        ("c_tag".to_string(), json!("mcp-e2e")),
        ("d_notes".to_string(), json!("Later")),
    ]);
    let detailed = derive_workflow_run_title_detailed(
        "Runtime Check Flow",
        Some("workspace:runtime-check"),
        &inputs,
        &values,
        None,
    );
    assert!(detailed.has_fragment);
    assert_eq!(detailed.title, "Runtime Check Flow: mcp-e2e");
}

#[test]
fn ignores_booleans_numbers_and_empty_values() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "flag".to_string(),
        input_spec(WorkflowInputType::Boolean, true, false, None),
    );
    inputs.insert(
        "count".to_string(),
        input_spec(WorkflowInputType::Number, true, false, None),
    );
    inputs.insert(
        "note".to_string(),
        input_spec(WorkflowInputType::String, true, false, None),
    );
    let values: BTreeMap<String, Value> = BTreeMap::from([
        ("flag".to_string(), json!(true)),
        ("count".to_string(), json!(4)),
        ("note".to_string(), json!("   ")),
    ]);
    let detailed = derive_workflow_run_title_detailed(
        "Empty Flow",
        Some("workspace:empty-flow"),
        &inputs,
        &values,
        None,
    );
    assert!(!detailed.has_fragment);
    assert_eq!(detailed.title, "Workflow: Empty Flow");
    assert!(workflow_title_fragment(&inputs, &values, None).is_none());
}

#[test]
fn normalizes_fragment_whitespace_quotes_and_trailing_punctuation() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        input_spec(WorkflowInputType::Text, false, true, None),
    );
    let values = string_values(&[("goal", "  \"Ship\n  the\tworkflow.\"  ")]);
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &values, None),
        "Feature Ship Pipeline: Ship the workflow"
    );

    let values = string_values(&[("goal", "`  Fix   the   loop  `")]);
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &values, None),
        "Feature Ship Pipeline: Fix the loop"
    );

    let values = string_values(&[("goal", "'Tag release.,:;'")]);
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &values, None),
        "Feature Ship Pipeline: Tag release"
    );
}

#[test]
fn skips_bracketed_and_internal_fragment_values() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        input_spec(WorkflowInputType::Text, false, true, None),
    );
    inputs.insert(
        "note".to_string(),
        input_spec(WorkflowInputType::String, true, false, None),
    );
    let values = string_values(&[
        ("goal", "[Host Environment]"),
        ("note", "Helix 0-Token Wakeups"),
    ]);
    let detailed = derive_workflow_run_title_detailed(
        "Internal Guard",
        Some("workspace:internal-guard"),
        &inputs,
        &values,
        None,
    );
    assert!(!detailed.has_fragment);
    assert_eq!(detailed.title, "Workflow: Internal Guard");
}

#[test]
fn default_value_used_when_primary_value_absent() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        input_spec(
            WorkflowInputType::Text,
            false,
            true,
            Some(Value::String("Default primary goal".to_string())),
        ),
    );
    assert_eq!(
        derive_workflow_run_title(
            "Feature Ship Pipeline",
            &inputs,
            &BTreeMap::new(),
            None
        ),
        "Feature Ship Pipeline: Default primary goal"
    );
    let blank = string_values(&[("goal", "   ")]);
    assert_eq!(
        derive_workflow_run_title("Feature Ship Pipeline", &inputs, &blank, None),
        "Feature Ship Pipeline: Default primary goal"
    );

    let mut required_inputs = BTreeMap::new();
    required_inputs.insert(
        "version".to_string(),
        input_spec(
            WorkflowInputType::String,
            true,
            false,
            Some(Value::String("v0.4.0".to_string())),
        ),
    );
    assert_eq!(
        derive_workflow_run_title("Deploy Flow", &required_inputs, &BTreeMap::new(), None),
        "Deploy Flow: v0.4.0"
    );
}

#[test]
fn no_inputs_returns_generic_fallback() {
    let detailed = derive_workflow_run_title_detailed(
        "Empty Flow",
        Some("workspace:empty-flow"),
        &BTreeMap::new(),
        &BTreeMap::new(),
        None,
    );
    assert!(!detailed.has_fragment);
    assert_eq!(detailed.title, "Workflow: Empty Flow");
    assert_eq!(
        derive_workflow_run_title("Empty Flow", &BTreeMap::new(), &BTreeMap::new(), None),
        "Workflow: Empty Flow"
    );
}

#[test]
fn truncates_to_60_code_points_with_ellipsis_inside_budget() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        input_spec(WorkflowInputType::Text, false, true, None),
    );
    let emoji_value = "🚀".repeat(80);
    let values = string_values(&[("goal", emoji_value.as_str())]);
    let title = derive_workflow_run_title("Flow Name", &inputs, &values, None);
    assert_eq!(title.chars().count(), WORKFLOW_RUN_TITLE_MAX_CHARS);
    assert!(title.ends_with('…'));
    let chars: Vec<char> = title.chars().collect();
    assert_eq!(chars[chars.len() - 2], '🚀');

    let ascii_values = string_values(&[("goal", "a".repeat(120).as_str())]);
    let ascii_title = derive_workflow_run_title("Flow Name", &inputs, &ascii_values, None);
    assert_eq!(ascii_title.chars().count(), WORKFLOW_RUN_TITLE_MAX_CHARS);
    assert!(ascii_title.ends_with('…'));

    let short_values = string_values(&[("goal", "Ship it")]);
    let exact_title = derive_workflow_run_title("N".repeat(50).as_str(), &inputs, &short_values, None);
    assert_eq!(
        exact_title,
        format!("{}: Ship it", "N".repeat(50))
    );
}

#[test]
fn long_workflow_name_falls_back_to_generic_title_truncated() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        input_spec(WorkflowInputType::Text, false, true, None),
    );
    let values = string_values(&[("goal", "Ship it")]);
    let long_name = "Q".repeat(70);
    let detailed = derive_workflow_run_title_detailed(
        &long_name,
        Some("workspace:long-name"),
        &inputs,
        &values,
        None,
    );
    assert!(detailed.has_fragment);
    assert_eq!(
        detailed.title,
        format!("Workflow: {}…", "Q".repeat(49))
    );
    assert_eq!(detailed.title.chars().count(), WORKFLOW_RUN_TITLE_MAX_CHARS);
    assert!(!detailed.title.contains("Ship it"));

    let over_budget_name = "N".repeat(51);
    assert_eq!(
        derive_workflow_run_title(&over_budget_name, &inputs, &values, None),
        format!("Workflow: {}…", "N".repeat(49))
    );
}

#[test]
fn workflow_id_tail_fallback_when_name_blank() {
    let detailed = derive_workflow_run_title_detailed(
        "   ",
        Some("repo:p2:release-cut"),
        &BTreeMap::new(),
        &BTreeMap::new(),
        None,
    );
    assert_eq!(detailed.title, "Workflow: release-cut");
    let fallback = derive_workflow_run_title_detailed(
        "",
        None,
        &BTreeMap::new(),
        &BTreeMap::new(),
        None,
    );
    assert_eq!(fallback.title, "Workflow: Workflow");
    assert_eq!(
        derive_workflow_run_title(" ", &BTreeMap::new(), &BTreeMap::new(), None),
        "Workflow: Workflow"
    );
}

#[test]
fn ai_refinement_gate_requires_missing_fragment_local_agent_and_no_explicit_title() {
    assert!(should_refine_workflow_run_title(false, false, false, true));
    assert!(!should_refine_workflow_run_title(true, false, false, true));
    assert!(!should_refine_workflow_run_title(false, true, false, true));
    assert!(!should_refine_workflow_run_title(false, false, true, true));
    assert!(!should_refine_workflow_run_title(false, false, false, false));
}

#[test]
fn prompt_builder_includes_metadata_and_inputs_without_internal_or_long_values() {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        labeled_spec(WorkflowInputType::Text, "Goal", true, true),
    );
    inputs.insert(
        "tag".to_string(),
        labeled_spec(WorkflowInputType::String, "Build Tag", true, false),
    );
    inputs.insert(
        "dry_run".to_string(),
        input_spec(WorkflowInputType::Boolean, false, false, None),
    );
    inputs.insert(
        "secret_tool".to_string(),
        labeled_spec(WorkflowInputType::String, "Internal Tool", false, false),
    );
    let long_value = format!(
        "{}{}",
        "a".repeat(WORKFLOW_TITLE_PROMPT_VALUE_MAX_CHARS + 50),
        "tail"
    );
    let values: BTreeMap<String, Value> = BTreeMap::from([
        ("goal".to_string(), json!(long_value)),
        ("tag".to_string(), json!("[Host Environment]")),
        ("dry_run".to_string(), json!(true)),
        ("secret_tool".to_string(), json!("0-token wakeups")),
    ]);
    let prompt = build_workflow_run_title_prompt(
        "  Deep\nReview  ",
        Some("  Checks   the   diff  "),
        Some("  Helix  "),
        &inputs,
        &values,
    );
    assert!(prompt.contains("Workflow: Deep Review"));
    assert!(prompt.contains("Description: Checks the diff"));
    assert!(prompt.contains("Project: Helix"));
    assert!(prompt.contains("Goal (goal, required, primary)"));
    assert!(prompt.contains("Build Tag (tag, required)"));
    assert!(prompt.contains("dry_run (dry_run): true"));
    assert!(prompt.contains('…'));
    assert!(!prompt.contains("tail"));
    assert!(!prompt.contains("[Host Environment]"));
    assert!(!prompt.contains("0-token wakeups"));
    assert!(prompt.contains("3 to 5 word"));
    assert!(prompt.contains("Reply with ONLY the plain title text"));
}

#[tokio::test]
async fn apply_auto_generated_session_title_respects_provisional_and_manual_rename_guard() {
    let db = init_memory_db().await.expect("init memory db");
    let session = service::create_session(
        &db,
        None,
        "Workflow: Title Flow".to_string(),
        None,
    )
    .await
    .expect("create session");
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    let applied = service::apply_auto_generated_session_title(
        &db,
        Some(&sink_dyn),
        &session.id,
        "  \"Focus Review\"  ",
        Some("Workflow: Title Flow"),
    )
    .await
    .expect("apply generated title")
    .expect("title should be applied");
    assert_eq!(applied.title, "Focus Review");
    assert_eq!(
        service::get_session(&db, session.id.clone())
            .await
            .expect("reload session")
            .title,
        "Focus Review"
    );
    assert!(sink.events().iter().any(|(name, payload)| {
        name == "session-updated" && payload["title"] == json!("Focus Review")
    }));

    let skipped = service::apply_auto_generated_session_title(
        &db,
        Some(&sink_dyn),
        &session.id,
        "[Host Environment]",
        Some("Focus Review"),
    )
    .await
    .expect("internal title should be skipped cleanly");
    assert!(skipped.is_none());

    service::update_session_title(&db, session.id.clone(), "Manual Rename".to_string())
        .await
        .expect("manual rename");
    let events_before = sink.events().len();
    let guarded = service::apply_auto_generated_session_title(
        &db,
        Some(&sink_dyn),
        &session.id,
        "Generated Again",
        Some("Focus Review"),
    )
    .await
    .expect("guarded apply");
    assert!(guarded.is_none());
    assert_eq!(
        service::get_session(&db, session.id.clone())
            .await
            .expect("reload session")
            .title,
        "Manual Rename"
    );
    assert_eq!(sink.events().len(), events_before);

    let default_session =
        service::create_session(&db, None, "New chat".to_string(), None)
            .await
            .expect("create default session");
    let updated_default = service::apply_auto_generated_session_title(
        &db,
        Some(&sink_dyn),
        &default_session.id,
        "Fresh Title",
        None,
    )
    .await
    .expect("apply to default title")
    .expect("default title should update");
    assert_eq!(updated_default.title, "Fresh Title");
}

async fn seed_agent(db: &Db, name: &str, kind: &str) -> helix_core::models::AgentConnection {
    service::create_agent_connection_with_kind(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
        Some(kind.to_string()),
    )
    .await
    .expect("create agent connection")
}

#[tokio::test]
async fn workspace_start_workflow_derives_title_and_respects_explicit_title_and_existing_sessions() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDir::new("helix-workflow-run-title");
    let agent = seed_agent(&db, "Title Agent", "omp").await;
    let project = service::create_project(
        &db,
        "Title Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let caller = service::create_session(
        &db,
        Some(project.id.clone()),
        "Caller Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create caller session");
    let yaml = r#"apiVersion: helix.workflow/v1
id: title-flow
name: Title Flow
version: 1
mode: strict
inputs:
  goal:
    type: text
    label: Goal
    required: false
    primary: true
  tag:
    type: string
    label: Tag
    required: true
  dry_run:
    type: boolean
    label: Dry Run
    default: false
stages:
  - id: gate
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Gate
        prompt: "Review"
"#;
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save workflow");
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(caller.id.as_str()),
    };

    let derived_args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "projectId": project.id.clone(),
        "inputs": { "goal": "Review PR title flow", "tag": "t1" }
    });
    let derived = call_workspace_tool(&ctx, "app_start_workflow", derived_args.as_object().unwrap())
        .await
        .expect("auto-created launch with derived title");
    assert_eq!(derived["title"], json!("Title Flow: Review PR title flow"));
    let derived_session_id = derived["sessionId"].as_str().expect("sessionId");
    let derived_session = service::get_session(&db, derived_session_id.to_string())
        .await
        .expect("load derived session");
    assert_eq!(derived_session.title, "Title Flow: Review PR title flow");

    let explicit_args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "projectId": project.id.clone(),
        "title": "Manual Workflow Title",
        "inputs": { "goal": "Review PR title flow", "tag": "t2" }
    });
    let explicit = call_workspace_tool(&ctx, "app_start_workflow", explicit_args.as_object().unwrap())
        .await
        .expect("auto-created launch with explicit title");
    assert_eq!(explicit["title"], json!("Manual Workflow Title"));
    let explicit_session_id = explicit["sessionId"].as_str().expect("sessionId");
    let explicit_session = service::get_session(&db, explicit_session_id.to_string())
        .await
        .expect("load explicit session");
    assert_eq!(explicit_session.title, "Manual Workflow Title");

    let existing = service::create_session(
        &db,
        Some(project.id.clone()),
        "Existing Workflow Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create existing session");
    let existing_args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "sessionId": existing.id.clone(),
        "projectId": project.id.clone(),
        "inputs": { "goal": "Review PR title flow", "tag": "t3" }
    });
    let existing_result =
        call_workspace_tool(&ctx, "app_start_workflow", existing_args.as_object().unwrap())
            .await
            .expect("existing session launch");
    assert_eq!(existing_result["title"], json!("Existing Workflow Session"));
    let existing_after = service::get_session(&db, existing.id.clone())
        .await
        .expect("load existing session");
    assert_eq!(existing_after.title, "Existing Workflow Session");
}
