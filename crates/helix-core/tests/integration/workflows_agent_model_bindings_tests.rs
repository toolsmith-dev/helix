use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::json;
use sqlx::query;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::app_control::AppControlManager;
use helix_core::app_control::workspace::{WorkspaceContext, call_workspace_tool};
use helix_core::db::{Db, init_memory_db};
use helix_core::models::{AgentConnection, Project};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager, AgentRefError};
use helix_core::teamwork::{TeamPreset, TeamPresetInput, TeamRoleConfig, create_team_preset};
use helix_core::workflows::{
    AgentBindingLayer, BindingLayerRequest, BindingSource, DEFAULT_IMPLEMENTER_ROLE,
    DEFAULT_REVIEWER_ROLE, ModelStatus, SaveWorkflowInput, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowRoleBinding, WorkflowTargetScope,
    WorkflowValidationDiagnostic, build_binding_layers, config_options_from_json, find_preset_role,
    find_workflow_role_binding, normalize_role_key, parse_workflow, parse_workflow_yaml,
    resolve_binding_layers, resolve_loop_actor_role, resolve_step_role, save_workflow,
    validate_definition, validate_workflow, validate_workflow_with_db,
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

fn build_workflow_yaml(team: &str, roles: &str, steps: &str) -> String {
    let mut out = String::from(
        "apiVersion: helix.workflow/v1\nid: binding-check\nname: Binding Check\nversion: 1\nmode: strict\n",
    );
    if !team.is_empty() {
        out.push_str("team:\n");
        out.push_str(team);
    }
    if !roles.is_empty() {
        out.push_str("roles:\n");
        out.push_str(roles);
    }
    out.push_str("stages:\n  - id: work\n    name: Work\n    steps:\n");
    out.push_str(steps);
    out
}

fn agent_step(id: &str, role: Option<&str>, extra: &str) -> String {
    let mut out = format!(
        "      - id: {id}\n        kind: agent\n        title: {id} title\n        prompt: \"Do the work\"\n"
    );
    if let Some(role) = role {
        out.push_str(&format!("        role: {role}\n"));
    }
    out.push_str(extra);
    out
}

fn loop_step(
    role: Option<&str>,
    step_extra: &str,
    evaluator_extra: &str,
    optimizer_extra: &str,
) -> String {
    let mut out = String::from(
        "      - id: review_loop\n        kind: loop\n        title: Review Loop\n        maxIterations: 2\n",
    );
    if let Some(role) = role {
        out.push_str(&format!("        role: {role}\n"));
    }
    out.push_str(step_extra);
    out.push_str("        evaluator:\n          prompt: \"Evaluate the work\"\n");
    out.push_str(evaluator_extra);
    out.push_str("        optimizer:\n          prompt: \"Fix the work\"\n");
    out.push_str(optimizer_extra);
    out
}

fn codes(diags: &[WorkflowValidationDiagnostic]) -> Vec<&str> {
    diags.iter().map(|d| d.code.as_str()).collect()
}

fn find_diag<'a>(
    diags: &'a [WorkflowValidationDiagnostic],
    code: &str,
) -> Option<&'a WorkflowValidationDiagnostic> {
    diags.iter().find(|d| d.code == code)
}

struct ValidationFixture {
    db: Db,
    tmp: TempDir,
    claude: AgentConnection,
    gemini: AgentConnection,
    unprobed: AgentConnection,
    no_model: AgentConnection,
    project: Project,
    preset: TeamPreset,
}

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

async fn setup_validation_fixture() -> ValidationFixture {
    let db = init_memory_db().await.expect("init memory db");
    seed_remote_worker_node(&db).await;
    let tmp = TempDir::new("helix-workflow-bindings");

    let claude = seed_agent(&db, "Claude Code").await;
    seed_catalog(
        &db,
        &claude.id,
        &model_catalog(
            "model",
            "claude-sonnet-4-5",
            &[
                ("claude-opus-4-5", "Claude Opus 4.5"),
                ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
            ],
        ),
    )
    .await;

    let gemini = seed_agent(&db, "Gemini CLI").await;
    seed_catalog(
        &db,
        &gemini.id,
        &model_catalog(
            "model",
            "gemini-2.5-flash",
            &[
                ("gemini-2.5-pro", "Gemini 2.5 Pro"),
                ("gemini-2.5-flash", "Gemini 2.5 Flash"),
            ],
        ),
    )
    .await;

    let unprobed = seed_agent(&db, "Unprobed Agent").await;

    let no_model = seed_agent(&db, "Modes Only Agent").await;
    seed_catalog(&db, &no_model.id, &mode_only_catalog()).await;

    // Two connections sharing the same exact name to exercise ambiguity errors.
    seed_agent(&db, "Dup Agent").await;
    seed_agent(&db, "Dup Agent").await;

    let project = service::create_project(
        &db,
        "Bindings Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    let preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Review Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Reviewer".to_string(),
                agent_connection_id: Some(claude.id.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::from([(
                    "model".to_string(),
                    "Claude Opus 4.5".to_string(),
                )]),
                instructions: String::new(),
                enabled: true,
                target_node_id: None,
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
    .expect("create review preset");

    ValidationFixture {
        db,
        tmp,
        claude,
        gemini,
        unprobed,
        no_model,
        project,
        preset,
    }
}

// ---------------------------------------------------------------------------
// 1. Schema / parser round-trip
// ---------------------------------------------------------------------------

#[test]
fn schema_yaml_roundtrip_preserves_role_bindings_models_and_team_defaults() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: role-bindings
name: Role Bindings
version: 1
mode: strict
team:
  preset: full-stack
  defaultAgentConnectionId: agent-default
  defaultModel: default-model
roles:
  reviewer:
    agentConnectionId: agent-claude
    model: claude-opus
    configOptions:
      effort: high
  code-reviewer:
    agentConnectionId: agent-gemini
    model: gemini-pro
    configOptions:
      model: legacy-role-model
stages:
  - id: build
    name: Build
    steps:
      - id: implement
        kind: agent
        title: Implement
        role: implementer
        agentConnectionId: agent-gemini
        model: gemini-flash
        configOptions:
          model: legacy-step-model
          mode: auto
        prompt: "Implement it"
      - id: review_loop
        kind: loop
        title: Review Loop
        role: reviewer
        agentConnectionId: agent-claude
        model: claude-sonnet
        targetNodeId: node-remote-1
        configOptions:
          effort: high
          thought_level: medium
        maxIterations: 2
        evaluator:
          role: reviewer
          agentConnectionId: agent-claude
          model: claude-opus
          configOptions:
            model: legacy-evaluator-model
          prompt: "Review"
          outputs:
            verdict:
              type: string
        optimizer:
          role: implementer
          agentConnectionId: agent-gemini
          model: gemini-flash
          prompt: "Fix"
"#;

    let parsed = parse_workflow_yaml(yaml).expect("parse yaml");
    let def = parsed.definition;

    assert_eq!(
        def.team
            .as_ref()
            .and_then(|t| t.default_agent_connection_id.as_deref()),
        Some("agent-default")
    );
    assert_eq!(
        def.team.as_ref().and_then(|t| t.default_model.as_deref()),
        Some("default-model")
    );

    let reviewer = def.roles.get("reviewer").expect("reviewer role binding");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some("agent-claude")
    );
    assert_eq!(reviewer.model.as_deref(), Some("claude-opus"));
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    let code_reviewer = def
        .roles
        .get("code-reviewer")
        .expect("code-reviewer role binding");
    assert_eq!(code_reviewer.model.as_deref(), Some("gemini-pro"));
    assert_eq!(
        code_reviewer
            .config_options
            .get("model")
            .map(String::as_str),
        Some("legacy-role-model")
    );

    let implement = &def.stages[0].steps[0];
    assert_eq!(
        implement.agent_connection_id.as_deref(),
        Some("agent-gemini")
    );
    assert_eq!(implement.model.as_deref(), Some("gemini-flash"));
    assert_eq!(
        implement.config_options.get("model").map(String::as_str),
        Some("legacy-step-model")
    );
    assert_eq!(
        implement.config_options.get("mode").map(String::as_str),
        Some("auto")
    );

    let review_loop = &def.stages[0].steps[1];
    assert_eq!(review_loop.role.as_deref(), Some("reviewer"));
    assert_eq!(
        review_loop.agent_connection_id.as_deref(),
        Some("agent-claude")
    );
    assert_eq!(review_loop.model.as_deref(), Some("claude-sonnet"));
    assert_eq!(
        review_loop.target_node_id.as_deref(),
        Some("node-remote-1")
    );
    assert_eq!(
        review_loop.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        review_loop
            .config_options
            .get("thought_level")
            .map(String::as_str),
        Some("medium")
    );
    let evaluator = review_loop.evaluator.as_ref().expect("evaluator");
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some("agent-claude")
    );
    assert_eq!(evaluator.model.as_deref(), Some("claude-opus"));
    assert_eq!(
        evaluator.config_options.get("model").map(String::as_str),
        Some("legacy-evaluator-model")
    );
    let optimizer = review_loop.optimizer.as_ref().expect("optimizer");
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some("agent-gemini")
    );
    assert_eq!(optimizer.model.as_deref(), Some("gemini-flash"));

    let diags = validate_definition(&def);
    assert!(
        !diags
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Error),
        "expected valid definition, got: {:?}",
        diags
    );
    let static_result = validate_workflow(yaml, Some(WorkflowFormat::Yaml));
    assert!(
        static_result.valid,
        "pure static validation: {:?}",
        static_result.diagnostics
    );
    assert!(static_result.definition.is_some());

    // YAML round-trip preserves every field.
    let serialized_yaml = serde_yaml::to_string(&def).expect("serialize yaml");
    let reparsed_yaml = parse_workflow_yaml(&serialized_yaml).expect("reparse yaml");
    assert_eq!(reparsed_yaml.definition, def);

    // JSON round-trip preserves every field and uses camelCase keys.
    let serialized_json = serde_json::to_value(&def).expect("serialize json");
    let from_json: WorkflowDefinition =
        serde_json::from_value(serialized_json.clone()).expect("deserialize json");
    assert_eq!(from_json, def);
    assert_eq!(
        serialized_json["roles"]["reviewer"]["agentConnectionId"],
        json!("agent-claude")
    );
    assert_eq!(
        serialized_json["roles"]["reviewer"]["configOptions"]["effort"],
        json!("high")
    );
    assert_eq!(
        serialized_json["roles"]["code-reviewer"]["configOptions"]["model"],
        json!("legacy-role-model")
    );
    assert_eq!(
        serialized_json["team"]["defaultAgentConnectionId"],
        json!("agent-default")
    );
    assert_eq!(
        serialized_json["team"]["defaultModel"],
        json!("default-model")
    );
    assert_eq!(
        serialized_json["stages"][0]["steps"][0]["model"],
        json!("gemini-flash")
    );
    assert_eq!(
        serialized_json["stages"][0]["steps"][1]["targetNodeId"],
        json!("node-remote-1")
    );
    assert_eq!(
        serialized_json["stages"][0]["steps"][1]["configOptions"]["effort"],
        json!("high")
    );
    assert_eq!(
        serialized_json["stages"][0]["steps"][1]["evaluator"]["agentConnectionId"],
        json!("agent-claude")
    );
    assert_eq!(
        serialized_json["stages"][0]["steps"][1]["optimizer"]["model"],
        json!("gemini-flash")
    );
    assert!(serialized_json["roles"]["reviewer"]["agent_connection_id"].is_null());
    assert!(serialized_json["team"]["default_model"].is_null());
}

