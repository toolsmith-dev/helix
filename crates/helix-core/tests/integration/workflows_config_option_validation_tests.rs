use std::collections::BTreeMap;

use serde_json::json;
use sqlx::query;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{init_memory_db, Db};
use helix_core::models::{AgentConnection, Session};
use helix_core::service;
use helix_core::workflows::{
    compile_workflow_plan, compile_workflow_plan_detailed, parse_workflow_yaml,
    resolve_binding_layers, validate_and_resolve_inputs, validate_workflow_with_db,
    AgentBindingLayer, BindingSource, StartWorkflowRunInput, WorkflowDiagnosticSeverity,
    WorkflowFormat, WorkflowRecord, WorkflowSourceKind, WorkflowSummary,
};

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

fn model_option(default: &str, choices: &[(&str, &str)]) -> SessionConfigOption {
    SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: default.to_string(),
        options: choices
            .iter()
            .map(|(value, name)| choice(value, name))
            .collect(),
    }
}

fn thinking_option(id: &str, category: &str, values: &[&str]) -> SessionConfigOption {
    SessionConfigOption {
        id: id.to_string(),
        name: "Thinking".to_string(),
        category: Some(category.to_string()),
        kind: "select".to_string(),
        current_value: values.first().copied().unwrap_or("").to_string(),
        options: values.iter().map(|v| choice(v, v)).collect(),
    }
}

fn mode_option() -> SessionConfigOption {
    SessionConfigOption {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        category: Some("mode".to_string()),
        kind: "select".to_string(),
        current_value: "default".to_string(),
        options: vec![choice("default", "Default"), choice("auto", "Auto")],
    }
}

