use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message as WsMessage;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{Db, init_memory_db};
use helix_core::models::{AgentConnection, Project, Session};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    resolve_remote_task_spec_binding, LocalWorkerExecutor, LoopSubstepPhase, LoopSubstepRequest,
    LoopSubstepRunner, RemoteHelixWorkerExecutor, RemotePeerOverride, WorkerExecContext,
    WorkerExecutor, WorkerExecutorLoopSubstepRunner,
};
use helix_core::teamwork::{
    create_team_preset, find_role_config, get_teamwork_run, get_teamwork_task,
    list_teamwork_notes, TeamPreset, TeamPresetInput, TeamRoleConfig, TeamworkRunConfig,
};
use helix_core::worker::RemoteTaskSpec;
use helix_core::worker_nodes::UpsertProjectNodeMappingInput;
use helix_core::workflows::{
    compile_workflow_plan, parse_workflow_node_config, parse_workflow_yaml,
    persist_compiled_workflow_plan, validate_and_resolve_inputs, CompiledWorkflowPlan,
    StartWorkflowRunInput, TemplateLoopContext, WorkflowFormat, WorkflowRecord,
    WorkflowSourceKind, WorkflowSummary,
};

// ---------------------------------------------------------------------------
// Temp dir + fixture helpers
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
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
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

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

fn model_catalog(
    option_id: &str,
    default: &str,
    choices: &[(&str, &str)],
) -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: option_id.to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: default.to_string(),
        options: choices
            .iter()
            .map(|(value, name)| choice(value, name))
            .collect(),
    }]
}

fn full_agent_catalog(
    option_id: &str,
    default_model: &str,
    model_choices: &[(&str, &str)],
) -> Vec<SessionConfigOption> {
    let mut options = model_catalog(option_id, default_model, model_choices);
    options.push(SessionConfigOption {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        category: Some("mode".to_string()),
        kind: "select".to_string(),
        current_value: "default".to_string(),
        options: vec![
            choice("default", "Default"),
            choice("auto", "Auto"),
            choice("run-mode", "Run Mode"),
        ],
    });
    options.push(SessionConfigOption {
        id: "thought_level".to_string(),
        name: "Thought level".to_string(),
        category: Some("thought_level".to_string()),
        kind: "select".to_string(),
        current_value: "medium".to_string(),
        options: vec![
            choice("low", "Low"),
            choice("medium", "Medium"),
            choice("high", "High"),
        ],
    });
    options.push(SessionConfigOption {
        id: "effort".to_string(),
        name: "Effort".to_string(),
        category: Some("effort".to_string()),
        kind: "select".to_string(),
        current_value: "medium".to_string(),
        options: vec![
            choice("low", "Low"),
            choice("medium", "Medium"),
            choice("high", "High"),
        ],
    });
    options.push(SessionConfigOption {
        id: "parent_only".to_string(),
        name: "Parent Only".to_string(),
        category: Some("parent_only".to_string()),
        kind: "select".to_string(),
        current_value: "kept".to_string(),
        options: vec![choice("kept", "Kept"), choice("dropped", "Dropped")],
    });
    options
}

fn dispatch_agent_catalog(
    default_model: &str,
    model_choices: &[(&str, &str)],
) -> Vec<SessionConfigOption> {
    full_agent_catalog("model", default_model, model_choices)
}

fn mode_only_catalog() -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        category: Some("mode".to_string()),
        kind: "select".to_string(),
        current_value: "default".to_string(),
        options: vec![choice("default", "Default"), choice("plan", "Plan")],
    }]
}

async fn seed_agent(db: &Db, name: &str) -> AgentConnection {
    service::create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create agent connection")
}

async fn seed_catalog(db: &Db, agent_id: &str, options: &[SessionConfigOption]) {
    let options_json = serde_json::to_string(options).expect("serialize catalog");
    query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, '[]', 0, 0, '', 'test-fingerprint', 1) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, fingerprint = excluded.fingerprint, fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(agent_id)
    .bind(&options_json)
    .execute(db)
    .await
    .expect("seed agent catalog");
}

fn parse_opts(raw: &str) -> BTreeMap<String, String> {
    serde_json::from_str(raw).expect("parse config options json")
}

fn workflow_record_from_yaml(yaml: &str) -> (WorkflowRecord, helix_core::workflows::WorkflowDefinition) {
    let parsed = parse_workflow_yaml(yaml).expect("parse workflow yaml");
    let def = parsed.definition.clone();
    let step_count = def.stages.iter().map(|s| s.steps.len()).sum();
    let record = WorkflowRecord {
        summary: WorkflowSummary {
            workflow_id: "wf-test".to_string(),
            slug: def.id.clone(),
            name: def.name.clone(),
            description: def.description.clone(),
            category: def.category.clone(),
            version: def.version,
            mode: def.mode,
            binding_policy: def.binding_policy,
            source_kind: WorkflowSourceKind::Workspace,
            format: WorkflowFormat::Yaml,
            is_read_only: false,
            project_id: None,
            file_path: None,
            relative_path: None,
            shadowed_by: None,
            has_uncommitted_changes: false,
            stage_count: def.stages.len(),
            step_count,
            agent_count: 0,
            check_count: 0,
            gate_count: 0,
            loop_count: 0,
            valid: true,
            diagnostics: Vec::new(),
            inputs: def.inputs.clone(),
            team: def.team.clone(),
            stages: Vec::new(),
            updated_at: None,
        },
        raw_content: yaml.to_string(),
        definition: Some(def.clone()),
    };
    (record, def)
}

async fn compile_yaml(
    db: &Db,
    session_id: &str,
    project_id: Option<&str>,
    yaml: &str,
    preset_id: Option<&str>,
    agent_connection_id: Option<&str>,
    config_options: Option<BTreeMap<String, String>>,
) -> Result<CompiledWorkflowPlan, String> {
    let (record, def) = workflow_record_from_yaml(yaml);
    let input = StartWorkflowRunInput {
        session_id: session_id.to_string(),
        workflow_id: record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: project_id.map(str::to_string),
        preset_id: preset_id.map(str::to_string),
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: agent_connection_id.map(str::to_string),
        config_options,
        binding_policy_override: None,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&def, &input.inputs, None)?;
    compile_workflow_plan(db, &record, &input, &resolved).await
}

async fn compile_and_persist(
    db: &Db,
    session_id: &str,
    project_id: &str,
    yaml: &str,
    preset_id: Option<&str>,
    agent_connection_id: Option<&str>,
    config_options: Option<BTreeMap<String, String>>,
) -> Result<
    (
        helix_core::teamwork::TeamworkRun,
        Vec<helix_core::teamwork::TeamworkTask>,
        CompiledWorkflowPlan,
    ),
    String,
> {
    let plan = compile_yaml(
        db,
        session_id,
        Some(project_id),
        yaml,
        preset_id,
        agent_connection_id,
        config_options,
    )
    .await?;
    let (run, tasks) = persist_compiled_workflow_plan(None, db, session_id, &plan).await?;
    Ok((run, tasks, plan))
}

fn run_team_cfg(run: &helix_core::teamwork::TeamworkRun) -> TeamworkRunConfig {
    serde_json::from_str(&run.config_json).expect("parse teamwork run config")
}

struct BindingFixture {
    db: Db,
    _tmp: TempDir,
    claude: AgentConnection,
    gemini: AgentConnection,
    unprobed: AgentConnection,
    no_model: AgentConnection,
    devin: AgentConnection,
    project: Project,
    session: Session,
    _preset: TeamPreset,
}

const CLAUDE_MODELS: &[(&str, &str)] = &[
    ("claude-opus-4-5", "Claude Opus 4.5"),
    ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
];
const GEMINI_MODELS: &[(&str, &str)] = &[
    ("gemini-2.5-pro", "Gemini 2.5 Pro"),
    ("gemini-2.5-flash", "Gemini 2.5 Flash"),
];

async fn seed_remote_worker_node(db: &Db) {
    let now = chrono::Utc::now().to_rfc3339();
    query(
        "INSERT INTO worker_nodes (id, name, kind, url, config_json, enabled, created_at, updated_at) VALUES (?, ?, 'remote_helix', '', '{}', 1, ?, ?)",
    )
    .bind("node-remote-1")
    .bind("Remote One")
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .expect("seed remote worker node");
}

async fn setup_binding_fixture() -> BindingFixture {
    let db = init_memory_db().await.expect("init memory db");
    seed_remote_worker_node(&db).await;
    let tmp = TempDir::new("helix-workflow-dispatch");

    let claude = seed_agent(&db, "Claude Code").await;
    seed_catalog(
        &db,
        &claude.id,
        &dispatch_agent_catalog("claude-sonnet-4-5", CLAUDE_MODELS),
    )
    .await;

    let gemini = seed_agent(&db, "Gemini CLI").await;
    seed_catalog(
        &db,
        &gemini.id,
        &dispatch_agent_catalog("gemini-2.5-flash", GEMINI_MODELS),
    )
    .await;

    let unprobed = seed_agent(&db, "Unprobed Agent").await;

    let no_model = seed_agent(&db, "Modes Only Agent").await;
    seed_catalog(&db, &no_model.id, &mode_only_catalog()).await;

    let devin = seed_agent(&db, "Devin Cloud").await;
    seed_catalog(
        &db,
        &devin.id,
        &model_catalog(
            "devinVersion",
            "devin-1.0",
            &[("devin-1.0", "Devin 1.0"), ("devin-1.5", "Devin 1.5")],
        ),
    )
    .await;

    // Two connections sharing the same exact name to exercise ambiguity errors.
    seed_agent(&db, "Dup Agent").await;
    seed_agent(&db, "Dup Agent").await;

    let project = service::create_project(
        &db,
        "Dispatch Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        Some(gemini.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Bindings Session".to_string(),
        Some(claude.id.clone()),
    )
    .await
    .expect("create session");

    let preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Review Squad".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![
                TeamRoleConfig {
                    role: "reviewer".to_string(),
                    label: "Reviewer".to_string(),
                    agent_connection_id: Some(claude.id.clone()),
                    agent_kind: None,
                    agent_name: None,
                    config_options: HashMap::from([
                        ("model".to_string(), "Claude Opus 4.5".to_string()),
                        ("thought_level".to_string(), "high".to_string()),
                        ("effort".to_string(), "low".to_string()),
                    ]),
                    instructions: "Review carefully.".to_string(),
                    enabled: true,
                    target_node_id: None,
                },
                TeamRoleConfig {
                    role: "implementer".to_string(),
                    label: "Implementer".to_string(),
                    agent_connection_id: Some(gemini.id.clone()),
                    agent_kind: None,
                    agent_name: None,
                    config_options: HashMap::from([
                        ("model".to_string(), "Gemini 2.5 Pro".to_string()),
                        ("effort".to_string(), "low".to_string()),
                    ]),
                    instructions: "Implement cleanly.".to_string(),
                    enabled: true,
                    target_node_id: None,
                },
            ],
            max_parallel_workers: 6,
            max_retries: 2,
            auto_run_plan: true,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create preset");

    BindingFixture {
        db,
        _tmp: tmp,
        claude,
        gemini,
        unprobed,
        no_model,
        devin,
        project,
        session,
        _preset: preset,
    }
}

// ---------------------------------------------------------------------------
// 1. Compiler precedence matrix (agent steps)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn compiler_agent_step_resolves_step_role_preset_and_run_precedence() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: agent-precedence
name: Agent Precedence
version: 1
mode: strict
team:
  preset: review-squad