#[test]
fn schema_omits_absent_and_empty_new_fields() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: minimal-flow
name: Minimal
version: 1
team:
  preset: default
stages:
  - id: s
    name: S
    steps:
      - id: do_it
        kind: agent
        title: Do It
        prompt: "Do it"
      - id: loop_it
        kind: loop
        title: Loop It
        maxIterations: 2
        evaluator:
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#;
    let def = parse_workflow_yaml(yaml).expect("parse").definition;
    let value = serde_json::to_value(&def).expect("serialize");
    assert!(
        value.get("roles").is_none(),
        "empty roles map must be omitted"
    );
    assert!(value["team"].get("defaultAgentConnectionId").is_none());
    assert!(value["team"].get("defaultModel").is_none());
    assert!(value["stages"][0]["steps"][0].get("model").is_none());
    assert!(
        value["stages"][0]["steps"][1]["evaluator"]
            .get("model")
            .is_none()
    );
    assert!(
        value["stages"][0]["steps"][1]["optimizer"]
            .get("model")
            .is_none()
    );

    let blank_binding = WorkflowRoleBinding {
        agent_connection_id: Some("   ".to_string()),
        agent_kind: Some("   ".to_string()),
        agent_name: Some("".to_string()),
        model: Some("".to_string()),
        config_options: BTreeMap::new(),
    };
    assert_eq!(serde_json::to_value(blank_binding).unwrap(), json!({}));
}

#[test]
fn markdown_parses_roles_models_and_agent_bindings_for_frontmatter_and_steps() {
    let markdown = r#"---
apiVersion: helix.workflow/v1
id: md-bindings
name: MD Bindings
version: 1
mode: strict
team:
  defaultAgentConnectionId: agent-default
  defaultModel: default-model
roles:
  reviewer:
    agentConnectionId: agent-claude
    model: claude-opus
    configOptions:
      effort: high
---

## Stage: work — Work

## Step: implement (agent)
role: implementer
agentConnectionId: agent-gemini
model: gemini-flash
configOptions:
  mode: auto
  model: legacy-step

Implement the feature.

## Step: review_loop (loop)
role: reviewer
maxIterations: 2
evaluator:
  role: reviewer
  agentConnectionId: agent-claude
  model: claude-opus
  prompt: "Review the change"
optimizer:
  role: implementer
  agentConnectionId: agent-gemini
  model: gemini-flash
  prompt: "Fix the findings"
"#;

    let parsed = parse_workflow(markdown, Some(WorkflowFormat::Markdown)).expect("parse markdown");
    let def = &parsed.definition;

    let reviewer = def
        .roles
        .get("reviewer")
        .expect("frontmatter reviewer role");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some("agent-claude")
    );
    assert_eq!(reviewer.model.as_deref(), Some("claude-opus"));
    assert_eq!(
        reviewer.config_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert_eq!(
        def.team
            .as_ref()
            .and_then(|t| t.default_agent_connection_id.as_deref()),
        Some("agent-default")
    );
    assert_eq!(
        def.team.as_ref().and_then(|t| t.default_model.as_deref()),
        Some("default-model")
    );

    assert_eq!(def.stages.len(), 1);
    assert_eq!(def.stages[0].id, "work");
    assert_eq!(def.stages[0].name, "Work");
    assert_eq!(def.stages[0].steps.len(), 2);

    let implement = &def.stages[0].steps[0];
    assert_eq!(implement.id, "implement");
    assert_eq!(implement.role.as_deref(), Some("implementer"));
    assert_eq!(
        implement.agent_connection_id.as_deref(),
        Some("agent-gemini")
    );
    assert_eq!(implement.model.as_deref(), Some("gemini-flash"));
    assert_eq!(
        implement.config_options.get("mode").map(String::as_str),
        Some("auto")
    );
    assert_eq!(
        implement.config_options.get("model").map(String::as_str),
        Some("legacy-step")
    );
    assert_eq!(implement.prompt.as_deref(), Some("Implement the feature."));

    let review_loop = &def.stages[0].steps[1];
    assert_eq!(
        review_loop.kind,
        helix_core::workflows::WorkflowStepKind::Loop
    );
    let evaluator = review_loop.evaluator.as_ref().expect("evaluator");
    assert_eq!(evaluator.role.as_deref(), Some("reviewer"));
    assert_eq!(
        evaluator.agent_connection_id.as_deref(),
        Some("agent-claude")
    );
    assert_eq!(evaluator.model.as_deref(), Some("claude-opus"));
    assert_eq!(evaluator.prompt, "Review the change");
    let optimizer = review_loop.optimizer.as_ref().expect("optimizer");
    assert_eq!(optimizer.role.as_deref(), Some("implementer"));
    assert_eq!(
        optimizer.agent_connection_id.as_deref(),
        Some("agent-gemini")
    );
    assert_eq!(optimizer.model.as_deref(), Some("gemini-flash"));
    assert_eq!(optimizer.prompt, "Fix the findings");

    // Line mapping covers frontmatter roles and step/loop metadata.
    for path in [
        "roles.reviewer",
        "roles.reviewer.agentConnectionId",
        "roles.reviewer.model",
        "team.defaultAgentConnectionId",
        "team.defaultModel",
        "stages[0].steps[0].model",
        "stages[0].steps[0].agentConnectionId",
        "stages[0].steps[1].evaluator.model",
        "stages[0].steps[1].evaluator.agentConnectionId",
        "stages[0].steps[1].optimizer.model",
    ] {
        let line = parsed.line_map.get(path).copied();
        assert!(
            line.is_some() && line.unwrap() > 0,
            "missing line mapping for {}: {:?}",
            path,
            parsed.line_map
        );
    }

    let diags = validate_definition(def);
    assert!(
        !diags
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Error),
        "expected valid markdown definition, got: {:?}",
        diags
    );

    // Definition-level round-trip after Markdown parse.
    let json = serde_json::to_string(def).expect("serialize");
    let from_json: WorkflowDefinition = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(&from_json, def);
}

#[test]
fn parser_precheck_rejects_invalid_role_keys_model_types_and_normalized_collisions() {
    let invalid_role_key = build_workflow_yaml(
        "",
        "  bad key:\n    model: x\n",
        &agent_step("do_work", Some("implementer"), ""),
    );
    let err = parse_workflow_yaml(&invalid_role_key).expect_err("invalid role key");
    let diag =
        find_diag(&err.diagnostics, "INVALID_ROLE_KEY").expect("INVALID_ROLE_KEY diagnostic");
    assert_eq!(diag.path, "roles.bad key");
    assert!(diag.line.is_some());

    let collision = format!(
        "apiVersion: helix.workflow/v1\nid: collision\nname: Collision\nroles:\n  code-reviewer:\n    model: one\n  code_reviewer:\n    model: two\nstages:\n  - id: work\n    name: Work\n    steps:\n{}",
        agent_step("do_work", Some("implementer"), "")
    );
    let err = parse_workflow_yaml(&collision).expect_err("normalized collision");
    let diag =
        find_diag(&err.diagnostics, "DUPLICATE_ROLE_KEY").expect("DUPLICATE_ROLE_KEY diagnostic");
    assert_eq!(diag.path, "roles.code_reviewer");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("code-reviewer"));

    let role_model_type = build_workflow_yaml(
        "",
        "  reviewer:\n    model: 123\n",
        &agent_step("do_work", Some("reviewer"), ""),
    );
    let err = parse_workflow_yaml(&role_model_type).expect_err("role model type");
    let diag = find_diag(&err.diagnostics, "INVALID_MODEL").expect("INVALID_MODEL diagnostic");
    assert_eq!(diag.path, "roles.reviewer.model");
    assert!(diag.line.is_some());

    let step_model_type = build_workflow_yaml(
        "",
        "",
        &agent_step("do_work", Some("implementer"), "        model: [a, b]\n"),
    );
    let err = parse_workflow_yaml(&step_model_type).expect_err("step model type");
    let diag = find_diag(&err.diagnostics, "INVALID_MODEL").expect("INVALID_MODEL diagnostic");
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.line.is_some());

    let evaluator_model_type =
        build_workflow_yaml("", "", &loop_step(None, "", "          model: 42\n", ""));
    let err = parse_workflow_yaml(&evaluator_model_type).expect_err("evaluator model type");
    let diag = find_diag(&err.diagnostics, "INVALID_MODEL").expect("INVALID_MODEL diagnostic");
    assert_eq!(diag.path, "stages[0].steps[0].evaluator.model");
    assert!(diag.line.is_some());

    let team_model_type = build_workflow_yaml(
        "  defaultModel: [bad]\n",
        "",
        &agent_step("do_work", Some("implementer"), ""),
    );
    let err = parse_workflow_yaml(&team_model_type).expect_err("team model type");
    let diag = find_diag(&err.diagnostics, "INVALID_MODEL").expect("INVALID_MODEL diagnostic");
    assert_eq!(diag.path, "team.defaultModel");
    assert!(diag.line.is_some());

    // Static validation on programmatic definitions catches the same issues.
    let programmatic: WorkflowDefinition = serde_json::from_value(json!({
        "apiVersion": "helix.workflow/v1",
        "id": "programmatic",
        "name": "Programmatic",
        "roles": {
            "bad key": { "model": "x" },
            "code-reviewer": { "model": "a" },
            "code_reviewer": { "model": "b" }
        },
        "stages": [{
            "id": "work",
            "name": "Work",
            "steps": [{
                "id": "do_work",
                "kind": "agent",
                "title": "Do Work",
                "prompt": "Do the work"
            }]
        }]
    }))
    .expect("deserialize definition");
    let diags = validate_definition(&programmatic);
    assert!(
        find_diag(&diags, "INVALID_ROLE_KEY").is_some(),
        "diags={:?}",
        diags
    );
    assert!(
        find_diag(&diags, "DUPLICATE_ROLE_KEY").is_some(),
        "diags={:?}",
        diags
    );
}