async fn seed_agent(db: &Db, name: &str, kind: &str, default_config_options: Option<&str>) -> AgentConnection {
    service::create_agent_connection_with_kind(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        default_config_options.map(str::to_string),
        Some(kind.to_string()),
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

fn workflow_record_from_yaml(yaml: &str) -> (WorkflowRecord, helix_core::workflows::WorkflowDefinition) {
    let parsed = parse_workflow_yaml(yaml).expect("parse workflow yaml");
    let def = parsed.definition.clone();
    let step_count = def.stages.iter().map(|s| s.steps.len()).sum();
    let record = WorkflowRecord {
        summary: WorkflowSummary {
            workflow_id: "wf-config-option-test".to_string(),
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
    config_options: Option<BTreeMap<String, String>>,
) -> Result<helix_core::workflows::CompiledWorkflowPlan, String> {
    let (record, def) = workflow_record_from_yaml(yaml);
    let input = StartWorkflowRunInput {
        session_id: session_id.to_string(),
        workflow_id: record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: project_id.map(str::to_string),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options,
        binding_policy_override: None,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&def, &input.inputs, None)?;
    compile_workflow_plan(db, &record, &input, &resolved).await
}

async fn compile_yaml_detailed(
    db: &Db,
    session_id: &str,
    project_id: Option<&str>,
    yaml: &str,
) -> Result<helix_core::workflows::CompiledWorkflowPlan, helix_core::workflows::WorkflowLaunchError> {
    let (record, def) = workflow_record_from_yaml(yaml);
    let input = StartWorkflowRunInput {
        session_id: session_id.to_string(),
        workflow_id: record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: project_id.map(str::to_string),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&def, &input.inputs, None).expect("resolve inputs");
    compile_workflow_plan_detailed(db, &record, &input, &resolved).await
}

async fn setup_single_agent(
    db: &Db,
    name: &str,
    kind: &str,
    catalog: &[SessionConfigOption],
    agent_defaults: Option<&str>,
    project_defaults: Option<&str>,
) -> (AgentConnection, String, Session) {
    let agent = seed_agent(db, name, kind, agent_defaults).await;
    if !catalog.is_empty() {
        seed_catalog(db, &agent.id, catalog).await;
    }
    let project = service::create_project(
        db,
        "Config Option Validation Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        Some(agent.id.clone()),
        project_defaults.map(str::to_string),
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        db,
        Some(project.id.clone()),
        "Config Option Validation Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    (agent, project.id, session)
}

fn parse_opts(raw: &str) -> BTreeMap<String, String> {
    serde_json::from_str(raw).expect("parse config options json")
}

#[tokio::test]
async fn unsupported_config_option_skipped_under_fallback_and_rejected_under_strict() {
    let db = init_memory_db().await.expect("init memory db");
    let (_agent, project_id, session) = setup_single_agent(
        &db,
        "GitHub Copilot CLI",
        "copilot",
        &[
            model_option("gpt-5", &[("gpt-5", "GPT 5")]),
            mode_option(),
        ],
        None,
        None,
    )
    .await;

    let fallback_yaml = r#"apiVersion: helix.workflow/v1
id: config-option-fallback
name: Config Option Fallback
version: 1
mode: strict
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: copilot
    agentName: GitHub Copilot CLI
    model: gpt-5
    configOptions:
      thought_level: medium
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
    let validation = validate_workflow_with_db(
        &db,
        fallback_yaml,
        Some(WorkflowFormat::Yaml),
        Some(&project_id),
    )
    .await;
    assert!(validation.valid, "diags={:?}", validation.diagnostics);
    let fallback_diag = validation
        .diagnostics
        .iter()
        .find(|d| d.code == "BINDING_WOULD_FALLBACK")
        .expect("fallback diagnostic");
    assert!(
        fallback_diag.message.contains("CONFIG_OPTION_SKIPPED"),
        "message={}",
        fallback_diag.message
    );
    assert_eq!(
        fallback_diag.severity,
        WorkflowDiagnosticSeverity::Warning
    );

    let plan = compile_yaml(
        &db,
        &session.id,
        Some(&project_id),
        fallback_yaml,
        None,
    )
    .await
    .expect("fallback compile succeeds");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(opts.get("model").map(String::as_str), Some("gpt-5"));
    assert!(
        !opts.contains_key("thought_level"),
        "unsupported option must not be emitted verbatim: {:?}",
        opts
    );
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "CONFIG_OPTION_SKIPPED")
        .expect("CONFIG_OPTION_SKIPPED warning");
    assert_eq!(warning.layer, "workflowRole:reviewer");
    assert_eq!(warning.reference, "thought_level=medium");
    assert!(
        warning.reason.contains("GitHub Copilot CLI")
            && warning.reason.contains("thought_level")
            && warning.reason.contains("Advertised config options: mode [default|auto]"),
        "reason={}",
        warning.reason
    );
    assert!(
        !warning.reason.contains("MODEL_APPLY_FAILED"),
        "reason={}",
        warning.reason
    );
    assert!(plan
        .binding_report[0]
        .warnings
        .iter()
        .any(|w| w.code == "CONFIG_OPTION_SKIPPED"));

    let strict_yaml = fallback_yaml.replace("bindingPolicy: fallback\n", "");
    let validation = validate_workflow_with_db(
        &db,
        &strict_yaml,
        Some(WorkflowFormat::Yaml),
        Some(&project_id),
    )
    .await;
    assert!(!validation.valid);
    let strict_diag = validation
        .diagnostics
        .iter()
        .find(|d| d.code == "CONFIG_OPTION_UNSUPPORTED")
        .expect("CONFIG_OPTION_UNSUPPORTED diagnostic");
    assert_eq!(strict_diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(
        strict_diag.path,
        "roles.reviewer.configOptions.thought_level"
    );
    assert!(
        strict_diag.message.contains("GitHub Copilot CLI")
            && strict_diag.message.contains("thought_level")
            && strict_diag.message.contains("mode [default|auto]"),
        "message={}",
        strict_diag.message
    );

    let err = compile_yaml_detailed(&db, &session.id, Some(&project_id), &strict_yaml)
        .await
        .expect_err("strict compile must reject unsupported config option");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert_eq!(err.details.len(), 1);
    assert_eq!(err.details[0].code, "CONFIG_OPTION_UNSUPPORTED");
    assert_eq!(
        err.details[0].path.as_deref(),
        Some("roles.reviewer.configOptions.thought_level")
    );
    assert!(
        err.message.contains("GitHub Copilot CLI")
            && err.message.contains("thought_level")
            && err.message.contains("Advertised config options: mode [default|auto]"),
        "message={}",
        err.message
    );
    assert!(!err.message.contains("MODEL_APPLY_FAILED"));
}

#[tokio::test]
async fn invalid_config_option_value_skipped_under_fallback_and_rejected_under_strict() {
    let db = init_memory_db().await.expect("init memory db");
    let (_agent, project_id, session) = setup_single_agent(
        &db,
        "Thinking Agent",
        "thinking-agent",
        &[
            model_option("m1", &[("m1", "Model 1")]),
            thinking_option("thinking", "thought", &["low", "medium", "high"]),
        ],
        None,
        None,
    )
    .await;

    let strict_yaml = r#"apiVersion: helix.workflow/v1
id: invalid-value-strict
name: Invalid Value Strict
version: 1
mode: strict
roles:
  reviewer:
    agentKind: thinking-agent
    agentName: Thinking Agent
    configOptions:
      thinking: ultra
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
    let err = compile_yaml_detailed(&db, &session.id, Some(&project_id), strict_yaml)
        .await
        .expect_err("strict invalid value must fail");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert_eq!(err.details[0].code, "CONFIG_OPTION_UNSUPPORTED");
    assert_eq!(
        err.details[0].path.as_deref(),
        Some("roles.reviewer.configOptions.thinking")
    );
    assert!(
        err.message.contains("Valid values: low, medium, high"),
        "message={}",
        err.message
    );

    let fallback_yaml = strict_yaml.replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n");
    let plan = compile_yaml(
        &db,
        &session.id,
        Some(&project_id),
        &fallback_yaml,
        None,
    )
    .await
    .expect("fallback compile succeeds");
    assert!(
        !parse_opts(&plan.tasks[0].config_options_json).contains_key("thinking"),
        "invalid value must be dropped: {}",
        plan.tasks[0].config_options_json
    );
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "CONFIG_OPTION_SKIPPED")
        .expect("CONFIG_OPTION_SKIPPED warning");
    assert!(
        warning.reason.contains("Valid values: low, medium, high"),
        "reason={}",
        warning.reason
    );
    assert!(!warning.reason.contains("MODEL_APPLY_FAILED"));
}

#[tokio::test]
async fn thought_level_aliases_normalize_to_advertised_option_across_layers() {
    let db = init_memory_db().await.expect("init memory db");
    let (_agent, project_id, session) = setup_single_agent(
        &db,
        "Oh My Pi",
        "omp",
        &[
            model_option("homelab/auto", &[("homelab/auto", "Auto (Homelab)")]),
            thinking_option("thinking", "thought", &["low", "medium", "high", "auto"]),
        ],
        Some(json!({ "thought_level": "medium" }).to_string().as_str()),
        Some(json!({ "thought_level": "low" }).to_string().as_str()),
    )
    .await;

    let yaml = r#"apiVersion: helix.workflow/v1
id: alias-normalization
name: Alias Normalization
version: 1
mode: strict
roles:
  ux_engineer:
    agentKind: omp
    agentName: Oh My Pi
    configOptions:
      thinking: auto
  ux_reviewer:
    agentKind: omp
    agentName: Oh My Pi
    configOptions:
      thought_level: high
  ux_describer:
    agentKind: omp
    agentName: Oh My Pi
stages:
  - id: work
    name: Work
    steps:
      - id: engineer
        kind: agent
        title: Engineer
        role: ux_engineer
        prompt: "Engineer"
      - id: reviewer
        kind: agent
        title: Reviewer
        role: ux_reviewer
        prompt: "Review"
      - id: describer
        kind: agent
        title: Describer
        role: ux_describer
        prompt: "Describe"
"#;

    // Launch run defaults `thought_level=medium` (the UI-injected alias) normalize to
    // the catalog's advertised `thinking` id and beat project/agent defaults.
    let mut run_opts = BTreeMap::new();
    run_opts.insert("thought_level".to_string(), "medium".to_string());
    let plan = compile_yaml(
        &db,
        &session.id,
        Some(&project_id),
        yaml,
        Some(run_opts),
    )
    .await
    .expect("alias compile succeeds");
    let by_key: BTreeMap<&str, _> = plan
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();
    let engineer = parse_opts(&by_key["engineer"].config_options_json);
    assert_eq!(engineer.get("thinking").map(String::as_str), Some("auto"));
    assert!(!engineer.contains_key("thought_level"));
    let reviewer = parse_opts(&by_key["reviewer"].config_options_json);
    assert_eq!(reviewer.get("thinking").map(String::as_str), Some("high"));
    assert!(!reviewer.contains_key("thought_level"));
    let describer = parse_opts(&by_key["describer"].config_options_json);
    assert_eq!(
        describer.get("thinking").map(String::as_str),
        Some("medium")
    );
    assert!(!describer.contains_key("thought_level"));
    assert!(
        plan.binding_warnings.is_empty(),
        "warnings={:?}",
        plan.binding_warnings
    );

    // Without launch defaults, the project default `thought_level=low` normalizes to
    // `thinking=low` (beating the agent connection default `thought_level=medium`).
    let plan = compile_yaml(&db, &session.id, Some(&project_id), yaml, None)
        .await
        .expect("alias compile with project defaults succeeds");
    let describer = plan
        .tasks
        .iter()
        .find(|t| t.task_key == "describer")
        .expect("describer task");
    let describer_opts = parse_opts(&describer.config_options_json);
    assert_eq!(
        describer_opts.get("thinking").map(String::as_str),
        Some("low")
    );
    assert!(!describer_opts.contains_key("thought_level"));

    // Clearing project defaults leaves the agent connection default
    // `thought_level=medium`, which also normalizes to `thinking=medium`.
    query("UPDATE projects SET default_config_options = '{}' WHERE id = ?")
        .bind(&project_id)
        .execute(&db)
        .await
        .expect("clear project default config options");
    let plan = compile_yaml(&db, &session.id, Some(&project_id), yaml, None)
        .await
        .expect("alias compile with agent defaults succeeds");
    let describer = plan
        .tasks
        .iter()
        .find(|t| t.task_key == "describer")
        .expect("describer task");
    let describer_opts = parse_opts(&describer.config_options_json);
    assert_eq!(
        describer_opts.get("thinking").map(String::as_str),
        Some("medium")
    );
    assert!(!describer_opts.contains_key("thought_level"));

    // Pure layer resolver canonicalizes the same alias when a catalog is supplied.
    let mut layer = AgentBindingLayer::new(BindingSource::AgentDefault);
    layer.implicit_model = true;
    layer
        .config_options
        .insert("thought_level".to_string(), "medium".to_string());
    let catalog = vec![
        model_option("homelab/auto", &[("homelab/auto", "Auto (Homelab)")]),
        thinking_option("thinking", "thought", &["low", "medium", "high", "auto"]),
    ];
    let resolved = resolve_binding_layers(&[layer], Some(&catalog));
    assert_eq!(
        resolved.config_options.get("thinking").map(String::as_str),
        Some("medium")
    );
    assert!(!resolved.config_options.contains_key("thought_level"));
    assert!(resolved.declared_config_option_ids.is_empty());
}

#[tokio::test]
async fn ux_iteration_shared_thought_level_default_never_leaks_unsupported_option() {
    let db = init_memory_db().await.expect("init memory db");
    let omp = seed_agent(&db, "Oh My Pi", "omp", None).await;
    seed_catalog(
        &db,
        &omp.id,
        &[
            model_option("homelab/auto", &[("homelab/auto", "Auto (Homelab)")]),
            thinking_option("thinking", "thought", &["low", "medium", "high", "auto"]),
        ],
    )
    .await;
    let copilot = seed_agent(&db, "GitHub Copilot CLI", "copilot", None).await;
    seed_catalog(
        &db,
        &copilot.id,
        &[
            model_option(
                "gemini-4-neon",
                &[
                    ("gemini-4-neon", "Gemini 4 Neon"),
                    ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                ],
            ),
            mode_option(),
        ],
    )
    .await;
    let project = service::create_project(
        &db,
        "UX Iteration Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        Some(omp.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "UX Iteration Session".to_string(),
        Some(omp.id.clone()),
    )
    .await
    .expect("create session");

    // Mirrors the reported run: workflow roles declare only `thinking: auto` and
    // models, while the launch layer injects shared `thought_level=medium`.
    let yaml = r#"apiVersion: helix.workflow/v1
id: ux-world-class-iteration
name: UX Review Iteration
version: 1
mode: strict
bindingPolicy: fallback
roles:
  ux_describer:
    agentKind: copilot
    agentName: GitHub Copilot CLI
    model: gemini-4-neon
  ux_reviewer:
    agentKind: copilot
    agentName: GitHub Copilot CLI
    model: gemini-4-hydrogen
  ux_engineer:
    agentKind: omp
    agentName: Oh My Pi
    configOptions:
      thinking: auto
stages:
  - id: work
    name: Work
    steps:
      - id: capture_baseline
        kind: agent
        title: Capture Baseline
        role: ux_engineer
        prompt: "Capture baseline"
      - id: describe_views
        kind: agent
        title: Describe Views
        role: ux_describer
        prompt: "Describe views"
      - id: ux_review_loop
        kind: agent
        title: UX Review Loop
        role: ux_reviewer
        prompt: "Review"
"#;
    let mut run_opts = BTreeMap::new();
    run_opts.insert("thought_level".to_string(), "medium".to_string());
    let plan = compile_yaml(
        &db,
        &session.id,
        Some(&project.id),
        yaml,
        Some(run_opts),
    )
    .await
    .expect("UX iteration workflow compiles under fallback");
    let by_key: BTreeMap<&str, _> = plan
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();
    let engineer = parse_opts(&by_key["capture_baseline"].config_options_json);
    assert_eq!(engineer.get("thinking").map(String::as_str), Some("auto"));
    assert!(!engineer.contains_key("thought_level"));
    let describer = parse_opts(&by_key["describe_views"].config_options_json);
    assert_eq!(
        describer.get("model").map(String::as_str),
        Some("gemini-4-neon")
    );
    assert!(!describer.contains_key("thought_level"));
    let reviewer = parse_opts(&by_key["ux_review_loop"].config_options_json);
    assert_eq!(
        reviewer.get("model").map(String::as_str),
        Some("gemini-4-hydrogen")
    );
    assert!(!reviewer.contains_key("thought_level"));

    assert!(
        plan.binding_warnings
            .iter()
            .any(|w| w.code == "CONFIG_OPTION_SKIPPED" && w.reason.contains("GitHub Copilot CLI")),
        "warnings={:?}",
        plan.binding_warnings
    );
    assert!(plan
        .binding_warnings
        .iter()
        .all(|w| w.code != "MODEL_APPLY_FAILED"),
        "warnings={:?}",
        plan.binding_warnings
    );
}

#[tokio::test]
async fn team_default_config_options_parse_validate_and_resolve() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: team-default-config
name: Team Default Config
version: 1
mode: strict
team:
  defaultConfigOptions:
    thinking: high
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

    let parsed = parse_workflow_yaml(yaml).expect("parse team default config options");
    let def = parsed.definition;
    let team = def.team.as_ref().expect("team defaults");
    assert_eq!(
        team.default_config_options
            .get("thinking")
            .map(String::as_str),
        Some("high")
    );

    // Non-string values are rejected during raw YAML schema inspection.
    let non_string = yaml.replace("thinking: high", "thinking: 3");
    let err = parse_workflow_yaml(&non_string).expect_err("non-string option must fail");
    let diag = err
        .diagnostics
        .iter()
        .find(|d| d.code == "INVALID_CONFIG_OPTIONS")
        .expect("INVALID_CONFIG_OPTIONS diagnostic");
    assert_eq!(diag.path, "team.defaultConfigOptions");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert!(
        diag.message.contains("mapping of option ids to string values"),
        "message={}",
        diag.message
    );

    let db = init_memory_db().await.expect("init memory db");
    let (_agent, project_id, session) = setup_single_agent(
        &db,
        "Thinking Agent",
        "thinking-agent",
        &[
            model_option("m1", &[("m1", "Model 1")]),
            thinking_option("thinking", "thought", &["low", "medium", "high"]),
        ],
        None,
        None,
    )
    .await;

    // DB-aware validation checks team default options against the seeded catalog.
    let validation = validate_workflow_with_db(
        &db,
        yaml,
        Some(WorkflowFormat::Yaml),
        Some(&project_id),
    )
    .await;
    assert!(validation.valid, "diags={:?}", validation.diagnostics);

    let invalid_value = yaml.replace("thinking: high", "thinking: ultra");
    let invalid_validation = validate_workflow_with_db(
        &db,
        &invalid_value,
        Some(WorkflowFormat::Yaml),
        Some(&project_id),
    )
    .await;
    assert!(!invalid_validation.valid);
    let unsupported = invalid_validation
        .diagnostics
        .iter()
        .find(|d| d.code == "CONFIG_OPTION_UNSUPPORTED")
        .expect("CONFIG_OPTION_UNSUPPORTED diagnostic");
    assert!(
        unsupported.message.contains("Valid values: low, medium, high"),
        "message={}",
        unsupported.message
    );

    // Team defaults layer carries the parsed config options into effective resolution.
    let layer = AgentBindingLayer::from_team_defaults(Some(team));
    assert_eq!(layer.source, BindingSource::TeamDefaults);
    assert_eq!(
        layer.config_options.get("thinking").map(String::as_str),
        Some("high")
    );
    let resolved = resolve_binding_layers(&[layer], None);
    assert_eq!(
        resolved.config_options.get("thinking").map(String::as_str),
        Some("high")
    );

    // Compilation applies the team default option to the resolved task.
    let plan = compile_yaml(&db, &session.id, Some(&project_id), yaml, None)
        .await
        .expect("compile team default config options");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(opts.get("thinking").map(String::as_str), Some("high"));
}