roles:
  reviewer:
    agentConnectionId: Claude Code
    model: Claude Sonnet 4.5
    configOptions:
      thought_level: medium
      effort: high
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        model: Claude Opus 4.5
        configOptions:
          mode: auto
        prompt: "Review the diff"
"#;

    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Gemini 2.5 Flash".to_string());
    run_opts.insert("thought_level".to_string(), "low".to_string());
    run_opts.insert("effort".to_string(), "low".to_string());
    run_opts.insert("mode".to_string(), "run-mode".to_string());

    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        Some(&fx.gemini.id),
        Some(run_opts),
    )
    .await
    .expect("compile precedence workflow");

    assert_eq!(plan.tasks.len(), 1);
    let task = &plan.tasks[0];
    assert_eq!(task.task_key, "review");
    assert_eq!(task.assigned_role, "reviewer");
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    // Step model beats workflow-role model, preset model, and run default model.
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("claude-opus-4-5")
    );
    // Workflow role config options beat preset role and run defaults.
    assert_eq!(opts.get("thought_level").map(String::as_str), Some("medium"));
    assert_eq!(opts.get("effort").map(String::as_str), Some("high"));
    // Step config options beat run defaults.
    assert_eq!(opts.get("mode").map(String::as_str), Some("auto"));

    // Run config roles carry the role-level resolution (not step overrides) and preserve
    // preset thought/effort bindings while adding workflow-role overrides.
    let cfg = run_team_cfg_from_plan(&plan);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(reviewer.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    assert_eq!(
        reviewer.config_options.get("model").map(String::as_str),
        Some("claude-sonnet-4-5")
    );
    assert_eq!(
        reviewer.config_options.get("thought_level").map(String::as_str),
        Some("medium")
    );
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        reviewer.config_options.get("mode").map(String::as_str),
        Some("run-mode")
    );
}

fn run_team_cfg_from_plan(plan: &CompiledWorkflowPlan) -> TeamworkRunConfig {
    serde_json::from_str(&plan.run_config_json).expect("parse run config")
}

#[tokio::test]
async fn compiler_workflow_role_beats_preset_and_step_agent_inherits_role_model() {
    let fx = setup_binding_fixture().await;

    // 1) Workflow role agent/model beats the selected preset role and run defaults.
    let workflow_role_yaml = r#"apiVersion: helix.workflow/v1
id: role-beats-preset
name: Role Beats Preset
version: 1
mode: strict
team:
  preset: review-squad
roles:
  reviewer:
    agentConnectionId: Gemini CLI
    model: Gemini 2.5 Flash
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        prompt: "Review"
"#;
    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Gemini 2.5 Pro".to_string());
    run_opts.insert("thought_level".to_string(), "low".to_string());
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        workflow_role_yaml,
        None,
        None,
        Some(run_opts),
    )
    .await
    .expect("compile workflow-role override");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("gemini-2.5-flash")
    );
    // Preset reviewer thought_level=high still beats run thought_level=low.
    assert_eq!(opts.get("thought_level").map(String::as_str), Some("high"));
    // Preset reviewer effort=low preserved while merging.
    assert_eq!(opts.get("effort").map(String::as_str), Some("low"));

    // 2) Per-field resolution: step agent override inherits a workflow-role model that
    // is valid on the step's agent.
    let inherit_yaml = r#"apiVersion: helix.workflow/v1
id: step-agent-inherits-role-model
name: Step Agent Inherits Role Model
version: 1
mode: strict
roles:
  reviewer:
    model: Claude Opus 4.5
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        agentConnectionId: Claude Code
        prompt: "Review"
"#;
    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Gemini 2.5 Pro".to_string());
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        inherit_yaml,
        None,
        None,
        Some(run_opts),
    )
    .await
    .expect("compile step-agent inheritance");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("claude-opus-4-5")
    );

    // 3) A step agent override combined with a role model from another catalog fails
    // compilation clearly instead of silently launching the wrong model.
    let mismatched_yaml = r#"apiVersion: helix.workflow/v1
id: mismatched-agent-model
name: Mismatched Agent Model
version: 1
mode: strict
roles:
  reviewer:
    model: Claude Opus 4.5
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        agentConnectionId: Gemini CLI
        prompt: "Review"
"#;
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        mismatched_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("mismatched catalog combo must fail compile");
    assert!(err.contains("Workflow task 'review'"), "err={}", err);
    assert!(err.contains("Claude Opus 4.5"), "err={}", err);
    assert!(err.contains(&fx.gemini.id), "err={}", err);
    assert!(err.contains("not available on agent"), "err={}", err);
}

#[tokio::test]
async fn compiler_uuid_only_workflow_role_pin_propagates_to_agent_and_loop_bindings() {
    let fx = setup_binding_fixture().await;
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: uuid-only-role-pin
name: UUID Only Role Pin
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: {}
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        prompt: "Review"
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        evaluator:
          role: reviewer
          prompt: "Evaluate"
        optimizer:
          role: reviewer
          prompt: "Fix"
"#,
        fx.claude.id
    );
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile UUID-only workflow role pin");

    let agent_task = &plan.tasks[0];
    assert_eq!(agent_task.assigned_role, "reviewer");
    assert_eq!(
        agent_task.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    let loop_task = &plan.tasks[1];
    let node_cfg = parse_workflow_node_config(Some(loop_task.node_config_json.as_str()))
        .expect("parse loop node config");
    assert_eq!(
        node_cfg
            .evaluator
            .expect("resolved evaluator")
            .agent_connection_id
            .as_deref(),
        Some(fx.claude.id.as_str())
    );
    assert_eq!(
        node_cfg
            .optimizer
            .expect("resolved optimizer")
            .agent_connection_id
            .as_deref(),
        Some(fx.claude.id.as_str())
    );
    let reviewer_role = find_role_config(&plan.run_config.roles, "reviewer")
        .expect("reviewer role in compiled run config");
    assert_eq!(
        reviewer_role.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_preset_role_beats_run_defaults_and_team_defaults_beat_runtime() {
    let fx = setup_binding_fixture().await;

    // 1) Preset role agent/model beats run launch defaults (agent + configOptions.model).
    let preset_yaml = r#"apiVersion: helix.workflow/v1
id: preset-beats-run
name: Preset Beats Run
version: 1
mode: strict
team:
  preset: review-squad
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        prompt: "Review"
"#;
    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Gemini 2.5 Flash".to_string());
    run_opts.insert("thought_level".to_string(), "low".to_string());
    run_opts.insert("effort".to_string(), "high".to_string());
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        preset_yaml,
        None,
        Some(&fx.gemini.id),
        Some(run_opts),
    )
    .await
    .expect("compile preset beats run");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("claude-opus-4-5")
    );
    assert_eq!(opts.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(opts.get("effort").map(String::as_str), Some("low"));

    // 2) Team defaults beat runtime session/project defaults.
    let team_yaml = r#"apiVersion: helix.workflow/v1
id: team-beats-runtime
name: Team Beats Runtime
version: 1
mode: strict
team:
  defaultAgentConnectionId: Gemini CLI
  defaultModel: Gemini 2.5 Pro
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: coder
        prompt: "Implement"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        team_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile team defaults");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("gemini-2.5-pro")
    );
    // Synthesized `coder` role carries the same resolved binding into run config roles.
    let cfg = run_team_cfg_from_plan(&plan);
    let coder = find_role_config(&cfg.roles, "coder").expect("synthesized coder role");
    assert_eq!(coder.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    assert_eq!(
        coder.config_options.get("model").map(String::as_str),
        Some("gemini-2.5-pro")
    );

    // 3) Run launch defaults beat team defaults.
    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Claude Sonnet 4.5".to_string());
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        team_yaml,
        None,
        Some(&fx.claude.id),
        Some(run_opts),
    )
    .await
    .expect("compile run beats team");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("claude-sonnet-4-5")
    );

    // 4) Runtime session agent applies when nothing else is declared, and no explicit
    // model leaves the model key omitted so session/project/agent defaults apply.
    let runtime_yaml = r#"apiVersion: helix.workflow/v1
id: runtime-defaults
name: Runtime Defaults
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        runtime_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile runtime defaults");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    assert_eq!(task.config_options_json, "{}");
    assert!(!parse_opts(&task.config_options_json).contains_key("model"));

    let mut run_opts = BTreeMap::new();
    run_opts.insert("mode".to_string(), "run-mode".to_string());
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        runtime_yaml,
        None,
        None,
        Some(run_opts),
    )
    .await
    .expect("compile runtime defaults with run option");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(opts.get("mode").map(String::as_str), Some("run-mode"));
    assert!(!opts.contains_key("model"));

    // 5) Project default agent applies when the session has no agent bound.
    let project_default_session = service::create_session(
        &fx.db,
        Some(fx.project.id.clone()),
        "Project Default Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    query("UPDATE sessions SET agent_connection_id = NULL WHERE id = ?")
        .bind(&project_default_session.id)
        .execute(&fx.db)
        .await
        .expect("clear session agent");
    let plan = compile_yaml(
        &fx.db,
        &project_default_session.id,
        Some(&fx.project.id),
        runtime_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile project default");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.gemini.id.as_str())
    );
}

// ---------------------------------------------------------------------------
// 2. Model catalog canonicalization, fallback, and compile errors
// ---------------------------------------------------------------------------

#[tokio::test]
async fn compiler_canonicalizes_catalog_models_and_handles_unavailable_or_invalid_models() {
    let fx = setup_binding_fixture().await;

    // Friendly display name, case-insensitive value, and unique prefix canonicalization.
    for (raw_model, expected) in [
        ("Claude Opus 4.5", "claude-opus-4-5"),
        ("CLAUDE-SONNET-4-5", "claude-sonnet-4-5"),
        ("claude son", "claude-sonnet-4-5"),
    ] {
        let yaml = format!(
            r#"apiVersion: helix.workflow/v1
id: canonical-model
name: Canonical Model
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        agentConnectionId: {}
        model: {}
        prompt: "Review"
"#,
            fx.claude.id, raw_model
        );
        let plan = compile_yaml(
            &fx.db,
            &fx.session.id,
            Some(&fx.project.id),
            &yaml,
            None,
            None,
            None,
        )
        .await
        .unwrap_or_else(|e| panic!("compile '{}' failed: {}", raw_model, e));
        let opts = parse_opts(&plan.tasks[0].config_options_json);
        assert_eq!(
            opts.get("model").map(String::as_str),
            Some(expected),
            "raw model '{}' should canonicalize",
            raw_model
        );
    }

    // Catalog model option id other than `model` (e.g. devinVersion) receives the model
    // value under that catalog id, not under a duplicate `model` key.
    let devin_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: devin-model
name: Devin Model
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: {}
        model: Devin 1.5
        prompt: "Implement"
"#,
        fx.devin.id
    );
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &devin_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile devin model");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(
        opts.get("devinVersion").map(String::as_str),
        Some("devin-1.5")
    );
    assert!(!opts.contains_key("model"));
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.devin.id.as_str())
    );

    // Unprobed catalog under strict policy is a hard AGENT_CATALOG_UNAVAILABLE error.
    let unprobed_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: unprobed-model
name: Unprobed Model
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: {}
        model: raw-unprobed-model
        prompt: "Implement"
"#,
        fx.unprobed.id
    );
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &unprobed_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("strict unprobed model must fail compile");
    assert!(
        err.contains("no cached model catalog") && err.contains("bindingPolicy: fallback"),
        "err={}",
        err
    );

    // Fallback policy: raw explicit model is preserved and recorded as MODEL_UNVERIFIED.
    let unprobed_fallback_yaml = unprobed_yaml.replace(
        "mode: strict\n",
        "mode: strict\nbindingPolicy: fallback\n",
    );
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &unprobed_fallback_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile unprobed model with fallback");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("raw-unprobed-model")
    );
    assert!(plan
        .binding_warnings
        .iter()
        .any(|w| w.code == "MODEL_UNVERIFIED"));

    // Known invalid model fails compilation with valid catalog values listed.
    let invalid_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: invalid-model