#[test]
fn yaml_line_map_distinguishes_first_class_and_config_option_models() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: line-map
name: Line Map
roles:
  reviewer:
    configOptions:
      model: nested-role-model
    model: outer-role-model
stages:
  - id: work
    name: Work
    steps:
      - id: do_work
        kind: agent
        title: Do Work
        configOptions:
          model: nested-step-model
        model: outer-step-model
        prompt: "Do the work"
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        evaluator:
          prompt: "Review"
          configOptions:
            model: nested-eval-model
          model: outer-eval-model
        optimizer:
          prompt: "Fix"
"#;
    let line_of = |needle: &str| -> usize {
        yaml.lines()
            .position(|line| line.contains(needle))
            .map(|idx| idx + 1)
            .unwrap_or_else(|| panic!("missing line containing '{}'", needle))
    };
    let parsed = parse_workflow_yaml(yaml).expect("parse");
    let map = &parsed.line_map;
    assert_eq!(
        map.get("roles.reviewer.configOptions.model"),
        Some(&line_of("nested-role-model"))
    );
    assert_eq!(
        map.get("roles.reviewer.model"),
        Some(&line_of("outer-role-model"))
    );
    assert_eq!(
        map.get("stages[0].steps[0].configOptions.model"),
        Some(&line_of("nested-step-model"))
    );
    assert_eq!(
        map.get("stages[0].steps[0].model"),
        Some(&line_of("outer-step-model"))
    );
    assert_eq!(
        map.get("stages[0].steps[1].evaluator.configOptions.model"),
        Some(&line_of("nested-eval-model"))
    );
    assert_eq!(
        map.get("stages[0].steps[1].evaluator.model"),
        Some(&line_of("outer-eval-model"))
    );
}

// ---------------------------------------------------------------------------
// 2. Shared resolver / helper units
// ---------------------------------------------------------------------------

#[test]
fn role_helpers_normalize_lookup_and_parse_config_option_json() {
    assert_eq!(normalize_role_key(" Code-Reviewer "), "code_reviewer");
    assert_eq!(normalize_role_key("reviewer"), "reviewer");

    let step_yaml = "apiVersion: helix.workflow/v1\nid: s\nname: S\nstages:\n  - id: st\n    name: St\n    steps:\n      - id: a\n        kind: agent\n        title: A\n        prompt: p\n      - id: b\n        kind: agent\n        title: B\n        role: ' Reviewer '\n        prompt: p\n      - id: l\n        kind: loop\n        title: L\n        maxIterations: 2\n        evaluator:\n          prompt: e\n        optimizer:\n          prompt: f\n";
    let def = parse_workflow_yaml(step_yaml).expect("parse").definition;
    assert_eq!(
        resolve_step_role(&def.stages[0].steps[0]),
        DEFAULT_IMPLEMENTER_ROLE
    );
    assert_eq!(resolve_step_role(&def.stages[0].steps[1]), "reviewer");

    let loop_step = &def.stages[0].steps[2];
    let evaluator = loop_step.evaluator.as_ref().unwrap();
    let optimizer = loop_step.optimizer.as_ref().unwrap();
    assert_eq!(
        resolve_loop_actor_role(evaluator, loop_step, DEFAULT_REVIEWER_ROLE),
        "reviewer"
    );
    assert_eq!(
        resolve_loop_actor_role(optimizer, loop_step, DEFAULT_IMPLEMENTER_ROLE),
        "implementer"
    );

    let mut with_role = loop_step.clone();
    with_role.role = Some("Quality-Gate".to_string());
    assert_eq!(
        resolve_loop_actor_role(evaluator, &with_role, DEFAULT_REVIEWER_ROLE),
        "quality_gate"
    );
    let mut evaluator_with_role = evaluator.clone();
    evaluator_with_role.role = Some("Reviewer".to_string());
    assert_eq!(
        resolve_loop_actor_role(&evaluator_with_role, &with_role, DEFAULT_REVIEWER_ROLE),
        "reviewer"
    );

    let roles = BTreeMap::from([(
        "Code-Reviewer".to_string(),
        WorkflowRoleBinding {
            model: Some("m".to_string()),
            ..Default::default()
        },
    )]);
    let (orig_key, binding) = find_workflow_role_binding(&roles, "code_reviewer").expect("lookup");
    assert_eq!(orig_key, "Code-Reviewer");
    assert_eq!(binding.model.as_deref(), Some("m"));

    let preset_roles = vec![TeamRoleConfig {
        role: "Code-Reviewer".to_string(),
        label: "Code Reviewer".to_string(),
        agent_connection_id: Some("agent-1".to_string()),
        agent_kind: None,
        agent_name: None,
        config_options: HashMap::new(),
        instructions: String::new(),
        enabled: true,
        target_node_id: None,
    }];
    assert_eq!(
        find_preset_role(&preset_roles, "code_reviewer").map(|r| r.role.as_str()),
        Some("Code-Reviewer")
    );

    let parsed_options = config_options_from_json(
        r#"{"model":"  claude-opus  ","effort":"high","empty":"   ","ignored":12}"#,
    );
    assert_eq!(
        parsed_options.get("model").map(String::as_str),
        Some("claude-opus")
    );
    assert_eq!(
        parsed_options.get("effort").map(String::as_str),
        Some("high")
    );
    assert!(!parsed_options.contains_key("empty"));
    assert!(!parsed_options.contains_key("ignored"));
    assert!(config_options_from_json("not json").is_empty());
}

// ---------------------------------------------------------------------------
// 3. Precedence resolver matrix
// ---------------------------------------------------------------------------

fn resolver_matrix_definition() -> WorkflowDefinition {
    let yaml = r#"apiVersion: helix.workflow/v1
id: matrix
name: Matrix
team:
  defaultAgentConnectionId: team-agent
  defaultModel: team-model
roles:
  reviewer:
    agentConnectionId: wf-role-agent
    model: wf-role-model
    configOptions:
      k_role: role
      effort: role-effort
stages:
  - id: s
    name: S
    steps:
      - id: step
        kind: agent
        title: Step
        role: reviewer
        agentConnectionId: step-agent
        model: step-model
        configOptions:
          k_step: step
          model: legacy-step
          effort: step-effort
        prompt: do
      - id: loop
        kind: loop
        title: Loop
        maxIterations: 2
        role: reviewer
        agentConnectionId: parent-step-agent
        model: parent-step-model
        configOptions:
          k_parent: parent
        evaluator:
          role: reviewer
          agentConnectionId: loop-evaluator-agent
          model: loop-evaluator-model
          configOptions:
            model: legacy-loop-evaluator
          prompt: eval
        optimizer:
          role: implementer
          prompt: fix
"#;
    parse_workflow_yaml(yaml).expect("parse matrix").definition
}

fn preset_role() -> TeamRoleConfig {
    TeamRoleConfig {
        role: "reviewer".to_string(),
        label: "Reviewer".to_string(),
        agent_connection_id: Some("preset-agent".to_string()),
        agent_kind: None,
        agent_name: None,
        config_options: HashMap::from([
            ("model".to_string(), "preset-model".to_string()),
            ("k_preset".to_string(), "preset".to_string()),
            ("effort".to_string(), "preset-effort".to_string()),
        ]),
        instructions: String::new(),
        enabled: true,
        target_node_id: None,
    }
}

fn run_options() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("model".to_string(), "run-model".to_string()),
        ("k_run".to_string(), "run".to_string()),
        ("effort".to_string(), "run-effort".to_string()),
    ])
}

fn runtime_options() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("model".to_string(), "runtime-model".to_string()),
        ("k_runtime".to_string(), "runtime".to_string()),
        ("effort".to_string(), "runtime-effort".to_string()),
    ])
}

fn agent_default_options() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("model".to_string(), "agent-default-model".to_string()),
        ("k_agent".to_string(), "agent-default".to_string()),
        ("effort".to_string(), "agent-default-effort".to_string()),
    ])
}

#[test]
fn resolver_agent_precedence_contract_matrix() {
    let def = resolver_matrix_definition();
    let step = &def.stages[0].steps[0];
    let (role_key, role_binding) = find_workflow_role_binding(&def.roles, "reviewer").unwrap();
    let preset = preset_role();

    let full_layers = build_binding_layers(&BindingLayerRequest {
        loop_spec: None,
        step: Some(step),
        workflow_role: Some((role_key, role_binding)),
        preset_role: Some(&preset),
        run_agent_connection_id: Some("run-agent"),
        run_config_options: Some(&run_options()),
        team_defaults: def.team.as_ref(),
        runtime_agent_connection_id: Some("runtime-agent"),
        runtime_config_options: Some(&runtime_options()),
        project_agent_connection_id: None,
        project_config_options: None,
        agent_default_config_options: Some(&agent_default_options()),
        global_default_agent_connection_id: None,
    });
    let sources: Vec<&BindingSource> = full_layers.iter().map(|l| &l.source).collect();
    assert_eq!(
        sources,
        vec![
            &BindingSource::Step,
            &BindingSource::WorkflowRole("reviewer".to_string()),
            &BindingSource::PresetRole("reviewer".to_string()),
            &BindingSource::RunDefaults,
            &BindingSource::TeamDefaults,
            &BindingSource::RuntimeDefaults,
            &BindingSource::AgentDefault,
        ]
    );

    // Step override wins.
    let resolved = resolve_binding_layers(&full_layers, None);
    assert_eq!(resolved.agent_connection_id.as_deref(), Some("step-agent"));
    assert_eq!(resolved.agent_source, Some(BindingSource::Step));
    assert_eq!(resolved.explicit_model.as_deref(), Some("step-model"));
    assert_eq!(resolved.model_source, Some(BindingSource::Step));

    // Step layer drops its agent override -> workflow role binding wins.
    let mut layers = full_layers.clone();
    layers[0].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("wf-role-agent")
    );
    assert_eq!(
        resolved.agent_source,
        Some(BindingSource::WorkflowRole("reviewer".to_string()))
    );

    // Workflow role agent missing -> preset role wins.
    layers[1].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("preset-agent")
    );
    assert_eq!(
        resolved.agent_source,
        Some(BindingSource::PresetRole("reviewer".to_string()))
    );

    // Preset agent missing -> run launch default wins.
    layers[2].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.agent_connection_id.as_deref(), Some("run-agent"));
    assert_eq!(resolved.agent_source, Some(BindingSource::RunDefaults));

    // Run default missing -> workflow team default wins.
    layers[3].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.agent_connection_id.as_deref(), Some("team-agent"));
    assert_eq!(resolved.agent_source, Some(BindingSource::TeamDefaults));

    // Team default missing -> runtime session/project default wins.
    layers[4].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("runtime-agent")
    );
    assert_eq!(resolved.agent_source, Some(BindingSource::RuntimeDefaults));

    // Runtime default removed -> no agent from agent-default config layer.
    layers[5].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.agent_connection_id, None);
    assert_eq!(resolved.agent_source, None);
}