name: Invalid Model
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        agentConnectionId: {}
        model: gpt-5
        prompt: "Review"
"#,
        fx.claude.id
    );
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &invalid_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("unknown model must fail compile");
    assert!(err.contains("Workflow task 'review'"), "err={}", err);
    assert!(err.contains("gpt-5"), "err={}", err);
    assert!(err.contains(&fx.claude.id), "err={}", err);
    assert!(err.contains("Valid models:"), "err={}", err);
    assert!(err.contains("claude-opus-4-5"), "err={}", err);

    // Known catalog without a model option fails compilation.
    let no_model_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: no-model-option
name: No Model Option
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: {}
        model: any-model
        prompt: "Implement"
"#,
        fx.no_model.id
    );
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &no_model_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("catalog without model option must fail compile");
    assert!(
        err.contains("does not expose a model configuration option"),
        "err={}",
        err
    );
    assert!(err.contains(&fx.no_model.id), "err={}", err);

    // Unknown agent reference fails compilation clearly.
    let unknown_agent_yaml = r#"apiVersion: helix.workflow/v1
id: unknown-agent
name: Unknown Agent
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: Missing Agent
        prompt: "Implement"
"#;
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        unknown_agent_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("unknown agent must fail compile");
    assert!(err.contains("Missing Agent"), "err={}", err);
    assert!(err.contains("was not found"), "err={}", err);

    // Ambiguous exact connection name fails compilation clearly.
    let ambiguous_yaml = r#"apiVersion: helix.workflow/v1
id: ambiguous-agent
name: Ambiguous Agent
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: Dup Agent
        prompt: "Implement"
"#;
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        ambiguous_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("ambiguous agent must fail compile");
    assert!(err.contains("Dup Agent"), "err={}", err);
    assert!(err.contains("matches multiple connections"), "err={}", err);
}

// ---------------------------------------------------------------------------
// 3. Loop evaluator / optimizer resolution and node config propagation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn compiler_loop_resolves_evaluator_optimizer_agent_model_and_options() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: loop-precedence
name: Loop Precedence
version: 1
mode: strict
team:
  preset: review-squad
  defaultModel: Gemini 2.5 Flash
roles:
  implementer:
    model: Gemini 2.5 Pro
    configOptions:
      thought_level: high
stages:
  - id: loop_stage
    name: Loop Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        configOptions:
          mode: auto
        evaluator:
          role: reviewer
          model: Claude Sonnet 4.5
          configOptions:
            thought_level: medium
          prompt: "Evaluate the work"
        optimizer:
          role: implementer
          model: Gemini 2.5 Flash
          prompt: "Fix the findings"
"#;
    let mut run_opts = BTreeMap::new();
    run_opts.insert("thought_level".to_string(), "low".to_string());
    run_opts.insert("effort".to_string(), "high".to_string());
    run_opts.insert("mode".to_string(), "run-mode".to_string());

    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        Some(run_opts),
    )
    .await
    .expect("compile loop precedence");

    let task = &plan.tasks[0];
    assert_eq!(task.task_key, "review_loop");
    assert_eq!(task.node_kind, "loop");
    assert_eq!(task.assigned_role, "reviewer");
    assert_eq!(task.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    let parent_opts = parse_opts(&task.config_options_json);
    assert_eq!(parent_opts.get("model").map(String::as_str), Some("claude-opus-4-5"));
    assert_eq!(parent_opts.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(parent_opts.get("effort").map(String::as_str), Some("low"));
    assert_eq!(parent_opts.get("mode").map(String::as_str), Some("auto"));

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse loop node config");
    let evaluator = node_cfg.evaluator.expect("resolved evaluator");
    assert_eq!(evaluator.role.as_deref(), Some("reviewer"));
    assert_eq!(evaluator.use_worktree, Some(false));
    assert_eq!(evaluator.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    assert_eq!(evaluator.config_options.get("model").map(String::as_str), Some("claude-sonnet-4-5"));
    assert_eq!(evaluator.config_options.get("thought_level").map(String::as_str), Some("medium"));
    assert_eq!(evaluator.config_options.get("effort").map(String::as_str), Some("low"));
    assert_eq!(evaluator.config_options.get("mode").map(String::as_str), Some("auto"));
    assert_eq!(evaluator.model.as_deref(), Some("claude-sonnet-4-5"));

    let optimizer = node_cfg.optimizer.expect("resolved optimizer");
    assert_eq!(optimizer.role.as_deref(), Some("implementer"));
    assert_eq!(optimizer.use_worktree, Some(true));
    assert_eq!(optimizer.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    assert_eq!(optimizer.config_options.get("model").map(String::as_str), Some("gemini-2.5-flash"));
    assert_eq!(optimizer.config_options.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(optimizer.config_options.get("effort").map(String::as_str), Some("low"));
    assert_eq!(optimizer.config_options.get("mode").map(String::as_str), Some("auto"));
    assert_eq!(optimizer.model.as_deref(), Some("gemini-2.5-flash"));

    // Persisted node_config_json carries the same resolved values.
    let raw: Value =
        serde_json::from_str(&task.node_config_json).expect("valid node config json");
    assert_eq!(
        raw["evaluator"]["agentConnectionId"],
        json!(fx.claude.id.clone())
    );
    assert_eq!(
        raw["evaluator"]["configOptions"]["model"],
        json!("claude-sonnet-4-5")
    );
    assert_eq!(raw["evaluator"]["model"], json!("claude-sonnet-4-5"));
    assert_eq!(
        raw["optimizer"]["agentConnectionId"],
        json!(fx.gemini.id.clone())
    );
    assert_eq!(
        raw["optimizer"]["configOptions"]["model"],
        json!("gemini-2.5-flash")
    );
    assert_eq!(raw["optimizer"]["model"], json!("gemini-2.5-flash"));

    // Run config roles resolve workflow-role > preset-role > run defaults.
    let cfg = run_team_cfg_from_plan(&plan);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(reviewer.agent_connection_id.as_deref(), Some(fx.claude.id.as_str()));
    assert_eq!(
        reviewer.config_options.get("model").map(String::as_str),
        Some("claude-opus-4-5")
    );
    let implementer = find_role_config(&cfg.roles, "implementer").expect("implementer role");
    assert_eq!(
        implementer.agent_connection_id.as_deref(),
        Some(fx.gemini.id.as_str())
    );
    assert_eq!(
        implementer.config_options.get("model").map(String::as_str),
        Some("gemini-2.5-pro")
    );
    assert_eq!(
        implementer.config_options.get("thought_level").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        implementer.config_options.get("effort").map(String::as_str),
        Some("low")
    );
}

#[tokio::test]
async fn compiler_loop_step_override_beats_roles_and_unavailable_catalog_preserves_raw() {
    let fx = setup_binding_fixture().await;

    // Step-level agent/model overrides beat preset roles for both loop actors.
    let step_override_yaml = r#"apiVersion: helix.workflow/v1
id: loop-step-override
name: Loop Step Override
version: 1
mode: strict
team:
  preset: review-squad
stages:
  - id: loop_stage
    name: Loop Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        agentConnectionId: Gemini CLI
        model: Gemini 2.5 Pro
        evaluator:
          role: reviewer
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        step_override_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile loop step override");
    let node_cfg = parse_workflow_node_config(Some(plan.tasks[0].node_config_json.as_str()))
        .expect("parse node config");
    let evaluator = node_cfg.evaluator.expect("evaluator");
    assert_eq!(evaluator.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    assert_eq!(
        evaluator.config_options.get("model").map(String::as_str),
        Some("gemini-2.5-pro")
    );
    // Role-level thought_level from preset reviewer survives the step agent/model override.
    assert_eq!(
        evaluator.config_options.get("thought_level").map(String::as_str),
        Some("high")
    );
    let optimizer = node_cfg.optimizer.expect("optimizer");
    assert_eq!(optimizer.agent_connection_id.as_deref(), Some(fx.gemini.id.as_str()));
    assert_eq!(
        optimizer.config_options.get("model").map(String::as_str),
        Some("gemini-2.5-pro")
    );
    assert_eq!(
        optimizer.config_options.get("effort").map(String::as_str),
        Some("low")
    );

    // Fallback preserves the raw explicit model in the resolved node config and spec model field.
    let unprobed_loop_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: loop-unprobed
name: Loop Unprobed
version: 1
mode: strict
bindingPolicy: fallback
stages:
  - id: loop_stage
    name: Loop Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        agentConnectionId: {}
        model: raw-loop-model
        evaluator:
          role: reviewer
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#,
        fx.unprobed.id
    );
    let strict_unprobed_loop = unprobed_loop_yaml.replace("bindingPolicy: fallback\n", "");
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &strict_unprobed_loop,
        None,
        None,
        None,
    )
    .await
    .expect_err("strict unprobed loop must fail compile");
    assert!(err.contains("Workflow task 'review_loop'"), "err={}", err);
    assert!(err.contains("no cached model catalog"), "err={}", err);

    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        &unprobed_loop_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile unprobed loop with fallback");
    let node_cfg = parse_workflow_node_config(Some(plan.tasks[0].node_config_json.as_str()))
        .expect("parse node config");
    let evaluator = node_cfg.evaluator.expect("evaluator");
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some(fx.unprobed.id.as_str())
    );
    assert_eq!(
        evaluator.config_options.get("model").map(String::as_str),
        Some("raw-loop-model")
    );
    assert_eq!(evaluator.model.as_deref(), Some("raw-loop-model"));
    let optimizer = node_cfg.optimizer.expect("optimizer");
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some(fx.unprobed.id.as_str())
    );
    assert_eq!(
        optimizer.config_options.get("model").map(String::as_str),
        Some("raw-loop-model")
    );
    assert_eq!(optimizer.model.as_deref(), Some("raw-loop-model"));
    assert!(plan
        .binding_warnings
        .iter()
        .any(|w| w.code == "MODEL_UNVERIFIED"));

    // Invalid explicit model on a loop evaluator fails compile with actor context.
    let invalid_loop_yaml = r#"apiVersion: helix.workflow/v1
id: loop-invalid-model
name: Loop Invalid Model
version: 1
mode: strict
team:
  preset: review-squad
stages:
  - id: loop_stage
    name: Loop Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        evaluator:
          role: reviewer
          model: gpt-5
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#;
    let err = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        invalid_loop_yaml,
        None,
        None,
        None,
    )
    .await
    .expect_err("loop evaluator unknown model must fail compile");
    assert!(err.contains("Workflow task 'review_loop' (evaluator)"), "err={}", err);
    assert!(err.contains("gpt-5"), "err={}", err);
    assert!(err.contains(&fx.claude.id), "err={}", err);
}