#[test]
fn resolver_model_precedence_first_class_model_and_config_option_merge() {
    let def = resolver_matrix_definition();
    let step = &def.stages[0].steps[0];
    let (role_key, role_binding) = find_workflow_role_binding(&def.roles, "reviewer").unwrap();
    let preset = preset_role();

    let full_layers = build_binding_layers(&BindingLayerRequest {
        loop_spec: None,
        step: Some(step),
        workflow_role: Some((role_key, role_binding)),
        preset_role: Some(&preset),
        run_agent_connection_id: Some("run-agent"),
        run_config_options: Some(&run_options()),
        team_defaults: def.team.as_ref(),
        runtime_agent_connection_id: Some("runtime-agent"),
        runtime_config_options: Some(&runtime_options()),
        project_agent_connection_id: None,
        project_config_options: None,
        agent_default_config_options: Some(&agent_default_options()),
        global_default_agent_connection_id: None,
    });
    assert_eq!(full_layers.len(), 7);

    // First-class model wins over legacy configOptions.model inside the same layer.
    let resolved = resolve_binding_layers(&full_layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("step-model"));
    assert_eq!(resolved.model_source, Some(BindingSource::Step));
    assert_eq!(resolved.model_source_config_key, None);
    assert_eq!(resolved.resolved_model(), Some("step-model"));
    assert_eq!(resolved.model_option_id, "model");
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("step-model")
    );
    assert!(!resolved.config_options.contains_key("legacy-step"));

    // Config options merge low -> high; role config beats run config.
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("step-effort")
    );
    assert_eq!(
        resolved.config_options.get("k_step").map(String::as_str),
        Some("step")
    );
    assert_eq!(
        resolved.config_options.get("k_role").map(String::as_str),
        Some("role")
    );
    assert_eq!(
        resolved.config_options.get("k_run").map(String::as_str),
        Some("run")
    );
    assert_eq!(
        resolved.config_options.get("k_runtime").map(String::as_str),
        Some("runtime")
    );
    assert_eq!(
        resolved.config_options.get("k_agent").map(String::as_str),
        Some("agent-default")
    );
    assert_eq!(
        resolved.config_options.get("k_preset").map(String::as_str),
        Some("preset")
    );

    // Step layer without first-class model: legacy step configOptions.model is step layer's model
    // and still beats the lower workflow-role first-class model (layer precedence per field).
    let mut layers = full_layers.clone();
    layers[0].model = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("legacy-step"));
    assert_eq!(resolved.model_source, Some(BindingSource::Step));
    assert_eq!(resolved.model_source_config_key.as_deref(), Some("model"));

    // Step layer drops all model declarations -> workflow role first-class model wins.
    layers[0].config_options.remove("model");
    // Remaining step config options still win at the step layer (step effort beats role effort).
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("wf-role-model"));
    assert_eq!(
        resolved.model_source,
        Some(BindingSource::WorkflowRole("reviewer".to_string()))
    );
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("step-effort")
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("wf-role-model")
    );

    // With the step layer empty, role config beats run config (run no longer overwrites role bindings).
    layers[0].config_options.clear();
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("wf-role-model"));
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("role-effort")
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("wf-role-model")
    );
    assert!(!resolved.config_options.contains_key("k_step"));

    // Workflow role model removed -> preset role configOptions.model wins over run config model.
    layers[1].model = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("preset-model"));
    assert_eq!(
        resolved.model_source,
        Some(BindingSource::PresetRole("reviewer".to_string()))
    );

    // Preset model removed -> run launch configOptions.model wins.
    layers[2].config_options.remove("model");
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("run-model"));
    assert_eq!(resolved.model_source, Some(BindingSource::RunDefaults));
    assert_eq!(resolved.model_source_config_key.as_deref(), Some("model"));

    // Run model removed -> workflow team defaultModel wins.
    layers[3].config_options.remove("model");
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model.as_deref(), Some("team-model"));
    assert_eq!(resolved.model_source, Some(BindingSource::TeamDefaults));

    // Team model removed -> no explicit model; runtime/agent-default model keys are implicit.
    layers[4].model = None;
    layers[4].agent_connection_id = None;
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(resolved.explicit_model, None);
    assert_eq!(resolved.model_source, None);
    assert_eq!(resolved.model_status, ModelStatus::Default);
    assert_eq!(resolved.resolved_model(), None);
    assert!(!resolved.config_options.contains_key("model"));
    assert_eq!(
        resolved.config_options.get("k_run").map(String::as_str),
        Some("run")
    );
    assert_eq!(
        resolved.config_options.get("k_runtime").map(String::as_str),
        Some("runtime")
    );
    assert_eq!(
        resolved.config_options.get("k_agent").map(String::as_str),
        Some("agent-default")
    );
}

#[test]
fn resolver_loop_precedence_loop_substep_over_parent_step_and_role() {
    let def = resolver_matrix_definition();
    let step = &def.stages[0].steps[1];
    let evaluator = step.evaluator.as_ref().expect("evaluator");
    let (role_key, role_binding) = find_workflow_role_binding(&def.roles, "reviewer").unwrap();
    let preset = preset_role();

    let build = |spec: Option<&helix_core::workflows::LoopAgentSpec>| {
        build_binding_layers(&BindingLayerRequest {
            loop_spec: spec,
            step: Some(step),
            workflow_role: Some((role_key, role_binding)),
            preset_role: Some(&preset),
            run_agent_connection_id: Some("run-agent"),
            run_config_options: Some(&run_options()),
            team_defaults: def.team.as_ref(),
            runtime_agent_connection_id: Some("runtime-agent"),
            runtime_config_options: None,
            project_agent_connection_id: None,
            project_config_options: None,
            agent_default_config_options: None,
            global_default_agent_connection_id: None,
        })
    };

    let layers = build(Some(evaluator));
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("loop-evaluator-agent")
    );
    assert_eq!(resolved.agent_source, Some(BindingSource::LoopSpec));
    assert_eq!(
        resolved.explicit_model.as_deref(),
        Some("loop-evaluator-model")
    );
    assert_eq!(resolved.model_source, Some(BindingSource::LoopSpec));
    // First-class loop model beats legacy loop configOptions.model.
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("loop-evaluator-model")
    );

    // Loop substep without agent/model/config -> parent step layer wins.
    let mut bare_spec = evaluator.clone();
    bare_spec.agent_connection_id = None;
    bare_spec.model = None;
    bare_spec.config_options.clear();
    let mut layers = build(Some(&bare_spec));
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("parent-step-agent")
    );
    assert_eq!(resolved.agent_source, Some(BindingSource::Step));
    assert_eq!(
        resolved.explicit_model.as_deref(),
        Some("parent-step-model")
    );
    assert_eq!(resolved.model_source, Some(BindingSource::Step));
    assert_eq!(
        resolved.config_options.get("k_parent").map(String::as_str),
        Some("parent")
    );

    // Parent step without agent/model -> workflow role binding wins.
    layers[1].agent_connection_id = None;
    layers[1].model = None;
    layers[1].config_options.clear();
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.agent_connection_id.as_deref(),
        Some("wf-role-agent")
    );
    assert_eq!(resolved.explicit_model.as_deref(), Some("wf-role-model"));
    assert_eq!(
        resolved.model_source,
        Some(BindingSource::WorkflowRole("reviewer".to_string()))
    );
}