#[tokio::test]
async fn compiler_remote_target_refs_and_preset_roles_stay_opaque_without_local_lookup() {
    let fx = setup_binding_fixture().await;

    // Remote-targeted workflow role + step target with a remote-only agent id/model.
    let remote_step_yaml = r#"apiVersion: helix.workflow/v1
id: remote-step-opaque
name: Remote Step Opaque
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: remote-reviewer
    model: Remote Reviewer Opus
    configOptions:
      effort: high
stages:
  - id: review
    name: Review
    steps:
      - id: remote_review
        kind: agent
        title: Remote Review
        role: reviewer
        targetNodeId: node-remote-1
        prompt: "Review on the remote worker"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        remote_step_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("remote-targeted step must compile without local agent lookup");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some("remote-reviewer"));
    assert_eq!(task.target_node_id.as_deref(), Some("node-remote-1"));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(opts.get("model"), None);
    assert_eq!(opts.get("effort").map(String::as_str), Some("high"));
    let task_node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("remote task node config");
    assert_eq!(
        task_node_cfg.model.as_deref(),
        Some("Remote Reviewer Opus")
    );

    // Remote-targeted preset role: remote-only agent id and target node in the preset.
    let _remote_preset = create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Remote Compile Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Remote Reviewer".to_string(),
                agent_connection_id: Some("remote-agent-1".to_string()),
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::from([(
                    "model".to_string(),
                    "Remote Opus".to_string(),
                )]),
                instructions: String::new(),
                enabled: true,
                target_node_id: Some("node-remote-1".to_string()),
            }],
            max_parallel_workers: 3,
            max_retries: 10,
            auto_run_plan: false,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create remote compile preset");
    let remote_preset_yaml = r#"apiVersion: helix.workflow/v1
id: remote-preset-opaque
name: Remote Preset Opaque
version: 1
mode: strict
team:
  preset: remote-compile-preset
stages:
  - id: review
    name: Review
    steps:
      - id: remote_review
        kind: agent
        title: Remote Review
        role: reviewer
        prompt: "Review on the remote worker"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        remote_preset_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("remote-targeted preset role must compile without local agent lookup");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id.as_deref(), Some("remote-agent-1"));
    assert_eq!(task.target_node_id.as_deref(), Some("node-remote-1"));
    let opts = parse_opts(&task.config_options_json);
    assert_eq!(opts.get("model"), None);
    let task_node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("remote preset task node config");
    assert_eq!(task_node_cfg.model.as_deref(), Some("Remote Opus"));
}

#[tokio::test]
async fn compiler_remote_targets_never_inherit_local_runtime_default_agent() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-runtime-default
name: Remote Runtime Default
version: 1
mode: strict
roles:
  reviewer:
    configOptions:
      effort: high
stages:
  - id: remote_stage
    name: Remote
    steps:
      - id: remote_review
        kind: agent
        title: Remote Review
        role: reviewer
        targetNodeId: node-remote-1
        prompt: "Review on the remote worker"
  - id: local_stage
    name: Local
    steps:
      - id: local_work
        kind: agent
        title: Local Work
        role: implementer
        prompt: "Work locally"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile remote and local steps");
    let cfg = run_team_cfg_from_plan(&plan);

    // Remote-targeted step with no explicit agent/model must not inherit the local
    // session/project default agent (fx.claude); leaving it unset lets remote dispatch
    // fall back to the remote node mapping / worker default.
    let remote_task = &plan.tasks[0];
    assert_eq!(remote_task.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(
        remote_task.agent_connection_id, None,
        "remote target must not inherit local runtime default agent"
    );
    let remote_opts = parse_opts(&remote_task.config_options_json);
    assert_eq!(remote_opts.get("effort").map(String::as_str), Some("high"));
    assert_eq!(remote_opts.get("model"), None);

    // Remote-only role layer also must not inherit the local runtime default agent.
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(reviewer.agent_connection_id, None);
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert_eq!(reviewer.config_options.get("model"), None);

    // Local-targeted behavior is unchanged: it still resolves the session default agent.
    let local_task = &plan.tasks[1];
    assert_eq!(local_task.target_node_id, None);
    assert_eq!(
        local_task.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    let implementer = find_role_config(&cfg.roles, "implementer").expect("implementer role");
    assert_eq!(
        implementer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_shared_role_between_local_and_remote_steps_never_leaks_runtime_default() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: shared-role-local-remote
name: Shared Role Local Remote
version: 1
mode: strict
roles:
  reviewer:
    configOptions:
      effort: high
stages:
  - id: remote_stage
    name: Remote
    steps:
      - id: remote_review
        kind: agent
        title: Remote Review
        role: reviewer
        targetNodeId: node-remote-1
        prompt: "Review on the remote worker"
  - id: local_stage
    name: Local
    steps:
      - id: local_review
        kind: agent
        title: Local Review
        role: reviewer
        prompt: "Review locally"
"#;
    let (run, tasks, _plan) = compile_and_persist(
        &fx.db,
        &fx.session.id,
        &fx.project.id,
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile shared role local + remote steps");
    let cfg = run_team_cfg(&run);

    // Shared role-level config must not bake in the local runtime/session default agent:
    // remote dispatch checks the role agent before the remote mapping/node default.
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(
        reviewer.agent_connection_id, None,
        "shared role must not store the local runtime default agent"
    );
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    let remote_task = &tasks[0];
    assert_eq!(remote_task.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(
        remote_task.agent_connection_id, None,
        "remote task must not inherit the local runtime default agent"
    );
    let spec = resolve_remote_task_spec_binding(
        remote_task,
        Some(reviewer),
        Some("remote-mapped-agent"),
        Some("remote-node-default-agent"),
        &[],
        helix_core::workflows::WorkflowBindingPolicy::Strict,
    );
    assert_eq!(
        spec.agent_connection_id.as_deref(),
        Some("remote-mapped-agent"),
        "remote mapping must win once the shared role no longer carries a local default"
    );
    assert_eq!(
        spec.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    // Local actors still resolve the local runtime/session default at their own task layer.
    let local_task = &tasks[1];
    assert_eq!(local_task.target_node_id, None);
    assert_eq!(
        local_task.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_all_remote_loop_with_explicit_container_role_resolves_opaquely() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: all-remote-explicit-container-role
name: All Remote Explicit Container Role
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: remote-claude
    model: Remote Opus
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_fix
        kind: loop
        title: Review Fix
        role: reviewer
        maxIterations: 2
        evaluator:
          role: evaluator
          targetNodeId: node-remote-1
          prompt: "Evaluate remotely"
        optimizer:
          role: implementer
          targetNodeId: node-remote-1
          prompt: "Fix remotely"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("explicit container role of an all-remote loop must resolve opaquely");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");
    assert_eq!(task.assigned_role, "reviewer");
    assert_eq!(
        task.agent_connection_id.as_deref(),
        Some("remote-claude")
    );

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse loop node config");
    assert_eq!(node_cfg.model.as_deref(), Some("Remote Opus"));
    let evaluator = node_cfg.evaluator.expect("evaluator spec");
    assert_eq!(evaluator.role.as_deref(), Some("evaluator"));
    assert_eq!(evaluator.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(evaluator.agent_connection_id, None);
    let optimizer = node_cfg.optimizer.expect("optimizer spec");
    assert_eq!(optimizer.role.as_deref(), Some("implementer"));
    assert_eq!(optimizer.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(optimizer.agent_connection_id, None);

    let cfg = run_team_cfg_from_plan(&plan);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some("remote-claude")
    );
    assert_eq!(reviewer.config_options.get("model"), None);
}

#[tokio::test]
async fn compiler_remote_loop_container_with_mixed_and_local_actor_overrides_resolves_opaquely() {
    let fx = setup_binding_fixture().await;
    // The loop container itself targets a remote node, but only one actor (optimizer,
    // inheriting the container target) is remote while the evaluator explicitly targets
    // local. The explicit, distinct remote-only container role `reviewer` must resolve
    // opaquely like validation does; it must not fail local agent lookup.
    let mixed_yaml = r#"apiVersion: helix.workflow/v1
id: remote-container-mixed-actors
name: Remote Container Mixed Actors
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: remote-claude
    model: Remote Opus
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_fix
        kind: loop
        title: Review Fix
        role: reviewer
        targetNodeId: node-remote-1
        maxIterations: 2
        evaluator:
          role: evaluator
          targetNodeId: local
          prompt: "Evaluate locally"
        optimizer:
          role: implementer
          prompt: "Fix remotely"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        mixed_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("remote loop container with mixed local/remote actor overrides must compile");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");
    assert_eq!(task.assigned_role, "reviewer");
    assert_eq!(task.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(task.agent_connection_id.as_deref(), Some("remote-claude"));

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse mixed loop node config");
    assert_eq!(node_cfg.model.as_deref(), Some("Remote Opus"));
    let evaluator = node_cfg.evaluator.expect("evaluator spec");
    assert_eq!(evaluator.role.as_deref(), Some("evaluator"));
    assert_eq!(evaluator.target_node_id, None);
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    let optimizer = node_cfg.optimizer.expect("optimizer spec");
    assert_eq!(optimizer.role.as_deref(), Some("implementer"));
    assert_eq!(optimizer.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(optimizer.agent_connection_id, None);

    let cfg = run_team_cfg_from_plan(&plan);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some("remote-claude")
    );
    assert_eq!(reviewer.config_options.get("model"), None);

    // Both actors explicitly override to local under a remote-targeted loop container.
    // The container role still resolves opaquely; local actors resolve local defaults.
    let both_local_yaml = r#"apiVersion: helix.workflow/v1
id: remote-container-both-local-actors
name: Remote Container Both Local Actors
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: remote-claude
    model: Remote Opus
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_fix
        kind: loop
        title: Review Fix
        role: reviewer
        targetNodeId: node-remote-1
        maxIterations: 2
        evaluator:
          role: evaluator
          targetNodeId: local
          prompt: "Evaluate locally"
        optimizer:
          role: implementer
          targetNodeId: local
          prompt: "Fix locally"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        both_local_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("remote loop container with both actors local must compile");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");
    assert_eq!(task.assigned_role, "reviewer");
    assert_eq!(task.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(task.agent_connection_id.as_deref(), Some("remote-claude"));

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse both-local loop node config");
    let evaluator = node_cfg.evaluator.expect("evaluator spec");
    assert_eq!(evaluator.target_node_id, None);
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    let optimizer = node_cfg.optimizer.expect("optimizer spec");
    assert_eq!(optimizer.target_node_id, None);
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_evaluator_only_remote_target_does_not_resolve_remote_role_locally() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: evaluator-remote-only
name: Evaluator Remote Only
version: 1
mode: strict
roles:
  reviewer:
    agentConnectionId: remote-claude
    model: Remote Opus
    configOptions:
      effort: high
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_fix
        kind: loop
        title: Review Fix
        maxIterations: 2
        evaluator:
          role: reviewer
          targetNodeId: node-remote-1
          prompt: "Evaluate remotely"
        optimizer:
          role: implementer
          prompt: "Fix locally"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("evaluator-only remote target must not resolve the remote role locally");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");
    // Container role inherits the remote-only evaluator role, but the container is not
    // executed; it must not copy the remote role's agent onto the local task row.
    assert_eq!(task.agent_connection_id, None);

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse loop node config");
    let evaluator = node_cfg.evaluator.expect("evaluator spec");
    assert_eq!(evaluator.agent_connection_id.as_deref(), Some("remote-claude"));
    assert_eq!(evaluator.model.as_deref(), Some("Remote Opus"));
    assert_eq!(evaluator.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(evaluator.config_options.get("model"), None);
    assert_eq!(
        evaluator.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    let optimizer = node_cfg.optimizer.expect("optimizer spec");
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    assert_eq!(optimizer.target_node_id, None);

    let cfg = run_team_cfg_from_plan(&plan);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some("remote-claude")
    );
    assert_eq!(reviewer.config_options.get("model"), None);
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    let implementer = find_role_config(&cfg.roles, "implementer").expect("implementer role");
    assert_eq!(
        implementer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_optimizer_only_remote_target_does_not_resolve_remote_role_locally() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: optimizer-remote-only
name: Optimizer Remote Only
version: 1
mode: strict
roles:
  implementer:
    agentConnectionId: remote-gemini
    model: Remote Gemini
    configOptions:
      effort: low
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_fix
        kind: loop
        title: Review Fix
        maxIterations: 2
        evaluator:
          role: reviewer
          prompt: "Evaluate locally"
        optimizer:
          role: implementer
          targetNodeId: node-remote-1
          prompt: "Fix remotely"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("optimizer-only remote target must not resolve the remote role locally");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse loop node config");
    let evaluator = node_cfg.evaluator.expect("evaluator spec");
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    assert_eq!(evaluator.target_node_id, None);
    let optimizer = node_cfg.optimizer.expect("optimizer spec");
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some("remote-gemini")
    );
    assert_eq!(optimizer.model.as_deref(), Some("Remote Gemini"));
    assert_eq!(optimizer.target_node_id.as_deref(), Some("node-remote-1"));
    assert_eq!(optimizer.config_options.get("model"), None);
    assert_eq!(
        optimizer.config_options.get("effort").map(String::as_str),
        Some("low")
    );

    let cfg = run_team_cfg_from_plan(&plan);
    let implementer = find_role_config(&cfg.roles, "implementer").expect("implementer role");
    assert_eq!(
        implementer.agent_connection_id.as_deref(),
        Some("remote-gemini")
    );
    assert_eq!(implementer.config_options.get("model"), None);
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
}

#[tokio::test]
async fn compiler_loop_parent_binding_propagates_to_container_and_remote_actors() {
    let fx = setup_binding_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: loop-parent-compile
name: Loop Parent Compile
version: 1
mode: strict
stages:
  - id: quality
    name: Quality
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        role: reviewer
        targetNodeId: node-remote-1
        agentConnectionId: remote-loop-agent
        model: Remote Loop Model
        configOptions:
          effort: high
          parent_only: kept
        maxIterations: 2
        evaluator:
          role: reviewer
          prompt: "Evaluate"
        optimizer:
          role: implementer
          prompt: "Fix"
"#;
    let plan = compile_yaml(
        &fx.db,
        &fx.session.id,
        Some(&fx.project.id),
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("loop parent remote binding must compile opaquely");
    let task = &plan.tasks[0];
    assert_eq!(task.node_kind, "loop");
    assert_eq!(task.agent_connection_id.as_deref(), Some("remote-loop-agent"));
    assert_eq!(task.target_node_id.as_deref(), Some("node-remote-1"));
    let parent_opts = parse_opts(&task.config_options_json);
    assert_eq!(parent_opts.get("model"), None);
    assert_eq!(parent_opts.get("effort").map(String::as_str), Some("high"));
    assert_eq!(
        parent_opts.get("parent_only").map(String::as_str),
        Some("kept")
    );

    let node_cfg = parse_workflow_node_config(Some(task.node_config_json.as_str()))
        .expect("parse loop node config");
    assert_eq!(node_cfg.model.as_deref(), Some("Remote Loop Model"));
    for (label, actor) in [
        ("evaluator", node_cfg.evaluator.expect("evaluator")),
        ("optimizer", node_cfg.optimizer.expect("optimizer")),
    ] {
        assert_eq!(
            actor.agent_connection_id.as_deref(),
            Some("remote-loop-agent"),
            "{label} must inherit parent agent opaquely"
        );
        assert_eq!(
            actor.model.as_deref(),
            Some("Remote Loop Model"),
            "{label} must inherit parent model raw"
        );
        assert_eq!(
            actor.target_node_id.as_deref(),
            Some("node-remote-1"),
            "{label} must inherit parent target"
        );
        assert_eq!(
            actor.config_options.get("model"),
            None,
            "{label} configOptions keep model out of configOptions"
        );
        assert_eq!(
            actor.config_options.get("effort").map(String::as_str),
            Some("high")
        );
        assert_eq!(
            actor.config_options.get("parent_only").map(String::as_str),
            Some("kept")
        );
    }
}

// ---------------------------------------------------------------------------
// 4. Executor dispatch proof: local worker, loop substep, remote task spec
// ---------------------------------------------------------------------------

struct MockAgentState {
    options: Vec<SessionConfigOption>,
    set_config_calls: StdMutex<Vec<(String, String, String)>>,
    reject_config_ids: StdMutex<Vec<String>>,
    prompt_count: AtomicUsize,
}

impl MockAgentState {
    fn new(options: Vec<SessionConfigOption>) -> Arc<Self> {
        Arc::new(Self {
            options,
            set_config_calls: StdMutex::new(Vec::new()),
            reject_config_ids: StdMutex::new(Vec::new()),
            prompt_count: AtomicUsize::new(0),
        })
    }

    fn calls(&self) -> Vec<(String, String, String)> {
        self.set_config_calls.lock().unwrap().clone()
    }

    fn reject_config(&self, config_id: &str) {
        self.reject_config_ids
            .lock()
            .unwrap()
            .push(config_id.to_string());
    }
}

struct MockAcpAgent {
    url: String,
}

async fn send_ws(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    value: Value,
) {
    let _ = ws.send(WsMessage::Text(value.to_string().into())).await;
}

async fn start_mock_acp_agent(state: Arc<MockAgentState>) -> MockAcpAgent {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock acp listener");
    let addr = listener.local_addr().expect("mock acp addr");
    let state_loop = Arc::clone(&state);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = Arc::clone(&state_loop);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut current_options = state.options.clone();
                while let Some(Ok(msg)) = ws.next().await {
                    let WsMessage::Text(text) = msg else { continue };
                    let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    let method = req
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let id = req.get("id").cloned();
                    match method.as_str() {
                        "initialize" => {
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": {
                                            "protocolVersion": 1,
                                            "agentInfo": { "name": "mock-dispatch", "version": "1.0" },
                                            "agentCapabilities": {
                                                "loadSession": true,
                                                "sessionCapabilities": { "resume": {}, "load": {}, "list": {} },
                                                "promptCapabilities": { "image": true }
                                            }
                                        }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/new" => {
                            current_options = state.options.clone();
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": {
                                            "sessionId": format!("mock-acp-{}", uuid::Uuid::new_v4()),
                                            "configOptions": current_options,
                                            "availableCommands": []
                                        }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/resume" | "session/load" => {
                            current_options = state.options.clone();
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("mock-acp-resumed")
                                .to_string();
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": {
                                            "sessionId": sid,
                                            "configOptions": current_options,
                                            "availableCommands": []
                                        }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/set_config_option" => {
                            let params = req.get("params").cloned().unwrap_or(Value::Null);
                            let sid = params
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let cfg = params
                                .get("configId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let val = params
                                .get("value")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            state
                                .set_config_calls
                                .lock()
                                .unwrap()
                                .push((sid, cfg.clone(), val.clone()));
                            let rejected = state
                                .reject_config_ids
                                .lock()
                                .unwrap()
                                .iter()
                                .any(|id| id == &cfg);
                            if rejected {
                                if let Some(id_val) = id {
                                    send_ws(
                                        &mut ws,
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id_val,
                                            "error": {
                                                "code": -32603,
                                                "message": format!("config option '{}' rejected by mock agent", cfg)
                                            }
                                        }),
                                    )
                                    .await;
                                }
                                continue;
                            }
                            for opt in &mut current_options {
                                if opt.id == cfg {
                                    opt.current_value = val.clone();
                                }
                            }
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": { "configOptions": current_options }
                                    }),
                                )
                                .await;
                            }
                        }
                        "session/prompt" => {
                            state.prompt_count.fetch_add(1, Ordering::SeqCst);
                            let sid = req
                                .pointer("/params/sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("mock-acp")
                                .to_string();
                            send_ws(
                                &mut ws,
                                json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": sid,
                                        "update": {
                                            "sessionUpdate": "agent_message_chunk",
                                            "content": { "type": "text", "text": "ok" }
                                        }
                                    }
                                }),
                            )
                            .await;
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "result": { "stopReason": "end_turn" }
                                    }),
                                )
                                .await;
                            }
                        }
                        _ => {
                            if let Some(id_val) = id {
                                send_ws(
                                    &mut ws,
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id_val,
                                        "error": { "code": -32601, "message": format!("Unsupported method: {}", method) }
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                }
            });
        }
    });
    MockAcpAgent {
        url: format!("ws://{}/acp", addr),
    }
}

async fn create_mock_agent(
    db: &Db,
    state: &MockAgentState,
    mock: &MockAcpAgent,
    name: &str,
) -> AgentConnection {
    let agent = service::create_agent_connection(
        db,
        name.to_string(),
        "websocket".to_string(),
        json!({ "url": mock.url }).to_string(),
        None,
    )
    .await
    .expect("create websocket agent");
    seed_catalog(db, &agent.id, &state.options).await;
    agent
}

fn ephemeral_acp_manager() -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )))
}

async fn register_probed_catalog(
    acp: &AcpSessionManager,
    agent_id: &str,
    options: &[SessionConfigOption],
) {
    acp.probed_options
        .lock()
        .await
        .insert(agent_id.to_string(), options.to_vec());
}

async fn setup_dispatch_pair(
    prefix: &str,
) -> (
    Db,
    TempDir,
    AgentConnection,
    AgentConnection,
    Project,
    Session,
    Arc<MockAgentState>,
    Arc<MockAgentState>,
    Arc<AcpSessionManager>,
) {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDir::new(prefix);

    let catalog_a = full_agent_catalog(
        "model",
        "a-default",
        &[("a-default", "Model A Default"), ("a-opus", "Model A Opus")],
    );
    let catalog_b = full_agent_catalog(
        "model",
        "b-default",
        &[
            ("b-default", "Model B Default"),
            ("b-opus", "Model B Opus"),
            ("b-pro", "Model B Pro"),
            ("b-flash", "Model B Flash"),
        ],
    );

    let state_a = MockAgentState::new(catalog_a.clone());
    let state_b = MockAgentState::new(catalog_b.clone());
    let mock_a = start_mock_acp_agent(Arc::clone(&state_a)).await;
    let mock_b = start_mock_acp_agent(Arc::clone(&state_b)).await;

    let agent_a = create_mock_agent(&db, &state_a, &mock_a, "Mock Agent A").await;
    let agent_b = create_mock_agent(&db, &state_b, &mock_b, "Mock Agent B").await;

    let project = service::create_project(
        &db,
        "Dispatch Executor Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        Some(agent_a.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Dispatch Executor Session".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");

    let acp = ephemeral_acp_manager();
    register_probed_catalog(&acp, &agent_a.id, &catalog_a).await;
    register_probed_catalog(&acp, &agent_b.id, &catalog_b).await;

    (
        db,
        tmp,
        agent_a,
        agent_b,
        project,
        session,
        state_a,
        state_b,
        acp,
    )
}

#[tokio::test]
async fn local_worker_executor_launches_child_session_with_resolved_agent_and_model() {
    let (db, _tmp, agent_a, agent_b, project, session, state_a, state_b, acp) =
        setup_dispatch_pair("helix-local-dispatch").await;

    let yaml = r#"apiVersion: helix.workflow/v1
id: local-dispatch
name: Local Dispatch
version: 1
mode: strict
team:
  maxRetries: 0
roles:
  implementer:
    agentConnectionId: Mock Agent B
    model: Model B Opus
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement the change"
"#;
    let (run, tasks, plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile + persist local dispatch");

    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("b-opus")
    );
    // Persisted teamwork_tasks row carries the exact same resolved agent + model config.
    assert_eq!(
        tasks[0].agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    assert_eq!(
        parse_opts(&tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("b-opus")
    );

    let task = tasks[0].clone();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(&db)
        .await
        .expect("mark task in_progress");
    let task = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let run = get_teamwork_run(&db, &run.id).await.expect("reload run");
    let cfg = run_team_cfg(&run);

    let outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: Arc::clone(&acp),
            run,
            cfg,
            task,
        })
        .await;
    assert_eq!(outcome.status, "failed", "worker exits without an MCP report");

    let task_after = get_teamwork_task(&db, &outcome.task_id)
        .await
        .expect("reload task after execute");
    let child_session_id = task_after
        .worker_session_id
        .clone()
        .expect("worker_session_id persisted");
    let child = service::get_session(&db, child_session_id.clone())
        .await
        .expect("load child session");
    assert_eq!(
        child.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str()),
        "child session must launch on the resolved agent"
    );
    assert_ne!(child.agent_connection_id.as_deref(), Some(agent_a.id.as_str()));
    assert_eq!(child.resolved_model.as_deref(), Some("b-opus"));
    let overrides: HashMap<String, String> =
        serde_json::from_str(&child.config_overrides).unwrap_or_default();
    assert_eq!(
        overrides.get("model").map(String::as_str),
        Some("b-opus"),
        "canonical model must be persisted as a session override"
    );

    let calls_b: Vec<(String, String)> = state_b
        .calls()
        .into_iter()
        .filter(|(sid, _, _)| sid.starts_with("mock-acp-"))
        .map(|(_, k, v)| (k, v))
        .collect();
    assert!(
        calls_b
            .iter()
            .any(|(k, v)| k == "model" && v == "b-opus"),
        "mock agent B must receive the canonical model, got: {:?}",
        calls_b
    );
    assert!(
        state_a.calls().is_empty(),
        "mock agent A must not receive any config calls: {:?}",
        state_a.calls()
    );
    assert_eq!(state_a.prompt_count.load(Ordering::SeqCst), 0);
    assert!(state_b.prompt_count.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn local_worker_executor_records_config_apply_failure_under_strict_and_fallback() {
    let (db, _tmp, _agent_a, agent_b, project, session, _state_a, state_b, acp) =
        setup_dispatch_pair("helix-local-apply-failure").await;
    state_b.reject_config("model");

    let strict_yaml = r#"apiVersion: helix.workflow/v1
id: local-apply-failure-strict
name: Local Apply Failure Strict
version: 1
mode: strict
team:
  maxRetries: 0
roles:
  implementer:
    agentConnectionId: Mock Agent B
    model: Model B Opus
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement the change"
"#;
    let (run, tasks, _plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        strict_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile strict apply-failure workflow");
    let task = tasks[0].clone();
    assert_eq!(task.agent_connection_id.as_deref(), Some(agent_b.id.as_str()));
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(&db)
        .await
        .expect("mark strict task in_progress");
    let task = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let run = get_teamwork_run(&db, &run.id).await.expect("reload run");
    let cfg = run_team_cfg(&run);
    assert_eq!(cfg.binding_policy.as_deref(), Some("strict"));

    let outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: Arc::clone(&acp),
            run: run.clone(),
            cfg,
            task: task.clone(),
        })
        .await;
    assert_eq!(outcome.status, "failed");
    let strict_err = outcome.error.clone().expect("strict apply failure error");
    assert!(
        strict_err.contains("MODEL_APPLY_FAILED"),
        "err={}",
        strict_err
    );
    assert!(strict_err.contains("model=b-opus"), "err={}", strict_err);

    let task_after = get_teamwork_task(&db, &task.id).await.expect("reload task");
    assert_eq!(task_after.status, "failed");
    let task_error = task_after.rework_feedback.as_deref().unwrap_or("");
    assert!(
        task_error.contains("MODEL_APPLY_FAILED"),
        "task error={}",
        task_error
    );
    let node_cfg: Value =
        serde_json::from_str(task_after.node_config_json.as_deref().unwrap_or("{}"))
            .expect("parse node config json");
    assert_eq!(
        node_cfg["bindingApplyWarnings"][0]["code"],
        json!("MODEL_APPLY_FAILED")
    );
    let notes = list_teamwork_notes(&db, &run.id).await.expect("list notes");
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains("MODEL_APPLY_FAILED") && n.task_id.as_deref() == Some(task.id.as_str())),
        "notes={:?}",
        notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
    assert_eq!(
        state_b.prompt_count.load(Ordering::SeqCst),
        0,
        "strict apply failure must stop before prompting"
    );

    // Fallback workflow: apply failure becomes a warning/run note and execution continues.
    let fallback_yaml = strict_yaml
        .replace("id: local-apply-failure-strict", "id: local-apply-failure-fallback")
        .replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n");
    let (fb_run, fb_tasks, _fb_plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        &fallback_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile fallback apply-failure workflow");
    let fb_task = fb_tasks[0].clone();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&fb_task.id)
        .execute(&db)
        .await
        .expect("mark fallback task in_progress");
    let fb_task = get_teamwork_task(&db, &fb_task.id).await.expect("reload task");
    let fb_run = get_teamwork_run(&db, &fb_run.id).await.expect("reload run");
    let fb_cfg = run_team_cfg(&fb_run);
    assert_eq!(fb_cfg.binding_policy.as_deref(), Some("fallback"));

    let fb_outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: Arc::clone(&acp),
            run: fb_run.clone(),
            cfg: fb_cfg,
            task: fb_task.clone(),
        })
        .await;
    let fb_error = fb_outcome.error.clone().unwrap_or_default();
    assert!(
        !fb_error.contains("MODEL_APPLY_FAILED"),
        "fallback must continue past apply failure, err={}",
        fb_error
    );
    assert!(
        state_b.prompt_count.load(Ordering::SeqCst) >= 1,
        "fallback task must still run after apply warning"
    );
    let fb_task_after = get_teamwork_task(&db, &fb_task.id).await.expect("reload task");
    let fb_rework = fb_task_after.rework_feedback.as_deref().unwrap_or("");
    assert!(
        !fb_rework.contains("MODEL_APPLY_FAILED"),
        "fallback task error must not be apply failure: {}",
        fb_rework
    );
    let fb_notes = list_teamwork_notes(&db, &fb_run.id).await.expect("list notes");
    assert!(
        fb_notes.iter().any(|n| {
            n.content.contains("MODEL_APPLY_FAILED")
                && n.content.contains("b-opus")
                && n.task_id.as_deref() == Some(fb_task.id.as_str())
        }),
        "notes={:?}",
        fb_notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn local_worker_executor_labels_non_model_apply_failure_as_config_option_code() {
    let (db, _tmp, _agent_a, agent_b, project, session, _state_a, state_b, acp) =
        setup_dispatch_pair("helix-local-config-apply-failure").await;
    state_b.reject_config("thought_level");

    let strict_yaml = r#"apiVersion: helix.workflow/v1
id: local-config-apply-failure-strict
name: Local Config Apply Failure Strict
version: 1
mode: strict
team:
  maxRetries: 0
roles:
  implementer:
    agentConnectionId: Mock Agent B
    model: Model B Opus
    configOptions:
      thought_level: high
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement the change"
"#;
    let (run, tasks, _plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        strict_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile strict config apply-failure workflow");
    let task = tasks[0].clone();
    assert_eq!(task.agent_connection_id.as_deref(), Some(agent_b.id.as_str()));
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(&db)
        .await
        .expect("mark strict task in_progress");
    let task = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let run = get_teamwork_run(&db, &run.id).await.expect("reload run");
    let cfg = run_team_cfg(&run);

    let outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: Arc::clone(&acp),
            run: run.clone(),
            cfg,
            task: task.clone(),
        })
        .await;
    assert_eq!(outcome.status, "failed");
    let strict_err = outcome.error.clone().expect("strict apply failure error");
    assert!(
        strict_err.contains("CONFIG_OPTION_APPLY_FAILED"),
        "err={}",
        strict_err
    );
    assert!(
        !strict_err.contains("MODEL_APPLY_FAILED"),
        "non-model failure must not be labeled a model failure: err={}",
        strict_err
    );
    assert!(strict_err.contains("thought_level=high"), "err={}", strict_err);
    let strict_notes = list_teamwork_notes(&db, &run.id).await.expect("list notes");
    assert!(
        strict_notes.iter().any(|n| n.content.contains("CONFIG_OPTION_APPLY_FAILED")),
        "notes={:?}",
        strict_notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
    assert!(
        strict_notes.iter().all(|n| !n.content.contains("MODEL_APPLY_FAILED")),
        "notes must never mislabel the failure: {:?}",
        strict_notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
    assert_eq!(
        state_b.prompt_count.load(Ordering::SeqCst),
        0,
        "strict apply failure must stop before prompting"
    );

    // Fallback: non-model apply rejection becomes a distinct warning with the
    // task-continued-with-agent-default note and execution continues.
    let fallback_yaml = strict_yaml
        .replace(
            "id: local-config-apply-failure-strict",
            "id: local-config-apply-failure-fallback",
        )
        .replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n");
    let (fb_run, fb_tasks, _fb_plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        &fallback_yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile fallback config apply-failure workflow");
    let fb_task = fb_tasks[0].clone();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&fb_task.id)
        .execute(&db)
        .await
        .expect("mark fallback task in_progress");
    let fb_task = get_teamwork_task(&db, &fb_task.id).await.expect("reload task");
    let fb_run = get_teamwork_run(&db, &fb_run.id).await.expect("reload run");
    let fb_cfg = run_team_cfg(&fb_run);

    let fb_outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: Arc::clone(&acp),
            run: fb_run.clone(),
            cfg: fb_cfg,
            task: fb_task.clone(),
        })
        .await;
    let fb_error = fb_outcome.error.clone().unwrap_or_default();
    assert!(!fb_error.contains("MODEL_APPLY_FAILED"), "err={}", fb_error);
    assert!(
        state_b.prompt_count.load(Ordering::SeqCst) >= 1,
        "fallback task must continue after a non-model apply warning"
    );
    let fb_notes = list_teamwork_notes(&db, &fb_run.id).await.expect("list notes");
    let config_note = fb_notes
        .iter()
        .find(|n| n.content.contains("CONFIG_OPTION_APPLY_FAILED"))
        .expect("CONFIG_OPTION_APPLY_FAILED note");
    assert!(
        config_note.content.contains("thought_level=high")
            && config_note.content.contains("task continued with the agent default"),
        "note={}",
        config_note.content
    );
    assert!(
        fb_notes.iter().all(|n| !n.content.contains("MODEL_APPLY_FAILED")),
        "notes={:?}",
        fb_notes.iter().map(|n| n.content.as_str()).collect::<Vec<_>>()
    );
    let fb_task_after = get_teamwork_task(&db, &fb_task.id).await.expect("reload task");
    let node_cfg: Value =
        serde_json::from_str(fb_task_after.node_config_json.as_deref().unwrap_or("{}"))
            .expect("parse node config json");
    assert_eq!(
        node_cfg["bindingApplyWarnings"][0]["code"],
        json!("CONFIG_OPTION_APPLY_FAILED")
    );
}