#[test]
fn resolver_catalog_statuses_detect_model_option_id_and_canonicalize_choices() {
    let make_step_layer = |model: Option<&str>, opts: &[(&str, &str)]| {
        let mut layer = AgentBindingLayer::new(BindingSource::Step);
        layer.model = model.map(str::to_string);
        layer.config_options = opts
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        layer
    };
    let catalog = model_catalog(
        "model",
        "claude-sonnet-4-5",
        &[
            ("claude-opus-4-5", "Claude Opus 4.5"),
            ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
        ],
    );

    // Friendly display name canonicalizes to catalog value.
    let layers = vec![make_step_layer(Some("Claude Opus 4.5"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(
        resolved.model_status,
        ModelStatus::Canonical {
            value: "claude-opus-4-5".to_string()
        }
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("claude-opus-4-5")
    );
    assert_eq!(resolved.resolved_model(), Some("claude-opus-4-5"));

    // Case-insensitive value match + unique prefix match.
    let layers = vec![make_step_layer(Some("CLAUDE-OPUS-4-5"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(resolved.resolved_model(), Some("claude-opus-4-5"));

    let layers = vec![make_step_layer(Some("claude son"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(resolved.resolved_model(), Some("claude-sonnet-4-5"));

    // Ambiguous prefix reports Ambiguous (never first-match); unknown model reports Unknown.
    let layers = vec![make_step_layer(Some("claude"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(
        resolved.model_status,
        ModelStatus::Ambiguous {
            raw: "claude".to_string(),
            matching_values: vec![
                "claude-opus-4-5".to_string(),
                "claude-sonnet-4-5".to_string(),
            ],
        }
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("claude")
    );

    let layers = vec![make_step_layer(Some("gpt-5"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    match resolved.model_status {
        ModelStatus::Unknown {
            raw: got,
            valid_values,
        } => {
            assert_eq!(got, "gpt-5");
            assert_eq!(valid_values, vec!["claude-opus-4-5", "claude-sonnet-4-5"]);
        }
        other => panic!("expected Unknown for 'gpt-5', got {:?}", other),
    }
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("gpt-5")
    );

    // Catalog unavailable -> raw preserved + CatalogUnavailable.
    let layers = vec![make_step_layer(Some("my-model"), &[])];
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.model_status,
        ModelStatus::CatalogUnavailable {
            raw: "my-model".to_string()
        }
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("my-model")
    );

    // Legacy devinVersion declaration keeps its legacy key when catalog is unavailable,
    // matching compile-time fallback pass-through.
    let layers = vec![make_step_layer(None, &[("devinVersion", "devin-1.5")])];
    let resolved = resolve_binding_layers(&layers, None);
    assert_eq!(
        resolved.model_status,
        ModelStatus::CatalogUnavailable {
            raw: "devin-1.5".to_string()
        }
    );
    assert_eq!(
        resolved.model_source_config_key.as_deref(),
        Some("devinVersion")
    );
    assert_eq!(
        resolved
            .config_options
            .get("devinVersion")
            .map(String::as_str),
        Some("devin-1.5")
    );
    assert!(!resolved.config_options.contains_key("model"));

    // Known catalog with no model option -> OptionUnavailable.
    let mode_only = mode_only_catalog();
    let layers = vec![make_step_layer(Some("my-model"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&mode_only));
    assert_eq!(
        resolved.model_status,
        ModelStatus::OptionUnavailable {
            raw: "my-model".to_string()
        }
    );

    // Catalog model option id detected via is_model_config_option (e.g. devinVersion).
    let devin_catalog = model_catalog(
        "devinVersion",
        "devin-1.0",
        &[("devin-1.0", "Devin 1.0"), ("devin-1.5", "Devin 1.5")],
    );
    let layers = vec![make_step_layer(Some("Devin 1.5"), &[])];
    let resolved = resolve_binding_layers(&layers, Some(&devin_catalog));
    assert_eq!(resolved.model_option_id, "devinVersion");
    assert_eq!(
        resolved.model_status,
        ModelStatus::Canonical {
            value: "devin-1.5".to_string()
        }
    );
    assert_eq!(
        resolved
            .config_options
            .get("devinVersion")
            .map(String::as_str),
        Some("devin-1.5")
    );
    assert!(!resolved.config_options.contains_key("model"));

    // Legacy configOptions.model maps to the detected catalog model option id as well.
    let layers = vec![make_step_layer(None, &[("model", "devin-1.0")])];
    let resolved = resolve_binding_layers(&layers, Some(&devin_catalog));
    assert_eq!(resolved.explicit_model.as_deref(), Some("devin-1.0"));
    assert_eq!(resolved.model_source_config_key.as_deref(), Some("model"));
    assert_eq!(
        resolved
            .config_options
            .get("devinVersion")
            .map(String::as_str),
        Some("devin-1.0")
    );
    assert!(!resolved.config_options.contains_key("model"));

    // No explicit model -> Default even with catalog model option present.
    let layers = vec![make_step_layer(None, &[("effort", "high")])];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(resolved.model_status, ModelStatus::Default);
    assert!(!resolved.config_options.contains_key("model"));
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("high")
    );

    // Agent connection defaults only contribute non-model config options and never model.
    let layers = vec![AgentBindingLayer::from_agent_defaults(
        &agent_default_options(),
    )];
    let resolved = resolve_binding_layers(&layers, Some(&catalog));
    assert_eq!(resolved.explicit_model, None);
    assert_eq!(resolved.model_status, ModelStatus::Default);
    assert_eq!(
        resolved.config_options.get("effort").map(String::as_str),
        Some("agent-default-effort")
    );
    assert!(!resolved.config_options.contains_key("model"));
}

#[test]
fn resolver_model_duplicate_display_names_are_ambiguous_and_unique_prefixes_canonicalize() {
    let catalog = model_catalog(
        "model",
        "homelab/auto",
        &[
            ("nvidia/deepseek-ai/deepseek-v4-flash", "DeepSeek V4 Flash"),
            ("lite/DeepSeek-V4-Flash", "DeepSeek V4 Flash"),
            ("homelab/auto", "Auto (Homelab)"),
            ("claude-opus-4-5", "Claude Opus 4.5"),
        ],
    );
    let make_step_layer = |model: &str| {
        let mut layer = AgentBindingLayer::new(BindingSource::Step);
        layer.model = Some(model.to_string());
        layer
    };

    // Duplicate display name -> Ambiguous (never first-match), raw kept in config options.
    let resolved =
        resolve_binding_layers(&[make_step_layer("DeepSeek V4 Flash")], Some(&catalog));
    assert_eq!(
        resolved.model_status,
        ModelStatus::Ambiguous {
            raw: "DeepSeek V4 Flash".to_string(),
            matching_values: vec![
                "nvidia/deepseek-ai/deepseek-v4-flash".to_string(),
                "lite/DeepSeek-V4-Flash".to_string(),
            ],
        }
    );
    assert_eq!(resolved.model_status.report_status(), "ambiguous");
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("DeepSeek V4 Flash")
    );

    // Exact value match canonicalizes as-is.
    let resolved = resolve_binding_layers(
        &[make_step_layer("nvidia/deepseek-ai/deepseek-v4-flash")],
        Some(&catalog),
    );
    assert_eq!(
        resolved.model_status,
        ModelStatus::Canonical {
            value: "nvidia/deepseek-ai/deepseek-v4-flash".to_string()
        }
    );

    // Case-insensitive value match canonicalizes to the catalog value.
    let resolved = resolve_binding_layers(
        &[make_step_layer("LITE/DEEPSEEK-V4-FLASH")],
        Some(&catalog),
    );
    assert_eq!(resolved.resolved_model(), Some("lite/DeepSeek-V4-Flash"));

    // Unique display-name prefix canonicalizes.
    let resolved = resolve_binding_layers(&[make_step_layer("Auto (Hom")], Some(&catalog));
    assert_eq!(
        resolved.model_status,
        ModelStatus::Canonical {
            value: "homelab/auto".to_string()
        }
    );

    // Ambiguous prefix shared by duplicate display names -> Ambiguous.
    let resolved = resolve_binding_layers(&[make_step_layer("DeepSeek")], Some(&catalog));
    match resolved.model_status {
        ModelStatus::Ambiguous {
            raw,
            matching_values,
        } => {
            assert_eq!(raw, "DeepSeek");
            assert_eq!(matching_values.len(), 2);
        }
        other => panic!(
            "expected Ambiguous for duplicate display-name prefix, got {:?}",
            other
        ),
    }

    // Unique value prefix canonicalizes.
    let resolved = resolve_binding_layers(&[make_step_layer("claude-opus")], Some(&catalog));
    assert_eq!(resolved.resolved_model(), Some("claude-opus-4-5"));

    // Catalog unavailable stays distinct (strict block vs fallback raw + MODEL_UNVERIFIED).
    let resolved = resolve_binding_layers(&[make_step_layer("anything")], None);
    assert_eq!(
        resolved.model_status,
        ModelStatus::CatalogUnavailable {
            raw: "anything".to_string()
        }
    );
    assert_eq!(resolved.model_status.report_status(), "unverified");
    assert_eq!(
        resolved.model_status.strict_error_code(),
        Some("AGENT_CATALOG_UNAVAILABLE")
    );
    assert_eq!(
        resolved.model_status.fallback_warning_code(),
        Some("MODEL_UNVERIFIED")
    );
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("anything")
    );
}

// ---------------------------------------------------------------------------
// 4. Catalog-aware validation with seeded persisted catalog rows
// ---------------------------------------------------------------------------

#[tokio::test]
async fn validation_db_resolves_agent_ids_names_and_friendly_model_names() {
    let fx = setup_validation_fixture().await;

    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n  implementer:\n    agentConnectionId: Gemini CLI\n    model: gemini-2.5-flash\n",
        fx.claude.id
    );
    let steps = format!(
        "{}{}",
        agent_step("implement", Some("implementer"), ""),
        agent_step("review", Some("reviewer"), "")
    );
    let yaml = build_workflow_yaml("", &roles, &steps);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(
        result.valid,
        "expected valid, got: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "expected no diagnostics, got: {:?}",
        result.diagnostics
    );
    let def = result.definition.expect("definition");
    assert_eq!(
        def.roles.get("reviewer").and_then(|r| r.model.as_deref()),
        Some("Claude Opus 4.5")
    );

    // Legacy configOptions.model canonicalizes through the same resolver path.
    let legacy_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    configOptions:\n      model: Claude Opus 4.5\n",
        fx.claude.id
    );
    let legacy_yaml = build_workflow_yaml(
        "",
        &legacy_roles,
        &agent_step("review", Some("reviewer"), ""),
    );
    let legacy_result =
        validate_workflow_with_db(&fx.db, &legacy_yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(legacy_result.valid, "diags={:?}", legacy_result.diagnostics);
    assert!(
        legacy_result.diagnostics.is_empty(),
        "diags={:?}",
        legacy_result.diagnostics
    );

    // Resolver canonicalizes friendly names against the persisted catalog.
    let options = service::load_agent_config_catalog_options(&fx.db, &fx.claude.id)
        .await
        .expect("persisted catalog");
    let layer =
        AgentBindingLayer::from_workflow_role("reviewer", def.roles.get("reviewer").unwrap());
    let resolved = resolve_binding_layers(&[layer], Some(&options));
    assert_eq!(resolved.resolved_model(), Some("claude-opus-4-5"));

    // Public service helper: exact id, exact unique name, unknown, ambiguous.
    let by_id = service::resolve_agent_connection_ref(&fx.db, &fx.claude.id)
        .await
        .expect("resolve by id");
    assert_eq!(by_id.id, fx.claude.id);
    let by_name = service::resolve_agent_connection_ref(&fx.db, "Gemini CLI")
        .await
        .expect("resolve unique name");
    assert_eq!(by_name.id, fx.gemini.id);
    match service::resolve_agent_connection_ref(&fx.db, "Missing Agent").await {
        Err(AgentRefError::NotFound { reference }) => assert_eq!(reference, "Missing Agent"),
        other => panic!("expected NotFound, got {:?}", other),
    }
    match service::resolve_agent_connection_ref(&fx.db, "Dup Agent").await {
        Err(AgentRefError::Ambiguous {
            reference,
            matching_ids,
        }) => {
            assert_eq!(reference, "Dup Agent");
            assert_eq!(matching_ids.len(), 2);
        }
        other => panic!("expected Ambiguous, got {:?}", other),
    }
}

#[tokio::test]
async fn validation_db_uuid_only_role_pin_retains_agent_and_loop_bindings() {
    let fx = setup_validation_fixture().await;
    let roles = format!("  reviewer:\n    agentConnectionId: {}\n", fx.claude.id);
    let steps = format!(
        "{}{}",
        agent_step("review", Some("reviewer"), ""),
        loop_step(Some("reviewer"), "", "", "")
    );
    let yaml = build_workflow_yaml("", &roles, &steps);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        result.diagnostics.is_empty(),
        "UUID-only role pin must validate without diagnostics: {:?}",
        result.diagnostics
    );
    let def = result.definition.expect("definition");
    let reviewer = def.roles.get("reviewer").expect("reviewer role binding");
    assert_eq!(
        reviewer.agent_connection_id.as_deref(),
        Some(fx.claude.id.as_str())
    );
    assert!(reviewer.agent_kind.is_none());
    assert!(reviewer.agent_name.is_none());
    assert!(reviewer.model.is_none());
}

#[tokio::test]
async fn validation_db_resolves_models_only_against_winning_agent_catalog() {
    let fx = setup_validation_fixture().await;
    let steps = agent_step(
        "do_work",
        Some("implementer"),
        &format!(
            "        agentConnectionId: {}\n        model: gemini-2.5-pro\n",
            fx.claude.id
        ),
    );
    let yaml = build_workflow_yaml("", "", &steps);
    let result = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL diagnostic");
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.message.contains("claude-opus-4-5"));
    assert!(diag.message.contains("claude-sonnet-4-5"));
    assert!(
        diag.message.contains("Valid models: claude-opus-4-5, claude-sonnet-4-5"),
        "valid models must come only from the winning agent's catalog: {}",
        diag.message
    );
    assert!(
        !diag.message.contains("gemini-2.5-flash"),
        "must not list another agent's catalog values: {}",
        diag.message
    );
}

#[tokio::test]
async fn validation_db_reports_ambiguous_model_without_first_match() {
    let fx = setup_validation_fixture().await;
    let dup = seed_agent(&fx.db, "Dup Models Agent").await;
    seed_catalog(
        &fx.db,
        &dup.id,
        &model_catalog(
            "model",
            "vendor/a",
            &[("vendor/a", "Same Name"), ("vendor/b", "Same Name")],
        ),
    )
    .await;
    let steps = agent_step(
        "do_work",
        Some("implementer"),
        &format!(
            "        agentConnectionId: {}\n        model: Same Name\n",
            dup.id
        ),
    );
    let yaml = build_workflow_yaml("", "", &steps);
    let result = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "AMBIGUOUS_MODEL").expect("AMBIGUOUS_MODEL");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.message.contains("vendor/a"));
    assert!(diag.message.contains("vendor/b"));
}

#[tokio::test]
async fn validation_db_reports_unknown_agent_ambiguous_name_and_model_errors_with_paths() {
    let fx = setup_validation_fixture().await;

    // Unknown model on a role binding (used by a step) -> error at the role model path.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: nonexistent-model\n",
        fx.claude.id
    );
    let yaml = build_workflow_yaml("", &roles, &agent_step("review", Some("reviewer"), ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "roles.reviewer.model");
    assert!(diag.line.is_some());
    assert!(
        diag.message.contains("claude-opus-4-5"),
        "message={}",
        diag.message
    );
    assert!(
        diag.message.contains(&fx.claude.id),
        "message={}",
        diag.message
    );

    // Unknown agent connection at a step.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            "        agentConnectionId: missing-agent-id\n        model: whatever\n",
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let codes_list = codes(&result.diagnostics);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_AGENT_CONNECTION")
        .expect("UNKNOWN_AGENT_CONNECTION");
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");
    assert!(diag.line.is_some());
    assert!(
        !codes_list.contains(&"UNKNOWN_MODEL"),
        "invalid agent ref must not cascade into model errors: {:?}",
        codes_list
    );

    // Ambiguous exact connection name.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            "        agentConnectionId: Dup Agent\n",
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag =
        find_diag(&result.diagnostics, "AMBIGUOUS_AGENT_CONNECTION_NAME").expect("ambiguous name");
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");
    assert!(diag.message.contains("Dup Agent"));
    assert!(diag.line.is_some());

    // Unknown model at a step-level model override.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        model: gpt-5\n",
                fx.claude.id
            ),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("Valid models:"));

    // Known catalog without a model option.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        model: any-model\n",
                fx.no_model.id
            ),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "MODEL_OPTION_UNAVAILABLE")
        .expect("MODEL_OPTION_UNAVAILABLE");
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.message.contains(&fx.no_model.id));

    // Legacy configOptions.model on a role is validated with a configOptions path.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    configOptions:\n      model: legacy-role-bogus\n",
        fx.claude.id
    );
    let yaml = build_workflow_yaml("", &roles, &agent_step("review", Some("reviewer"), ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "roles.reviewer.configOptions.model");
    assert!(diag.line.is_some());

    // Legacy configOptions.model on a step is validated with a configOptions path.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        configOptions:\n          model: legacy-step-bogus\n",
                fx.claude.id
            ),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "stages[0].steps[0].configOptions.model");
    assert!(diag.line.is_some());
}