#[tokio::test]
async fn local_worker_executor_records_connect_failure_as_model_apply_failed() {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDir::new("helix-local-connect-failure");
    let broken = service::create_agent_connection_with_kind(
        &db,
        "Broken Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "helix-missing-acp-binary-xyz", "args": [] }).to_string(),
        None,
        Some("omp".to_string()),
    )
    .await
    .expect("create broken agent");
    let project = service::create_project(
        &db,
        "Connect Failure Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Connect Failure Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let yaml = r#"apiVersion: helix.workflow/v1
id: local-connect-failure
name: Local Connect Failure
version: 1
mode: strict
team:
  maxRetries: 0
roles:
  implementer:
    agentConnectionId: Broken Agent
    configOptions:
      thought_level: high
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement the change"
"#;
    let (run, tasks, _plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile connect-failure workflow");
    let task = tasks[0].clone();
    assert_eq!(task.agent_connection_id.as_deref(), Some(broken.id.as_str()));
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(&db)
        .await
        .expect("mark task in_progress");
    let task = get_teamwork_task(&db, &task.id).await.expect("reload task");
    let run = get_teamwork_run(&db, &run.id).await.expect("reload run");
    let cfg = run_team_cfg(&run);
    let acp = ephemeral_acp_manager();
    let outcome = LocalWorkerExecutor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp,
            run,
            cfg,
            task,
        })
        .await;
    assert_eq!(outcome.status, "failed");
    let err = outcome.error.expect("strict connect failure error");
    assert!(err.contains("MODEL_APPLY_FAILED"), "err={}", err);
    assert!(err.contains("ACP session connect"), "err={}", err);
    assert!(
        !err.contains("config option 'sessionConnect'"),
        "connect failure must not be reported as a config option: err={}",
        err
    );
}

fn loop_context(iteration: u32, max_iterations: u32) -> TemplateLoopContext {
    TemplateLoopContext {
        iteration,
        max_iterations,
        last_evaluator_outputs: BTreeMap::new(),
        last_post_fix_check: BTreeMap::new(),
        previous_findings: Vec::new(),
        previous_check_stderr: String::new(),
        last_check_exit_code: None,
    }
}

#[tokio::test]
async fn loop_substep_runner_preserves_parent_options_and_propagates_spec_agent_and_model() {
    let (db, _tmp, agent_a, agent_b, project, session, state_a, state_b, acp) =
        setup_dispatch_pair("helix-loop-substep-dispatch").await;

    let yaml = r#"apiVersion: helix.workflow/v1
id: loop-dispatch
name: Loop Dispatch
version: 1
mode: strict
team:
  maxRetries: 0
roles:
  reviewer:
    agentConnectionId: Mock Agent A
    model: Model A Opus
    configOptions:
      thought_level: high
  implementer:
    agentConnectionId: Mock Agent B
    model: Model B Pro
stages:
  - id: review_stage
    name: Review Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        configOptions:
          mode: auto
          effort: medium
          parent_only: kept
        evaluator:
          role: reviewer
          prompt: "Evaluate the work"
        optimizer:
          role: implementer
          model: Model B Flash
          prompt: "Fix the findings"
"#;
    let (run, tasks, plan) = compile_and_persist(
        &db,
        &session.id,
        &project.id,
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile + persist loop dispatch");

    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(agent_a.id.as_str())
    );
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("a-opus")
    );
    assert_eq!(
        tasks[0].agent_connection_id.as_deref(),
        Some(agent_a.id.as_str())
    );
    assert_eq!(
        parse_opts(&tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("a-opus")
    );
    let parent = tasks[0].clone();
    let run = get_teamwork_run(&db, &run.id).await.expect("reload run");
    let cfg = run_team_cfg(&run);

    // Simulate a stale parent loop-task model. Parent step-layer options (including
    // `parent_only`) are resolved into each substep spec by the compiler; the parent
    // task's merged role-level options must not leak into a different substep role.
    let mut parent_opts = parse_opts(&parent.config_options_json);
    assert_eq!(
        parent_opts.get("model").map(String::as_str),
        Some("a-opus")
    );
    assert_eq!(
        parent_opts.get("parent_only").map(String::as_str),
        Some("kept")
    );
    parent_opts.insert("model".to_string(), "a-sonnet".to_string());
    query("UPDATE teamwork_tasks SET config_options_json = ? WHERE id = ?")
        .bind(serde_json::to_string(&parent_opts).expect("serialize parent options"))
        .bind(&parent.id)
        .execute(&db)
        .await
        .expect("update parent options");
    let parent = get_teamwork_task(&db, &parent.id)
        .await
        .expect("reload parent task");

    let node_cfg = parse_workflow_node_config(parent.node_config_json.as_deref())
        .expect("parse loop node config");
    let evaluator_spec = node_cfg.evaluator.clone().expect("evaluator spec");
    let optimizer_spec = node_cfg.optimizer.clone().expect("optimizer spec");
    assert_eq!(
        evaluator_spec.agent_connection_id.as_deref(),
        Some(agent_a.id.as_str())
    );
    assert_eq!(
        evaluator_spec.config_options.get("model").map(String::as_str),
        Some("a-opus")
    );
    assert_eq!(
        optimizer_spec.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    assert_eq!(
        optimizer_spec.config_options.get("model").map(String::as_str),
        Some("b-flash")
    );

    let runner = WorkerExecutorLoopSubstepRunner::new(None, db.clone(), Arc::clone(&acp));

    // ---- Optimizer substep: different role than parent, explicit spec model wins ----
    let opt_res = runner
        .run_substep(LoopSubstepRequest {
            run: run.clone(),
            cfg: cfg.clone(),
            parent_task: parent.clone(),
            phase: LoopSubstepPhase::Optimizer,
            iteration: 1,
            max_iterations: 2,
            spec: optimizer_spec,
            interpolated_prompt: "Fix the findings".to_string(),
            loop_context: loop_context(1, 2),
            working_dir: None,
            output_schema_json: None,
            use_worktree: false,
            worktree_branch: None,
        })
        .await
        .expect("optimizer substep");
    let opt_session_id = opt_res
        .worker_session_id
        .clone()
        .expect("optimizer worker session");
    let opt_child = service::get_session(&db, opt_session_id.clone())
        .await
        .expect("load optimizer child session");
    assert_eq!(
        opt_child.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str()),
        "optimizer must launch on the resolved implementer agent"
    );
    assert_eq!(opt_child.resolved_model.as_deref(), Some("b-flash"));
    let opt_overrides: HashMap<String, String> =
        serde_json::from_str(&opt_child.config_overrides).unwrap_or_default();
    assert_eq!(
        opt_overrides.get("model").map(String::as_str),
        Some("b-flash")
    );
    assert_eq!(
        opt_overrides.get("parent_only").map(String::as_str),
        Some("kept"),
        "parent step-layer options must reach every loop substep"
    );
    assert_eq!(
        opt_overrides.get("thought_level"),
        None,
        "parent reviewer role option thought_level=high must not leak into optimizer: {:?}",
        opt_overrides
    );
    assert_eq!(opt_overrides.get("mode").map(String::as_str), Some("auto"));
    assert_eq!(
        opt_overrides.get("effort").map(String::as_str),
        Some("medium")
    );

    let opt_calls: Vec<(String, String)> = state_b
        .calls()
        .into_iter()
        .filter(|(sid, _, _)| sid.starts_with("mock-acp-"))
        .map(|(_, k, v)| (k, v))
        .collect();
    assert!(
        opt_calls
            .iter()
            .any(|(k, v)| k == "model" && v == "b-flash"),
        "optimizer agent must receive b-flash, got: {:?}",
        opt_calls
    );
    assert!(
        opt_calls
            .iter()
            .any(|(k, v)| k == "parent_only" && v == "kept"),
        "parent-only option must reach the optimizer session, got: {:?}",
        opt_calls
    );
    assert!(
        !opt_calls
            .iter()
            .any(|(k, v)| k == "thought_level" && v == "high"),
        "parent reviewer role option must not leak into the optimizer session: {:?}",
        opt_calls
    );
    assert!(
        !opt_calls
            .iter()
            .any(|(_, v)| v == "a-sonnet" || v == "a-opus"),
        "parent reviewer model must not leak into optimizer: {:?}",
        opt_calls
    );

    let parent_after = get_teamwork_task(&db, &parent.id)
        .await
        .expect("reload parent after optimizer");
    assert_eq!(
        parent_after.agent_connection_id.as_deref(),
        Some(agent_a.id.as_str()),
        "parent loop task metadata must be restored after the substep"
    );
    let parent_after_opts = parse_opts(&parent_after.config_options_json);
    assert_eq!(
        parent_after_opts.get("model").map(String::as_str),
        Some("a-sonnet")
    );
    assert_eq!(
        parent_after_opts.get("parent_only").map(String::as_str),
        Some("kept")
    );

    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&parent.id)
        .execute(&db)
        .await
        .expect("reset parent status for evaluator substep");
    let parent_for_eval = get_teamwork_task(&db, &parent.id)
        .await
        .expect("reload parent for evaluator");

    // ---- Evaluator substep: same role as parent, resolved role model applies ----
    let eval_res = runner
        .run_substep(LoopSubstepRequest {
            run: run.clone(),
            cfg,
            parent_task: parent_for_eval,
            phase: LoopSubstepPhase::Evaluator,
            iteration: 1,
            max_iterations: 2,
            spec: evaluator_spec,
            interpolated_prompt: "Evaluate the work".to_string(),
            loop_context: loop_context(1, 2),
            working_dir: None,
            output_schema_json: None,
            use_worktree: false,
            worktree_branch: None,
        })
        .await
        .expect("evaluator substep");
    let eval_session_id = eval_res
        .worker_session_id
        .clone()
        .expect("evaluator worker session");
    let eval_child = service::get_session(&db, eval_session_id.clone())
        .await
        .expect("load evaluator child session");
    assert_eq!(
        eval_child.agent_connection_id.as_deref(),
        Some(agent_a.id.as_str()),
        "evaluator must launch on the resolved reviewer agent"
    );
    assert_eq!(eval_child.resolved_model.as_deref(), Some("a-opus"));
    let eval_overrides: HashMap<String, String> =
        serde_json::from_str(&eval_child.config_overrides).unwrap_or_default();
    assert_eq!(
        eval_overrides.get("model").map(String::as_str),
        Some("a-opus")
    );
    assert_eq!(
        eval_overrides.get("thought_level").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        eval_overrides.get("parent_only").map(String::as_str),
        Some("kept")
    );
    let eval_calls: Vec<(String, String)> = state_a
        .calls()
        .into_iter()
        .filter(|(sid, _, _)| sid.starts_with("mock-acp-"))
        .map(|(_, k, v)| (k, v))
        .collect();
    assert!(
        eval_calls
            .iter()
            .any(|(k, v)| k == "model" && v == "a-opus"),
        "evaluator agent must receive a-opus, got: {:?}",
        eval_calls
    );
    assert!(
        eval_calls
            .iter()
            .any(|(k, v)| k == "parent_only" && v == "kept"),
        "parent-only option must reach the evaluator session, got: {:?}",
        eval_calls
    );
}

#[derive(Default)]
struct CapturedDispatch {
    spec: StdMutex<Option<Value>>,
}