#[tokio::test]
async fn validation_db_warns_when_catalog_unavailable_and_stays_silent_without_explicit_model() {
    let fx = setup_validation_fixture().await;

    // Strict policy: unprobed agent + explicit model is a hard error requiring a probe.
    let strict_yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        model: raw-model\n",
                fx.unprobed.id
            ),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &strict_yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid, "strict catalog-unavailable must fail validation");
    let diag = find_diag(&result.diagnostics, "AGENT_CATALOG_UNAVAILABLE")
        .expect("AGENT_CATALOG_UNAVAILABLE");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("raw-model"));

    // Fallback policy: raw value passes through unverified with MODEL_UNVERIFIED warning.
    let yaml = strict_yaml.replace(
        "mode: strict\n",
        "mode: strict\nbindingPolicy: fallback\n",
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(
        result.valid,
        "fallback catalog warning must not invalidate: {:?}",
        result.diagnostics
    );
    let diag = find_diag(&result.diagnostics, "MODEL_UNVERIFIED").expect("MODEL_UNVERIFIED");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("raw-model"));

    // No explicit model anywhere -> no model diagnostic even with unprobed catalog.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!("        agentConnectionId: {}\n", fx.unprobed.id),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid);
    assert!(
        result.diagnostics.is_empty(),
        "no explicit model must be silent: {:?}",
        result.diagnostics
    );

    // No explicit model with a known catalog also silent.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!("        agentConnectionId: {}\n", fx.claude.id),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid);
    assert!(
        result.diagnostics.is_empty(),
        "diags={:?}",
        result.diagnostics
    );

    // Warning path follows the model declaration layer (role binding) under fallback.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: raw-role-model\n",
        fx.unprobed.id
    );
    let yaml = build_workflow_yaml("", &roles, &agent_step("review", Some("reviewer"), ""))
        .replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n");
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    let diag = find_diag(&result.diagnostics, "MODEL_UNVERIFIED").expect("MODEL_UNVERIFIED");
    assert_eq!(diag.path, "roles.reviewer.model");
    assert!(diag.line.is_some());
}

#[tokio::test]
async fn validation_db_step_agent_override_inherits_role_model_and_checks_step_agent_catalog() {
    let fx = setup_validation_fixture().await;

    // Role reviewer -> Gemini with Gemini model; step overrides agent to Claude, no step model.
    // Effective agent is Claude, effective model is Gemini's model -> UNKNOWN_MODEL at role path.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: gemini-2.5-pro\n",
        fx.gemini.id
    );
    let yaml = build_workflow_yaml(
        "",
        &roles,
        &agent_step(
            "review",
            Some("reviewer"),
            &format!("        agentConnectionId: {}\n", fx.claude.id),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "roles.reviewer.model");
    assert!(
        diag.message.contains(&fx.claude.id),
        "message={}",
        diag.message
    );
    assert!(
        diag.message.contains("gemini-2.5-pro"),
        "message={}",
        diag.message
    );

    // Role model compatible with the step agent override -> valid.
    let roles = "  reviewer:\n    model: Claude Opus 4.5\n";
    let yaml = build_workflow_yaml(
        "",
        roles,
        &agent_step(
            "review",
            Some("reviewer"),
            &format!("        agentConnectionId: {}\n", fx.claude.id),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        result.diagnostics.is_empty(),
        "diags={:?}",
        result.diagnostics
    );
}

#[tokio::test]
async fn validation_db_loop_evaluator_and_optimizer_role_bindings() {
    let fx = setup_validation_fixture().await;

    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n  implementer:\n    agentConnectionId: {}\n    model: gemini-2.5-flash\n",
        fx.claude.id, fx.gemini.id
    );
    let yaml = build_workflow_yaml("", &roles, &loop_step(None, "", "", ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        result.diagnostics.is_empty(),
        "diags={:?}",
        result.diagnostics
    );

    // Implementer role has a Claude-only model on a Gemini agent -> error at role model path.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n  implementer:\n    agentConnectionId: {}\n    model: claude-opus-4-5\n",
        fx.claude.id, fx.gemini.id
    );
    let yaml = build_workflow_yaml("", &roles, &loop_step(None, "", "", ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "roles.implementer.model");
    assert!(
        diag.message.contains(&fx.gemini.id),
        "message={}",
        diag.message
    );

    // Loop evaluator explicit override validates against its own agent/model path.
    let valid_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n  implementer:\n    agentConnectionId: {}\n    model: gemini-2.5-flash\n",
        fx.claude.id, fx.gemini.id
    );
    let evaluator_extra = format!(
        "          agentConnectionId: {}\n          model: claude-sonnet-4-5\n",
        fx.claude.id
    );
    let yaml = build_workflow_yaml("", &valid_roles, &loop_step(None, "", &evaluator_extra, ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);

    // Loop optimizer explicit override with wrong model -> error at optimizer.model.
    let optimizer_extra = format!(
        "          agentConnectionId: {}\n          model: claude-opus-4-5\n",
        fx.gemini.id
    );
    let yaml = build_workflow_yaml(
        "",
        &valid_roles,
        &loop_step(None, "", &evaluator_extra, &optimizer_extra),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "stages[0].steps[0].optimizer.model");
    assert!(diag.line.is_some());
}

#[tokio::test]
async fn validation_db_team_defaults_and_unused_role_bindings() {
    let fx = setup_validation_fixture().await;

    // Team default agent + default model resolve for a step with no explicit agent/model.
    let team = format!("  defaultAgentConnectionId: Gemini CLI\n  defaultModel: gemini-2.5-pro\n");
    let yaml = build_workflow_yaml(&team, "", &agent_step("do_work", Some("implementer"), ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        result.diagnostics.is_empty(),
        "diags={:?}",
        result.diagnostics
    );

    // Invalid team default model on the team-default agent -> error at team.defaultModel.
    let team = format!(
        "  defaultAgentConnectionId: {}\n  defaultModel: claude-opus-4-5\n",
        fx.gemini.id
    );
    let yaml = build_workflow_yaml(&team, "", &agent_step("do_work", Some("implementer"), ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "team.defaultModel");
    assert!(
        diag.message.contains(&fx.gemini.id),
        "message={}",
        diag.message
    );
    assert!(diag.line.is_some());

    // Team default model inherited by a step with a different agent override validates against
    // that step agent's catalog.
    let team = "  defaultAgentConnectionId: Gemini CLI\n  defaultModel: gemini-2.5-pro\n";
    let yaml = build_workflow_yaml(
        team,
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!("        agentConnectionId: {}\n", fx.claude.id),
        ),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "team.defaultModel");
    assert!(
        diag.message.contains(&fx.claude.id),
        "message={}",
        diag.message
    );

    // Unknown team default agent -> error at team.defaultAgentConnectionId.
    let team = "  defaultAgentConnectionId: Missing Team Agent\n";
    let yaml = build_workflow_yaml(team, "", &agent_step("do_work", Some("implementer"), ""));
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_AGENT_CONNECTION")
        .expect("UNKNOWN_AGENT_CONNECTION");
    assert_eq!(diag.path, "team.defaultAgentConnectionId");
    assert!(diag.line.is_some());

    // Unused role binding with an invalid model is still validated.
    let roles = format!(
        "  unused_role:\n    agentConnectionId: {}\n    model: bogus-model\n",
        fx.claude.id
    );
    let check_step = "      - id: check_work\n        kind: check\n        title: Check\n        command: echo ok\n        expect: exit_0\n";
    let yaml = build_workflow_yaml("", &roles, check_step);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "roles.unused_role.model");
}

#[tokio::test]
async fn validation_db_project_default_agent_and_team_preset_context() {
    let fx = setup_validation_fixture().await;

    let project_with_default = service::create_project(
        &fx.db,
        "Default Agent Project".to_string(),
        String::new(),
        String::new(),
        fx.tmp.path.to_string_lossy().to_string(),
        Some(fx.gemini.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project with default agent");

    // Step model with no agent refs resolves runtime project default agent with projectId.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            "        model: gemini-2.5-pro\n",
        ),
    );
    let with_project = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&project_with_default.id),
    )
    .await;
    assert!(with_project.valid, "diags={:?}", with_project.diagnostics);
    assert!(
        with_project.diagnostics.is_empty(),
        "diags={:?}",
        with_project.diagnostics
    );

    // Without project context validation falls back to the global default agent (matching
    // compile); gemini-2.5-pro is not in the global default (Claude) catalog.
    let without_project =
        validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!without_project.valid);
    let diag = find_diag(&without_project.diagnostics, "UNKNOWN_MODEL")
        .expect("UNKNOWN_MODEL against global default agent");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.message.contains(&fx.claude.id), "message={}", diag.message);
    assert!(diag.line.is_some());

    // Project default agent catalog mismatch -> UNKNOWN_MODEL at the step model path.
    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            "        model: claude-opus-4-5\n",
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&project_with_default.id),
    )
    .await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(
        diag.message.contains(&fx.gemini.id),
        "message={}",
        diag.message
    );

    // Preset role agent + model resolves for a step that only declares a role.
    let yaml = build_workflow_yaml(
        "  preset: Review Preset\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        result.diagnostics.is_empty(),
        "diags={:?}",
        result.diagnostics
    );

    // Preset role with an invalid model -> error at team.preset.
    let broken_preset = create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Broken Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Reviewer".to_string(),
                agent_connection_id: Some(fx.claude.id.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::from([(
                    "model".to_string(),
                    "bogus-preset-model".to_string(),
                )]),
                instructions: String::new(),
                enabled: true,
                target_node_id: None,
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
    .expect("create broken preset");
    assert_eq!(
        broken_preset.roles_json.contains("bogus-preset-model"),
        true
    );
    let yaml = build_workflow_yaml(
        "  preset: Broken Preset\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "team.preset");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("bogus-preset-model"));

    // Unresolved preset -> warning at team.preset, workflow remains valid.
    let yaml = build_workflow_yaml(
        "  preset: No Such Preset\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid);
    let diag =
        find_diag(&result.diagnostics, "UNRESOLVED_TEAM_PRESET").expect("UNRESOLVED_TEAM_PRESET");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "team.preset");
    assert!(diag.line.is_some());
    let _ = fx.preset.id;
}

#[tokio::test]
async fn validation_db_remote_targets_keep_remote_agent_and_model_refs_opaque() {
    let fx = setup_validation_fixture().await;
    let save_yaml = |yaml: String| {
        let db = &fx.db;
        let project_id = fx.project.id.clone();
        async move {
            save_workflow(
                db,
                SaveWorkflowInput {
                    target_scope: WorkflowTargetScope::Workspace,
                    project_id: Some(project_id),
                    slug: None,
                    workflow_id: None,
                    format: Some(WorkflowFormat::Yaml),
                    raw_content: yaml,
                },
            )
            .await
        }
    };

    // Explicit remote-only agent id + model on a remote-targeted agent step:
    // validation and save must not attempt local agent resolution or catalog checks.
    let remote_step_yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_remote",
            Some("implementer"),
            "        targetNodeId: node-remote-1\n        agentConnectionId: remote-agent-1\n        model: Remote Opus\n        configOptions:\n          devinVersion: devin-1.5\n",
        ),
    );
    let result =
        validate_workflow_with_db(&fx.db, &remote_step_yaml, Some(WorkflowFormat::Yaml), None)
            .await;
    assert!(
        result.valid,
        "remote step must validate without local agent lookup: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "remote refs are opaque and must not emit local catalog diagnostics: {:?}",
        result.diagnostics
    );
    save_yaml(remote_step_yaml)
        .await
        .expect("remote step workflow must save");

    // Remote-targeted loop actors with remote-only agents/models also stay opaque.
    let remote_loop_yaml = build_workflow_yaml(
        "",
        "",
        &loop_step(
            None,
            "        targetNodeId: node-remote-1\n",
            "          agentConnectionId: remote-reviewer\n          model: Remote Reviewer Model\n",
            "          agentConnectionId: remote-implementer\n          model: Remote Implementer Model\n",
        ),
    );
    let result =
        validate_workflow_with_db(&fx.db, &remote_loop_yaml, Some(WorkflowFormat::Yaml), None)
            .await;
    assert!(
        result.valid,
        "remote loop must validate without local agent lookup: {:?}",
        result.diagnostics
    );
    assert!(result.diagnostics.is_empty(), "diags={:?}", result.diagnostics);
    save_yaml(remote_loop_yaml)
        .await
        .expect("remote loop workflow must save");

    // Remote-targeted Team Preset role: preset role carries a remote-only agent id and
    // target node; local validation must skip resolving it against local connections.
    let _remote_preset = create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Remote Preset".to_string(),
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
    .expect("create remote-targeted preset");
    let remote_preset_yaml = build_workflow_yaml(
        "  preset: remote-preset\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &remote_preset_yaml,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(
        result.valid,
        "remote-targeted preset role must not be resolved locally: {:?}",
        result.diagnostics
    );
    assert!(result.diagnostics.is_empty(), "diags={:?}", result.diagnostics);
    save_yaml(remote_preset_yaml)
        .await
        .expect("remote preset workflow must save");

    // Local-targeted steps still reject unknown local agent references.
    let local_unknown_yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_local",
            Some("implementer"),
            "        agentConnectionId: remote-agent-1\n        model: Remote Opus\n",
        ),
    );
    let result =
        validate_workflow_with_db(&fx.db, &local_unknown_yaml, Some(WorkflowFormat::Yaml), None)
            .await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_AGENT_CONNECTION")
        .expect("local unknown agent must still error");
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");
}