async fn start_mock_remote_peer() -> (
    String,
    Arc<CapturedDispatch>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock peer");
    let addr = listener.local_addr().expect("mock peer addr");
    let captured = Arc::new(CapturedDispatch::default());
    let dispatched = Arc::new(Notify::new());
    let captured_srv = Arc::clone(&captured);
    let dispatched_srv = Arc::clone(&dispatched);
    let server_task = tokio::spawn(async move {
        let mut ws_hold = Vec::new();
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut peek_buf = [0u8; 4096];
            let n = match stream.peek(&mut peek_buf).await {
                Ok(n) if n > 0 => n,
                _ => continue,
            };
            let head = String::from_utf8_lossy(&peek_buf[..n]);
            let first_line = head.lines().next().unwrap_or("").to_string();

            if first_line.starts_with("GET /api/events") {
                if let Ok(ws) = tokio_tungstenite::accept_async(stream).await {
                    ws_hold.push(ws);
                }
                continue;
            }

            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let mut header_end = None;
            let mut content_len = 0usize;
            loop {
                let r = match stream.read(&mut tmp).await {
                    Ok(0) | Err(_) => break,
                    Ok(r) => r,
                };
                buf.extend_from_slice(&tmp[..r]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let headers_str = String::from_utf8_lossy(&buf[..pos]);
                        for line in headers_str.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_len {
                        break;
                    }
                }
            }

            if first_line.starts_with("POST /api/worker/tasks") {
                if let Some(end) = header_end {
                    if let Ok(value) = serde_json::from_slice::<Value>(&buf[end..]) {
                        *captured_srv.spec.lock().unwrap() = Some(value);
                    }
                }
                let body = r#"{"remoteTaskId":"rt-dispatch","status":"accepted"}"#;
                let resp = format!(
                    "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;
                dispatched_srv.notify_one();
            } else if first_line.starts_with("GET /api/health") {
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;
            } else {
                // Includes POST /api/auth/ws-ticket -> 404 so the executor falls back to
                // legacy query-token WebSocket auth.
                let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        }
        drop(ws_hold);
    });
    (format!("http://{}", addr), captured, dispatched, server_task)
}

#[tokio::test]
async fn remote_executor_dispatches_resolved_agent_and_model_in_remote_task_spec() {
    let fx = setup_binding_fixture().await;
    let acp = ephemeral_acp_manager();
    let (peer_url, captured, dispatched, server_task) = start_mock_remote_peer().await;

    let node = service::create_worker_node(
        &fx.db,
        &acp,
        helix_core::worker_nodes::UpsertWorkerNodeInput {
            name: "Remote Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url.clone(),
            auth_token: Some("peer-token".to_string()),
            device_id: Some("peer-device".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker node");

    service::upsert_project_node_mapping(
        &fx.db,
        UpsertProjectNodeMappingInput {
            project_id: fx.project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/workspace".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .expect("upsert project node mapping");

    let yaml = r#"apiVersion: helix.workflow/v1
id: remote-dispatch
name: Remote Dispatch
version: 1
mode: strict
roles:
  implementer:
    agentConnectionId: Gemini CLI
    model: Gemini 2.5 Pro
stages:
  - id: work
    name: Work
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        prompt: "Implement the change"
"#;
    let (run, tasks, _plan) = compile_and_persist(
        &fx.db,
        &fx.session.id,
        &fx.project.id,
        yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile + persist remote dispatch");
    let task = tasks[0].clone();
    assert_eq!(
        task.agent_connection_id.as_deref(),
        Some(fx.gemini.id.as_str())
    );
    assert_eq!(
        parse_opts(&task.config_options_json)
            .get("model")
            .map(String::as_str),
        Some("gemini-2.5-pro")
    );
    let run = get_teamwork_run(&fx.db, &run.id)
        .await
        .expect("reload run");
    let cfg = run_team_cfg(&run);

    // Direct helper proof: a locally compiled task dispatched remotely never carries a
    // coordinator-local UUID; it translates to logical refs + model for worker-side resolution.
    let coordinator_agents = service::list_agent_connections(&fx.db).await.unwrap();
    let role_cfg = find_role_config(&cfg.roles, "implementer");
    let helper_binding = resolve_remote_task_spec_binding(
        &task,
        role_cfg,
        None,
        None,
        &coordinator_agents,
        helix_core::workflows::WorkflowBindingPolicy::Strict,
    );
    assert_eq!(helper_binding.agent_connection_id, None);
    assert_eq!(helper_binding.agent_kind.as_deref(), None);
    assert_eq!(helper_binding.agent_name.as_deref(), Some("Gemini CLI"));
    assert_eq!(helper_binding.model.as_deref(), Some("gemini-2.5-pro"));
    assert!(helper_binding.config_options.is_empty());
    assert_eq!(helper_binding.binding_policy, "strict");

    let exec = RemoteHelixWorkerExecutor::with_peer_override(
        node.id.clone(),
        RemotePeerOverride {
            url: peer_url.clone(),
            token: "peer-token".to_string(),
            device_id: Some("peer-device".to_string()),
            os: Some("linux".to_string()),
            default_working_dir: Some("/workspace".to_string()),
        },
    );
    let db_for_exec = fx.db.clone();
    let acp_for_exec = Arc::clone(&acp);
    let handle = tokio::spawn(async move {
        exec.execute(WorkerExecContext {
            sink: None,
            db: db_for_exec,
            acp_manager: acp_for_exec,
            run,
            cfg,
            task,
        })
        .await
    });

    tokio::time::timeout(Duration::from_secs(10), dispatched.notified())
        .await
        .expect("expected POST /api/worker/tasks dispatch");
    let captured_spec = captured
        .spec
        .lock()
        .unwrap()
        .clone()
        .expect("captured RemoteTaskSpec JSON");
    let spec: RemoteTaskSpec =
        serde_json::from_value(captured_spec.clone()).expect("deserialize RemoteTaskSpec");
    assert_eq!(spec.task_key, "implement");
    assert_eq!(
        spec.agent_connection_id, None,
        "RemoteTaskSpec must not carry a coordinator-local agent id"
    );
    assert_eq!(spec.agent_name.as_deref(), Some("Gemini CLI"));
    assert_eq!(spec.model.as_deref(), Some("gemini-2.5-pro"));
    assert_eq!(spec.binding_policy, "strict");
    assert!(spec.config_options.is_empty());
    assert_eq!(captured_spec["agentConnectionId"], json!(null));
    assert_eq!(captured_spec["agentName"], json!("Gemini CLI"));
    assert_eq!(captured_spec["model"], json!("gemini-2.5-pro"));
    assert_eq!(captured_spec["bindingPolicy"], json!("strict"));
    assert!(!captured_spec["configOptions"].as_object().unwrap().contains_key("model"));

    handle.abort();
    let _ = handle.await;
    server_task.abort();
}

#[tokio::test]
async fn mixed_loop_shared_role_remote_substep_never_inherits_local_parent_agent() {
    let fx = setup_binding_fixture().await;
    let acp = ephemeral_acp_manager();
    let (peer_url, captured, dispatched, server_task) = start_mock_remote_peer().await;

    let node = service::create_worker_node(
        &fx.db,
        &acp,
        helix_core::worker_nodes::UpsertWorkerNodeInput {
            name: "Mixed Loop Remote Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url.clone(),
            auth_token: Some("peer-token".to_string()),
            device_id: Some("peer-device".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create worker node");

    service::upsert_project_node_mapping(
        &fx.db,
        UpsertProjectNodeMappingInput {
            project_id: fx.project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/workspace".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: Some("remote-mapped-agent".to_string()),
        },
    )
    .await
    .expect("upsert project node mapping");

    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: mixed-loop-shared-role
name: Mixed Loop Shared Role
version: 1
mode: strict
roles:
  shared:
    configOptions:
      effort: high
stages:
  - id: quality
    name: Quality
    steps:
      - id: eval_remote_loop
        kind: loop
        title: Evaluator Remote Loop
        maxIterations: 2
        evaluator:
          role: shared
          targetNodeId: {node_id}
          prompt: "Evaluate remotely"
        optimizer:
          role: shared
          prompt: "Fix locally"
      - id: opt_remote_loop
        kind: loop
        title: Optimizer Remote Loop
        maxIterations: 2
        evaluator:
          role: shared
          prompt: "Evaluate locally"
        optimizer:
          role: shared
          targetNodeId: {node_id}
          prompt: "Fix remotely"
"#,
        node_id = node.id
    );
    let (run, tasks, _plan) = compile_and_persist(
        &fx.db,
        &fx.session.id,
        &fx.project.id,
        &yaml,
        None,
        None,
        None,
    )
    .await
    .expect("compile mixed loops sharing a role");
    let run = get_teamwork_run(&fx.db, &run.id)
        .await
        .expect("reload run");
    let cfg = run_team_cfg(&run);

    let shared = find_role_config(&cfg.roles, "shared").expect("shared role");
    assert_eq!(
        shared.agent_connection_id, None,
        "shared role must not bake in the local runtime default agent"
    );
    assert_eq!(
        shared.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    let first_parent = tasks[0].clone();
    let second_parent = tasks[1].clone();
    assert_eq!(first_parent.node_kind, "loop");
    assert_eq!(second_parent.node_kind, "loop");
    assert_eq!(first_parent.target_node_id, None);
    assert_eq!(second_parent.target_node_id, None);
    assert_eq!(
        first_parent.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str()),
        "local loop container still resolves the local runtime default"
    );

    let first_cfg = parse_workflow_node_config(first_parent.node_config_json.as_deref())
        .expect("parse first loop node config");
    let first_evaluator = first_cfg.evaluator.expect("first evaluator spec");
    let first_optimizer = first_cfg.optimizer.expect("first optimizer spec");
    assert_eq!(
        first_evaluator.target_node_id.as_deref(),
        Some(node.id.as_str())
    );
    assert_eq!(first_evaluator.agent_connection_id, None);
    assert_eq!(
        first_evaluator.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert_eq!(first_optimizer.target_node_id, None);
    assert_eq!(
        first_optimizer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );

    let second_cfg = parse_workflow_node_config(second_parent.node_config_json.as_deref())
        .expect("parse second loop node config");
    let second_evaluator = second_cfg.evaluator.expect("second evaluator spec");
    let second_optimizer = second_cfg.optimizer.expect("second optimizer spec");
    assert_eq!(second_evaluator.target_node_id, None);
    assert_eq!(
        second_evaluator.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    assert_eq!(
        second_optimizer.target_node_id.as_deref(),
        Some(node.id.as_str())
    );
    assert_eq!(second_optimizer.agent_connection_id, None);

    // Remote evaluator substep: the parent loop task row carries the local default agent,
    // but a remote-targeted substep must not inherit it. Dispatch should reach the remote
    // mapping instead.
    let runner = WorkerExecutorLoopSubstepRunner::new(None, fx.db.clone(), acp);
    let handle = tokio::spawn(async move {
        runner
            .run_substep(LoopSubstepRequest {
                run,
                cfg,
                parent_task: first_parent,
                phase: LoopSubstepPhase::Evaluator,
                iteration: 1,
                max_iterations: 2,
                spec: first_evaluator,
                interpolated_prompt: "Evaluate remotely".to_string(),
                loop_context: loop_context(1, 2),
                working_dir: None,
                output_schema_json: None,
                use_worktree: false,
                worktree_branch: None,
            })
            .await
    });

    let mut handle = handle;
    tokio::select! {
        _ = dispatched.notified() => {}
        res = &mut handle => {
            let task_row = get_teamwork_task(&fx.db, &tasks[0].id).await.ok();
            panic!(
                "loop substep runner finished before POST /api/worker/tasks: {:?}; task status={:?} summary={:?}",
                res,
                task_row.as_ref().map(|t| t.status.as_str()),
                task_row.as_ref().and_then(|t| t.result_summary.as_deref()),
            );
        }
        _ = tokio::time::sleep(Duration::from_secs(10)) => {
            panic!("expected remote loop substep POST /api/worker/tasks");
        }
    }
    let captured_spec = captured
        .spec
        .lock()
        .unwrap()
        .clone()
        .expect("captured RemoteTaskSpec JSON");
    let spec: RemoteTaskSpec =
        serde_json::from_value(captured_spec).expect("deserialize RemoteTaskSpec");
    assert_eq!(
        spec.agent_connection_id.as_deref(),
        Some("remote-mapped-agent"),
        "remote substep must use the remote mapping, not the local parent task agent"
    );
    assert_eq!(
        spec.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    handle.abort();
    let _ = handle.await;
    server_task.abort();
}