#[tokio::test]
async fn validation_db_evaluator_only_and_optimizer_only_remote_targets_keep_remote_roles_opaque() {
    let fx = setup_validation_fixture().await;
    let save_yaml = |yaml: String| {
        let db = &fx.db;
        let project_id = fx.project.id.clone();
        async move {
            save_workflow(
                db,
                SaveWorkflowInput {
                    target_scope: WorkflowTargetScope::Workspace,
                    project_id: Some(project_id),
                    slug: None,
                    workflow_id: None,
                    format: Some(WorkflowFormat::Yaml),
                    raw_content: yaml,
                },
            )
            .await
        }
    };

    // Evaluator-only remote target: the loop container inherits the evaluator's
    // remote-only workflow role `reviewer`, but only the evaluator targets the remote
    // node. Validation must not resolve roles.reviewer locally through the container.
    let evaluator_remote_yaml = build_workflow_yaml(
        "",
        "  reviewer:\n    agentConnectionId: remote-claude\n    model: Remote Opus\n",
        &loop_step(
            None,
            "",
            "          role: reviewer\n          targetNodeId: node-remote-1\n",
            "          role: implementer\n",
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &evaluator_remote_yaml,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(
        result.valid,
        "evaluator-only remote target must not locally resolve its remote role: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "unexpected evaluator-only remote diagnostics: {:?}",
        result.diagnostics
    );
    save_yaml(evaluator_remote_yaml)
        .await
        .expect("evaluator-only remote workflow must save");

    // Optimizer-only remote target: evaluator runs locally with `reviewer`, optimizer
    // targets remote with workflow role `implementer` naming a remote-only agent.
    let optimizer_remote_yaml = build_workflow_yaml(
        "",
        "  implementer:\n    agentConnectionId: remote-gemini\n    model: Remote Gemini\n",
        &loop_step(
            None,
            "",
            "          role: reviewer\n",
            "          role: implementer\n          targetNodeId: node-remote-1\n",
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &optimizer_remote_yaml,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(
        result.valid,
        "optimizer-only remote target must not locally resolve its remote role: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "unexpected optimizer-only remote diagnostics: {:?}",
        result.diagnostics
    );
    save_yaml(optimizer_remote_yaml)
        .await
        .expect("optimizer-only remote workflow must save");
}

#[tokio::test]
async fn validation_db_all_remote_loop_explicit_container_role_is_consistent_with_compiler() {
    let fx = setup_validation_fixture().await;

    // Both loop actors target remote and use roles distinct from the explicit container
    // role `reviewer`, whose workflow binding names a remote-only agent. Validation and
    // save must treat the non-executing container role as opaque remote scope, matching
    // compiler role resolution.
    let yaml = build_workflow_yaml(
        "",
        "  reviewer:\n    agentConnectionId: remote-claude\n    model: Remote Opus\n",
        &loop_step(
            Some("reviewer"),
            "",
            "          role: evaluator\n          targetNodeId: node-remote-1\n",
            "          role: implementer\n          targetNodeId: node-remote-1\n",
        ),
    );
    let result =
        validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(
        result.valid,
        "all-remote loop explicit container role must validate: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "unexpected all-remote container diagnostics: {:?}",
        result.diagnostics
    );
    save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("all-remote loop explicit container role must save");
}

#[tokio::test]
async fn validation_db_remote_loop_container_with_mixed_and_local_actor_overrides_validates() {
    let fx = setup_validation_fixture().await;

    // The container itself targets remote (`step.targetNodeId`), with a remote-only
    // explicit container role distinct from actor roles. One actor overrides locally
    // while the other inherits the remote step target.
    let mixed_yaml = build_workflow_yaml(
        "",
        "  reviewer:\n    agentConnectionId: remote-claude\n    model: Remote Opus\n",
        &loop_step(
            Some("reviewer"),
            "        targetNodeId: node-remote-1\n",
            "          role: evaluator\n          targetNodeId: local\n",
            "          role: implementer\n",
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &mixed_yaml,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(
        result.valid,
        "remote loop container with mixed actor overrides must validate: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "unexpected mixed-override container diagnostics: {:?}",
        result.diagnostics
    );
    save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: mixed_yaml,
        },
    )
    .await
    .expect("remote loop container with mixed actor overrides must save");

    // Both actors explicitly override to local under the remote loop container target.
    let both_local_yaml = build_workflow_yaml(
        "",
        "  reviewer:\n    agentConnectionId: remote-claude\n    model: Remote Opus\n",
        &loop_step(
            Some("reviewer"),
            "        targetNodeId: node-remote-1\n",
            "          role: evaluator\n          targetNodeId: local\n",
            "          role: implementer\n          targetNodeId: local\n",
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &both_local_yaml,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(
        result.valid,
        "remote loop container with both actors local must validate: {:?}",
        result.diagnostics
    );
    assert!(
        result.diagnostics.is_empty(),
        "unexpected both-local container diagnostics: {:?}",
        result.diagnostics
    );
    save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: both_local_yaml,
        },
    )
    .await
    .expect("remote loop container with both actors local must save");
}

#[tokio::test]
async fn validation_db_targetless_remote_role_still_requires_static_remote_target() {
    let fx = setup_validation_fixture().await;

    // Save-time validation only knows static targets (actor/step `targetNodeId` and
    // preset role targets), not a future run `workerNodeId` override. A targetless actor
    // whose workflow role names a remote-only agent therefore still fails save-time
    // validation instead of silently accepting an unresolvable local binding.
    let targetless = build_workflow_yaml(
        "",
        "  reviewer:\n    agentConnectionId: remote-claude\n    model: Remote Opus\n",
        &agent_step("review", Some("reviewer"), ""),
    );
    let result =
        validate_workflow_with_db(&fx.db, &targetless, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_AGENT_CONNECTION")
        .expect("targetless remote-only role must still error at save time");
    assert_eq!(diag.path, "roles.reviewer.agentConnectionId");
}

#[tokio::test]
async fn validation_db_validates_loop_container_parent_binding_not_only_substeps() {
    let fx = setup_validation_fixture().await;

    // Evaluator/optimizer both override agent + model with valid local values; the loop
    // container's own parent binding is still invalid and must be diagnosed.
    let evaluator_extra = format!(
        "          agentConnectionId: {}\n          model: Claude Opus 4.5\n",
        fx.claude.id
    );
    let optimizer_extra = format!(
        "          agentConnectionId: {}\n          model: gemini-2.5-flash\n",
        fx.gemini.id
    );
    let invalid_parent_agent = build_workflow_yaml(
        "",
        "",
        &loop_step(
            None,
            "        agentConnectionId: missing-loop-parent-agent\n",
            &evaluator_extra,
            &optimizer_extra,
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &invalid_parent_agent,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(!result.valid, "container parent agent must be validated");
    let diag = find_diag(&result.diagnostics, "UNKNOWN_AGENT_CONNECTION")
        .expect("UNKNOWN_AGENT_CONNECTION for loop container");
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");

    // Invalid parent model on a valid parent agent is also diagnosed even when both
    // actors override the model with their own valid choices.
    let invalid_parent_model = build_workflow_yaml(
        "",
        "",
        &loop_step(
            None,
            &format!(
                "        agentConnectionId: {}\n        model: bogus-parent-model\n",
                fx.claude.id
            ),
            &evaluator_extra,
            &optimizer_extra,
        ),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &invalid_parent_model,
        Some(WorkflowFormat::Yaml),
        None,
    )
    .await;
    assert!(!result.valid, "container parent model must be validated");
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL")
        .expect("UNKNOWN_MODEL for loop container");
    assert_eq!(diag.path, "stages[0].steps[0].model");

    // Valid parent binding + actor overrides validates cleanly.
    let valid_parent = build_workflow_yaml(
        "",
        "",
        &loop_step(
            None,
            &format!(
                "        agentConnectionId: {}\n        model: Claude Opus 4.5\n",
                fx.claude.id
            ),
            &evaluator_extra,
            &optimizer_extra,
        ),
    );
    let result =
        validate_workflow_with_db(&fx.db, &valid_parent, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
}

// ---------------------------------------------------------------------------
// 5. Endpoint wiring: save_workflow + app_control validate_workflow
// ---------------------------------------------------------------------------

#[tokio::test]
async fn save_workflow_rejects_catalog_errors_and_accepts_warnings() {
    let fx = setup_validation_fixture().await;

    let save = |yaml: String| {
        let db = &fx.db;
        let project_id = fx.project.id.clone();
        async move {
            save_workflow(
                db,
                SaveWorkflowInput {
                    target_scope: WorkflowTargetScope::Workspace,
                    project_id: Some(project_id),
                    slug: None,
                    workflow_id: None,
                    format: Some(WorkflowFormat::Yaml),
                    raw_content: yaml,
                },
            )
            .await
        }
    };

    let invalid_yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        model: definitely-not-a-model\n",
                fx.claude.id
            ),
        ),
    );
    let err = save(invalid_yaml)
        .await
        .expect_err("invalid model must fail save");
    assert!(err.contains("Workflow validation failed"), "err={}", err);
    assert!(err.contains("UNKNOWN_MODEL"), "err={}", err);
    assert!(err.contains("stages[0].steps[0].model"), "err={}", err);

    // Catalog-unavailable under bindingPolicy: fallback is a warning and does not block save.
    let warning_yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            &format!(
                "        agentConnectionId: {}\n        model: raw-model\n",
                fx.unprobed.id
            ),
        ),
    )
    .replace(
        "mode: strict\n",
        "mode: strict\nbindingPolicy: fallback\n",
    );
    let saved = save(warning_yaml).await.expect("warning must allow save");
    assert_eq!(saved.summary.slug, "binding-check");
    let saved_def = saved.definition.expect("saved definition");
    assert_eq!(
        saved_def.stages[0].steps[0].model.as_deref(),
        Some("raw-model")
    );
    assert_eq!(
        saved_def.stages[0].steps[0].agent_connection_id.as_deref(),
        Some(fx.unprobed.id.as_str())
    );

    // Valid role binding with friendly model name saves.
    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n",
        fx.claude.id
    );
    let valid_yaml = build_workflow_yaml("", &roles, &agent_step("review", Some("reviewer"), ""));
    let saved = save(valid_yaml).await.expect("valid role binding saves");
    assert!(saved.definition.is_some());
}

#[tokio::test]
async fn app_control_validate_workflow_honors_project_id_for_default_agent_context() {
    let fx = setup_validation_fixture().await;
    let project_with_default = service::create_project(
        &fx.db,
        "App Control Default Project".to_string(),
        String::new(),
        String::new(),
        fx.tmp.path.to_string_lossy().to_string(),
        Some(fx.gemini.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &fx.db,
        acp_manager,
        app_control: &app_control,
        sink: None,
        calling_session_id: None,
    };

    let yaml = build_workflow_yaml(
        "",
        "",
        &agent_step(
            "do_work",
            Some("implementer"),
            "        model: claude-opus-4-5\n",
        ),
    );

    let args_with_project = json!({
        "rawContent": yaml,
        "format": "yaml",
        "projectId": project_with_default.id,
    });
    let value = call_workspace_tool(
        &ctx,
        "app_validate_workflow",
        args_with_project.as_object().expect("object"),
    )
    .await
    .expect("app_validate_workflow with projectId");
    assert_eq!(value["valid"], false);
    let diags = value["diagnostics"].as_array().expect("diagnostics");
    let unknown = diags
        .iter()
        .find(|d| d["code"] == "UNKNOWN_MODEL")
        .expect("UNKNOWN_MODEL via project default agent");
    assert_eq!(unknown["path"], "stages[0].steps[0].model");
    assert!(unknown["line"].is_number());

    let args_without_project = json!({ "rawContent": yaml, "format": "yaml" });
    let value = call_workspace_tool(
        &ctx,
        "app_validate_workflow",
        args_without_project.as_object().expect("object"),
    )
    .await
    .expect("app_validate_workflow without projectId");
    // Without projectId validation now falls back to the global default agent (Claude),
    // whose catalog contains claude-opus-4-5, matching compile-time semantics.
    assert_eq!(value["valid"], true);
    let diags = value["diagnostics"].as_array().expect("diagnostics");
    assert!(
        diags
            .iter()
            .all(|d| d["code"] != "UNRESOLVED_DEFAULT_AGENT" && d["code"] != "UNKNOWN_MODEL"),
        "diags={:?}",
        diags
    );
}

#[tokio::test]
async fn unknown_model_diagnostic_is_bounded_for_large_catalog_and_resolution_unchanged() {
    let fx = setup_validation_fixture().await;
    let big = seed_agent(&fx.db, "Big Catalog Agent").await;
    let choices: Vec<ConfigOptionChoice> = (0..120)
        .map(|i| {
            choice(
                &format!("catalog-model-{:03}", i),
                &format!("Catalog Model {}", i),
            )
        })
        .collect();
    let catalog = vec![SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: "catalog-model-000".to_string(),
        options: choices,
    }];
    seed_catalog(&fx.db, &big.id, &catalog).await;

    // Resolution behavior is unchanged: the full valid_values list is still kept and
    // the unknown raw model is preserved.
    let mut layer = AgentBindingLayer::new(BindingSource::Step);
    layer.model = Some("not-a-model".to_string());
    let resolved = resolve_binding_layers(&[layer], Some(&catalog));
    match &resolved.model_status {
        ModelStatus::Unknown { raw, valid_values } => {
            assert_eq!(raw, "not-a-model");
            assert_eq!(valid_values.len(), 120);
            assert_eq!(
                valid_values.first().map(String::as_str),
                Some("catalog-model-000")
            );
            assert_eq!(
                valid_values.last().map(String::as_str),
                Some("catalog-model-119")
            );
        }
        other => panic!("expected Unknown for 'not-a-model', got {:?}", other),
    }
    assert_eq!(resolved.resolved_model(), Some("not-a-model"));
    assert_eq!(
        resolved.config_options.get("model").map(String::as_str),
        Some("not-a-model")
    );

    // Validation diagnostics list only a bounded sample in deterministic catalog order.
    let steps = agent_step(
        "do_work",
        Some("implementer"),
        &format!(
            "        agentConnectionId: {}\n        model: not-a-model\n",
            big.id
        ),
    );
    let yaml = build_workflow_yaml("", "", &steps);
    let result = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(!result.valid);
    let diag = find_diag(&result.diagnostics, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert!(
        diag.message.contains(
            "Valid models: catalog-model-000, catalog-model-001, catalog-model-002, catalog-model-003, catalog-model-004, … and 115 more"
        ),
        "message={}",
        diag.message
    );
    assert!(
        !diag.message.contains("catalog-model-005"),
        "message must not include models past the sample limit: {}",
        diag.message
    );
    assert!(
        !diag.message.contains("catalog-model-119"),
        "message must not include the full catalog: {}",
        diag.message
    );
    assert!(
        diag.message.len() < 512,
        "diagnostic must stay compact, len={} message={}",
        diag.message.len(),
        diag.message
    );
}
