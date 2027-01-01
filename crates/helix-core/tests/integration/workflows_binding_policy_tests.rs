use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use sqlx::query;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::captain::list_captain_workstreams;
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{AgentConnection, Project, Session, SESSION_KIND_CAPTAIN};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::{
    create_team_preset, find_role_config, get_teamwork_run, list_teamwork_notes,
    list_teamwork_tasks, TeamPresetInput, TeamRoleConfig, TeamworkRunConfig,
};
use helix_core::worker_nodes::UpsertWorkerNodeInput;
use helix_core::workflows::{
    compile_workflow_plan, compile_workflow_plan_detailed, create_workflow_outbound_webhook,
    parse_workflow_node_config, persist_compiled_workflow_plan, preview_workflow_run,
    save_workflow, start_workflow_run_detailed, validate_and_resolve_inputs,
    validate_workflow_with_db, validate_workflow_with_db_scoped, CompiledWorkflowPlan,
    CreateWorkflowOutboundWebhookInput, SaveWorkflowInput, StartWorkflowRunInput,
    WorkflowBindingPolicy, WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowRecord,
    WorkflowSourceKind, WorkflowSummary, WorkflowTargetScope, WORKFLOW_EVENT_RUN_STARTED,
};

// ---------------------------------------------------------------------------
// Fixture helpers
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

fn model_catalog(choices: &[(&str, &str)]) -> Vec<SessionConfigOption> {
    vec![SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: choices
            .first()
            .map(|(value, _)| value.to_string())
            .unwrap_or_default(),
        options: choices
            .iter()
            .map(|(value, name)| choice(value, name))
            .collect(),
    }]
}

async fn seed_agent(db: &Db, name: &str, kind: &str) -> AgentConnection {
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

fn find_diag<'a>(
    result: &'a helix_core::workflows::WorkflowValidationResult,
    code: &str,
) -> Option<&'a helix_core::workflows::WorkflowValidationDiagnostic> {
    result.diagnostics.iter().find(|d| d.code == code)
}

fn codes(result: &helix_core::workflows::WorkflowValidationResult) -> Vec<&str> {
    result.diagnostics.iter().map(|d| d.code.as_str()).collect()
}

fn agent_step(id: &str, role: Option<&str>, extra: &str) -> String {
    let role_line = role
        .map(|r| format!("        role: {}\n", r))
        .unwrap_or_default();
    format!(
        "      - id: {}\n        kind: agent\n        title: {}\n{}        prompt: \"Do the work\"\n{}",
        id,
        id,
        role_line,
        extra
    )
}

fn workflow_yaml(team: &str, roles: &str, steps: &str, policy: Option<&str>) -> String {
    let policy_line = policy
        .map(|p| format!("bindingPolicy: {}\n", p))
        .unwrap_or_default();
    let team_block = if team.trim().is_empty() {
        String::new()
    } else {
        format!("team:\n{}", team)
    };
    let roles_block = if roles.trim().is_empty() {
        String::new()
    } else {
        format!("roles:\n{}", roles)
    };
    format!(
        "apiVersion: helix.workflow/v1\nid: binding-policy-test\nname: Binding Policy Test\nversion: 1\nmode: strict\n{}{}{}stages:\n  - id: work\n    name: Work\n    steps:\n{}",
        policy_line, team_block, roles_block, steps
    )
}

fn record_from_yaml(yaml: &str, source_kind: WorkflowSourceKind) -> WorkflowRecord {
    let parsed = helix_core::workflows::parse_workflow_yaml(yaml).expect("parse workflow yaml");
    let def = parsed.definition.clone();
    let step_count = def.stages.iter().map(|s| s.steps.len()).sum();
    WorkflowRecord {
        summary: WorkflowSummary {
            workflow_id: "wf-policy-test".to_string(),
            slug: def.id.clone(),
            name: def.name.clone(),
            description: def.description.clone(),
            category: def.category.clone(),
            version: def.version,
            mode: def.mode,
            binding_policy: def.binding_policy,
            source_kind,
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
        definition: Some(def),
    }
}

struct CompileArgs<'a> {
    session_id: &'a str,
    project_id: Option<&'a str>,
    preset_id: Option<&'a str>,
    worker_node_id: Option<&'a str>,
    agent_connection_id: Option<&'a str>,
    config_options: Option<BTreeMap<String, String>>,
    binding_policy_override: Option<WorkflowBindingPolicy>,
}

impl<'a> CompileArgs<'a> {
    fn new(session_id: &'a str, project_id: Option<&'a str>) -> Self {
        Self {
            session_id,
            project_id,
            preset_id: None,
            worker_node_id: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
        }
    }
}

async fn compile_yaml(
    db: &Db,
    yaml: &str,
    args: CompileArgs<'_>,
) -> Result<CompiledWorkflowPlan, String> {
    let (record, def) = {
        let rec = record_from_yaml(yaml, WorkflowSourceKind::Workspace);
        let def = rec.definition.clone().expect("definition");
        (rec, def)
    };
    let input = StartWorkflowRunInput {
        session_id: args.session_id.to_string(),
        workflow_id: record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: args.project_id.map(str::to_string),
        preset_id: args.preset_id.map(str::to_string),
        worker_node_id: args.worker_node_id.map(str::to_string),
        goal_override: None,
        agent_connection_id: args.agent_connection_id.map(str::to_string),
        config_options: args.config_options,
        binding_policy_override: args.binding_policy_override,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&def, &input.inputs, None)
        .map_err(|e| format!("input resolve: {}", e))?;
    compile_workflow_plan(db, &record, &input, &resolved)
        .await
        .map_err(|e| e.to_string())
}

async fn compile_yaml_detailed(
    db: &Db,
    yaml: &str,
    args: CompileArgs<'_>,
) -> Result<CompiledWorkflowPlan, helix_core::workflows::WorkflowLaunchError> {
    let rec = record_from_yaml(yaml, WorkflowSourceKind::Workspace);
    let def = rec.definition.clone().expect("definition");
    let input = StartWorkflowRunInput {
        session_id: args.session_id.to_string(),
        workflow_id: rec.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: args.project_id.map(str::to_string),
        preset_id: args.preset_id.map(str::to_string),
        worker_node_id: args.worker_node_id.map(str::to_string),
        goal_override: None,
        agent_connection_id: args.agent_connection_id.map(str::to_string),
        config_options: args.config_options,
        binding_policy_override: args.binding_policy_override,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&def, &input.inputs, None).expect("resolve inputs");
    compile_workflow_plan_detailed(db, &rec, &input, &resolved).await
}

struct PolicyFixture {
    db: Db,
    _tmp: TempDir,
    omp_default: AgentConnection,
    claude_a: AgentConnection,
    claude_b: AgentConnection,
    unprobed: AgentConnection,
    dup_models: AgentConnection,
    project: Project,
    session: Session,
}

const CLAUDE_MODELS: &[(&str, &str)] = &[
    ("claude-opus-4-5", "Claude Opus 4.5"),
    ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
];
const OMP_MODELS: &[(&str, &str)] = &[
    ("homelab/auto", "Auto (Homelab)"),
    ("nvidia/foo-x", "Nvidia Foo X"),
];

async fn setup_policy_fixture() -> PolicyFixture {
    let db = init_memory_db().await.expect("init memory db");
    let tmp = TempDir::new("helix-binding-policy");

    // First connection is `is_default = 1`; the claude-code connections stay
    // non-default so kind-only disambiguation exercises override/project/ambiguity paths.
    let omp_default = seed_agent(&db, "Oh My Pi", "omp").await;
    seed_catalog(&db, &omp_default.id, &model_catalog(OMP_MODELS)).await;

    let claude_a = seed_agent(&db, "Claude Code", "claude-code").await;
    seed_catalog(&db, &claude_a.id, &model_catalog(CLAUDE_MODELS)).await;

    let claude_b = seed_agent(&db, "Claude Code Two", "claude-code").await;
    seed_catalog(&db, &claude_b.id, &model_catalog(CLAUDE_MODELS)).await;

    let unprobed = seed_agent(&db, "Opencode Unprobed", "opencode").await;

    let dup_models = seed_agent(&db, "Dup Models", "dup-agent").await;
    seed_catalog(
        &db,
        &dup_models.id,
        &model_catalog(&[
            ("vendor/a", "Same Name"),
            ("vendor/b", "Same Name"),
            ("vendor/alpha", "Alpha One"),
            ("vendor/omega", "Omega One"),
        ]),
    )
    .await;

    let project = service::create_project(
        &db,
        "Policy Project".to_string(),
        String::new(),
        String::new(),
        tmp.path.to_string_lossy().to_string(),
        Some(omp_default.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Policy Session".to_string(),
        Some(claude_a.id.clone()),
    )
    .await
    .expect("create session");

    PolicyFixture {
        db,
        _tmp: tmp,
        omp_default,
        claude_a,
        claude_b,
        unprobed,
        dup_models,
        project,
        session,
    }
}

fn test_acp_manager() -> Arc<AcpSessionManager> {
    Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )))
}

async fn create_remote_node(db: &Db, name: &str) -> helix_core::worker_nodes::WorkerNode {
    let acp = test_acp_manager();
    service::create_worker_node(
        db,
        &acp,
        UpsertWorkerNodeInput {
            name: name.to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:49999".to_string(),
            auth_token: Some("tok".to_string()),
            device_id: None,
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
    .expect("create worker node")
}

// ---------------------------------------------------------------------------
// 1. Kind/name resolution across UUIDs, rename, normalization
// ---------------------------------------------------------------------------

#[tokio::test]
async fn validator_kind_match_survives_rename_and_normalizes_names() {
    let db = init_memory_db().await.expect("init memory db");
    let gemini = seed_agent(&db, "Gemini CLI", "gemini-cli").await;
    seed_catalog(
        &db,
        &gemini.id,
        &model_catalog(&[
            ("gemini-2.5-pro", "Gemini 2.5 Pro"),
            ("gemini-2.5-flash", "Gemini 2.5 Flash"),
        ]),
    )
    .await;
    let project = service::create_project(
        &db,
        "Kind Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Kind Session".to_string(),
        Some(gemini.id.clone()),
    )
    .await
    .expect("create session");

    let roles = "  reviewer:\n    agentKind: gemini-cli\n    agentName: \"  Gemini CLI  \"\n    model: Gemini 2.5 Pro\n";
    let yaml = workflow_yaml("", roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&db, &yaml, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(result.diagnostics.is_empty(), "diags={:?}", result.diagnostics);

    // Rename the connection: kind-only matching must still resolve, name matching must not.
    query("UPDATE agent_connections SET name = ? WHERE id = ?")
        .bind("Gemini Renamed")
        .bind(&gemini.id)
        .execute(&db)
        .await
        .expect("rename agent");

    let kind_only_roles = "  reviewer:\n    agentKind: gemini-cli\n    model: Gemini 2.5 Pro\n";
    let kind_only = workflow_yaml("", kind_only_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&db, &kind_only, Some(WorkflowFormat::Yaml), None).await;
    assert!(result.valid, "kind match must survive rename: {:?}", result.diagnostics);

    let stale_name_roles =
        "  reviewer:\n    agentKind: gemini-cli\n    agentName: Gemini CLI\n";
    let stale_name = workflow_yaml("", stale_name_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&db, &stale_name, Some(WorkflowFormat::Yaml), None).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "AGENT_KIND_NAME_MISMATCH").expect("AGENT_KIND_NAME_MISMATCH");
    assert_eq!(diag.path, "roles.reviewer.agentKind");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);

    // Kind-only compilation resolves the renamed connection to its concrete local id.
    let plan = compile_yaml(
        &db,
        &kind_only,
        CompileArgs::new(&session.id, Some(&project.id)),
    )
    .await
    .expect("compile kind-only after rename");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(gemini.id.as_str())
    );
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("gemini-2.5-pro")
    );
}

// ---------------------------------------------------------------------------
// 2. UUID pin mismatch: strict error vs fallback skip + report
// ---------------------------------------------------------------------------

#[tokio::test]
async fn uuid_pin_mismatch_strict_error_and_fallback_skip_report() {
    let fx = setup_policy_fixture().await;
    let missing_uuid = "11111111-2222-3333-4444-555555555555";
    let extra = format!("        agentConnectionId: {}\n", missing_uuid);
    let yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), &extra), None);

    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "UNKNOWN_AGENT_CONNECTION").expect("UNKNOWN_AGENT_CONNECTION");
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert!(
        diag.message.contains("agentKind/agentName") || diag.message.contains("portable"),
        "portable hint required: {}",
        diag.message
    );
    assert!(diag.message.contains(missing_uuid), "message={}", diag.message);

    let err = compile_yaml_detailed(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("strict UUID pin mismatch must fail compile");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert_eq!(err.details.len(), 1);
    assert_eq!(err.details[0].code, "UNKNOWN_AGENT_CONNECTION");
    assert_eq!(
        err.details[0].path.as_deref(),
        Some("stages[0].steps[0].agentConnectionId")
    );
    assert!(err.details[0].message.contains(missing_uuid));

    // Fallback workflow: validator warns instead of erroring; compile skips the layer and
    // walks down to the runtime session agent, recording the skipped layer.
    let fallback_yaml = workflow_yaml(
        "",
        "",
        &agent_step("implement", Some("implementer"), &extra),
        Some("fallback"),
    );
    let result =
        validate_workflow_with_db(&fx.db, &fallback_yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "fallback must stay valid: {:?}", result.diagnostics);
    let diag = find_diag(&result, "BINDING_WOULD_FALLBACK").expect("BINDING_WOULD_FALLBACK");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "stages[0].steps[0].agentConnectionId");
    assert!(diag.message.contains("PINNED_AGENT_ID_NOT_FOUND"), "message={}", diag.message);

    let plan = compile_yaml(
        &fx.db,
        &fallback_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback compile succeeds");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_a.id.as_str()),
        "fallback must walk to the runtime session agent"
    );
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "PINNED_AGENT_ID_NOT_FOUND")
        .expect("PINNED_AGENT_ID_NOT_FOUND warning");
    assert_eq!(warning.layer, "step");
    assert_eq!(warning.reference, missing_uuid);

    let entry = &plan.binding_report[0];
    assert_eq!(entry.agent.source, "runtimeDefaults");
    assert_eq!(entry.agent.status, "resolved");
    assert_eq!(entry.agent.resolved_id.as_deref(), Some(fx.claude_a.id.as_str()));
    assert_eq!(entry.agent.resolved_kind.as_deref(), Some("claude-code"));
    assert_eq!(entry.warnings.len(), 1);
    assert_eq!(entry.warnings[0].code, "PINNED_AGENT_ID_NOT_FOUND");

    // Launch override: strict workflow + fallback override, and fallback workflow + strict override.
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.binding_policy_override = Some(WorkflowBindingPolicy::Fallback);
    let plan = compile_yaml(&fx.db, &yaml, args)
        .await
        .expect("fallback override resolves strict workflow");
    assert!(plan.binding_warnings.iter().any(|w| w.code == "PINNED_AGENT_ID_NOT_FOUND"));

    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.binding_policy_override = Some(WorkflowBindingPolicy::Strict);
    let err = compile_yaml(&fx.db, &fallback_yaml, args)
        .await
        .expect_err("strict override must fail fallback workflow");
    assert!(err.contains(missing_uuid), "err={}", err);
}

// ---------------------------------------------------------------------------
// 3. Unknown/ambiguous kind + deterministic disambiguation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn unknown_and_ambiguous_kind_disambiguation() {
    let fx = setup_policy_fixture().await;
    // No session agent: disambiguation below relies on override/project/default rungs,
    // not the launch-selected session agent rung.
    let disambig_session = service::create_session(
        &fx.db,
        Some(fx.project.id.clone()),
        "Disambiguation Session".to_string(),
        None,
    )
    .await
    .expect("create session without agent");

    let unknown_roles = "  reviewer:\n    agentKind: definitely-not-installed\n";
    let yaml = workflow_yaml("", unknown_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "UNKNOWN_AGENT_KIND").expect("UNKNOWN_AGENT_KIND");
    assert_eq!(diag.path, "roles.reviewer.agentKind");
    assert!(diag.message.contains("available kinds"), "message={}", diag.message);
    assert!(diag.message.contains("claude-code"), "message={}", diag.message);
    assert!(diag.message.contains("omp"), "message={}", diag.message);

    // Two claude-code connections, neither the project default nor is_default: ambiguous.
    let ambiguous_roles = "  reviewer:\n    agentKind: claude-code\n    model: Claude Opus 4.5\n";
    let yaml = workflow_yaml("", ambiguous_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "AMBIGUOUS_AGENT_KIND").expect("AMBIGUOUS_AGENT_KIND");
    assert_eq!(diag.path, "roles.reviewer.agentKind");
    assert!(diag.message.contains(&fx.claude_a.id), "message={}", diag.message);
    assert!(diag.message.contains(&fx.claude_b.id), "message={}", diag.message);

    // agentName disambiguates same-kind candidates.
    let named_roles =
        "  reviewer:\n    agentKind: claude-code\n    agentName: Claude Code Two\n    model: Claude Opus 4.5\n";
    let named = workflow_yaml("", named_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&fx.db, &named, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    let plan = compile_yaml(
        &fx.db,
        &named,
        CompileArgs::new(&disambig_session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile named kind");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_b.id.as_str())
    );

    // Deterministic disambiguation 1: local override map (app_settings).
    service::set_app_setting(
        &fx.db,
        helix_core::workflows::WORKFLOW_AGENT_BINDING_OVERRIDES_KEY,
        &json!({ "claude-code": fx.claude_a.id }).to_string(),
    )
    .await
    .expect("set override map");
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&disambig_session.id, Some(&fx.project.id)),
    )
    .await
    .expect("override map resolves ambiguous kind");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );
    assert_eq!(plan.binding_report[0].agent.source, "workflowRole:reviewer");
    service::set_app_setting(
        &fx.db,
        helix_core::workflows::WORKFLOW_AGENT_BINDING_OVERRIDES_KEY,
        "{}",
    )
    .await
    .expect("clear override map");

    // Deterministic disambiguation 2: project default agent of that kind.
    let project_with_claude_default = service::create_project(
        &fx.db,
        "Claude Default Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        Some(fx.claude_b.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&disambig_session.id, Some(&project_with_claude_default.id)),
    )
    .await
    .expect("project default disambiguates kind");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_b.id.as_str())
    );

    // Deterministic disambiguation 3: unique is_default among same-kind candidates.
    query("UPDATE agent_connections SET is_default = 0")
        .execute(&fx.db)
        .await
        .expect("clear defaults");
    query("UPDATE agent_connections SET is_default = 1 WHERE id = ?")
        .bind(&fx.claude_b.id)
        .execute(&fx.db)
        .await
        .expect("mark claude_b default");
    let no_project_args = CompileArgs::new(&disambig_session.id, None);
    let plan = compile_yaml(&fx.db, &yaml, no_project_args)
        .await
        .expect("is_default disambiguates kind");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_b.id.as_str())
    );
}

// ---------------------------------------------------------------------------
// 4. Model matching: duplicate display name, unique prefix, cross-agent isolation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn duplicate_display_name_model_ambiguous_unique_prefix_and_cross_agent_isolation() {
    let fx = setup_policy_fixture().await;

    let dup_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: Same Name\n",
        fx.dup_models.id
    );
    let yaml = workflow_yaml("", &dup_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "AMBIGUOUS_MODEL").expect("AMBIGUOUS_MODEL");
    assert_eq!(diag.path, "roles.reviewer.model");
    assert!(diag.message.contains("vendor/a"));
    assert!(diag.message.contains("vendor/b"));

    let err = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("ambiguous display name must fail compile (no first-match)");
    assert!(err.contains("vendor/a") && err.contains("vendor/b"), "err={}", err);

    // Ambiguous prefix (display-name prefix matches both duplicate names) is an error.
    let ambiguous_prefix_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: same\n",
        fx.dup_models.id
    );
    let yaml = workflow_yaml(
        "",
        &ambiguous_prefix_roles,
        &agent_step("review", Some("reviewer"), ""),
        None,
    );
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid, "display-name prefix 'same' matches two choices");
    assert!(find_diag(&result, "AMBIGUOUS_MODEL").is_some());

    // Unique prefix still canonicalizes (alp -> vendor/alpha only).
    let prefix_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: alp\n",
        fx.dup_models.id
    );
    let yaml = workflow_yaml("", &prefix_roles, &agent_step("review", Some("reviewer"), ""), None);
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("unique prefix canonicalizes");
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("vendor/alpha")
    );

    // OMP unique prefix canonicalization.
    let omp_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: homelab/a\n",
        fx.omp_default.id
    );
    let yaml = workflow_yaml("", &omp_roles, &agent_step("review", Some("reviewer"), ""), None);
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("omp prefix canonicalizes");
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("homelab/auto")
    );

    // Cross-agent rule: only the winning agent's catalog is searched.
    let cross_roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: homelab/auto\n",
        fx.claude_a.id
    );
    let yaml = workflow_yaml("", &cross_roles, &agent_step("review", Some("reviewer"), ""), None);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert!(diag.message.contains("claude-opus-4-5"));
    assert!(!diag.message.contains("nvidia/foo-x"), "message={}", diag.message);
    assert!(!diag.message.contains("homelab/auto, "), "message={}", diag.message);
}

// ---------------------------------------------------------------------------
// 5. Catalog unavailable: strict error vs fallback raw + MODEL_UNVERIFIED
// ---------------------------------------------------------------------------

#[tokio::test]
async fn catalog_unavailable_strict_error_and_fallback_model_unverified() {
    let fx = setup_policy_fixture().await;
    let extra = format!(
        "        agentConnectionId: {}\n        model: raw-unprobed-model\n",
        fx.unprobed.id
    );
    let strict_yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), &extra), None);

    let result = validate_workflow_with_db(&fx.db, &strict_yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "AGENT_CATALOG_UNAVAILABLE").expect("AGENT_CATALOG_UNAVAILABLE");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "stages[0].steps[0].model");
    assert!(diag.message.contains("raw-unprobed-model"));
    assert!(diag.message.contains("bindingPolicy: fallback"), "message={}", diag.message);

    let err = compile_yaml_detailed(
        &fx.db,
        &strict_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("strict catalog-unavailable must fail compile");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert_eq!(err.details[0].code, "AGENT_CATALOG_UNAVAILABLE");

    let fallback_yaml = workflow_yaml(
        "",
        "",
        &agent_step("implement", Some("implementer"), &extra),
        Some("fallback"),
    );
    let result = validate_workflow_with_db(&fx.db, &fallback_yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    let diag = find_diag(&result, "MODEL_UNVERIFIED").expect("MODEL_UNVERIFIED warning");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "stages[0].steps[0].model");

    let plan = compile_yaml(
        &fx.db,
        &fallback_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback passes raw model through");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.unprobed.id.as_str())
    );
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("raw-unprobed-model")
    );
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_UNVERIFIED")
        .expect("MODEL_UNVERIFIED warning");
    assert_eq!(warning.reference, "raw-unprobed-model");
    assert_eq!(plan.binding_report[0].model.status, "unverified");

    // No explicit model: strict stays valid with no model diagnostic even when unprobed.
    let no_model_extra = format!("        agentConnectionId: {}\n", fx.unprobed.id);
    let yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), &no_model_extra), None);
    let result = validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(
        find_diag(&result, "AGENT_CATALOG_UNAVAILABLE").is_none(),
        "diags={:?}",
        result.diagnostics
    );
}

#[tokio::test]
async fn legacy_devin_version_config_option_uses_catalog_unavailable_strict_and_fallback() {
    let fx = setup_policy_fixture().await;
    let extra = format!(
        "        agentConnectionId: {}\n        configOptions:\n          devinVersion: devin-1.5\n",
        fx.unprobed.id
    );
    let strict_yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), &extra), None);

    let result = validate_workflow_with_db(
        &fx.db,
        &strict_yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(!result.valid);
    let diag = find_diag(&result, "AGENT_CATALOG_UNAVAILABLE").expect("AGENT_CATALOG_UNAVAILABLE");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(
        diag.path,
        "stages[0].steps[0].configOptions.devinVersion"
    );
    assert!(diag.message.contains("devin-1.5"), "message={}", diag.message);

    let err = compile_yaml_detailed(
        &fx.db,
        &strict_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("strict unprobed devinVersion must fail compile");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert_eq!(err.details[0].code, "AGENT_CATALOG_UNAVAILABLE");

    let fallback_yaml = workflow_yaml(
        "",
        "",
        &agent_step("implement", Some("implementer"), &extra),
        Some("fallback"),
    );
    let result = validate_workflow_with_db(
        &fx.db,
        &fallback_yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    let diag = find_diag(&result, "MODEL_UNVERIFIED").expect("MODEL_UNVERIFIED warning");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(
        diag.path,
        "stages[0].steps[0].configOptions.devinVersion"
    );

    let plan = compile_yaml(
        &fx.db,
        &fallback_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback passes devinVersion through unverified");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(
        opts.get("devinVersion").map(String::as_str),
        Some("devin-1.5")
    );
    assert!(!opts.contains_key("model"));
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_UNVERIFIED")
        .expect("MODEL_UNVERIFIED warning");
    assert_eq!(warning.reference, "devin-1.5");
    assert_eq!(plan.binding_report[0].model.status, "unverified");
}

#[tokio::test]
async fn compile_kind_disambiguation_uses_session_agent_and_resolved_launch_name() {
    let fx = setup_policy_fixture().await;
    let yaml = workflow_yaml(
        "",
        "",
        &agent_step(
            "implement",
            Some("implementer"),
            "        agentKind: claude-code\n",
        ),
        None,
    );

    // No explicit launch agent: the launching session's claude-code connection breaks
    // the tie between claude_a and claude_b (project default is omp).
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("session-agent launch-selected disambiguation");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );

    // Explicit launch selection may be a connection name (app_control passes raw refs);
    // it must resolve to its id for kind disambiguation too.
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.agent_connection_id = Some("Claude Code Two");
    let plan = compile_yaml(&fx.db, &yaml, args)
        .await
        .expect("explicit launch name disambiguation");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_b.id.as_str())
    );
}

// ---------------------------------------------------------------------------
// 6. Presets: unresolved YAML preset is soft; explicit override missing is an error
// ---------------------------------------------------------------------------

#[tokio::test]
async fn preset_unresolved_soft_warning_and_explicit_override_error() {
    let fx = setup_policy_fixture().await;
    let yaml = workflow_yaml(
        "  preset: missing-preset\n",
        "",
        &agent_step("implement", Some("implementer"), ""),
        None,
    );

    let result =
        validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "unresolved YAML preset must stay valid: {:?}", result.diagnostics);
    let diag = find_diag(&result, "UNRESOLVED_TEAM_PRESET").expect("UNRESOLVED_TEAM_PRESET");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "team.preset");

    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile with unresolved YAML preset must succeed");
    assert!(plan.preset_id.is_none());
    let warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "UNRESOLVED_TEAM_PRESET")
        .expect("UNRESOLVED_TEAM_PRESET binding warning");
    assert_eq!(warning.reference, "missing-preset");
    assert_eq!(
        plan.tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );

    let (run, _tasks) = persist_compiled_workflow_plan(None, &fx.db, &fx.session.id, &plan)
        .await
        .expect("persist preset warning run");
    let cfg: TeamworkRunConfig =
        serde_json::from_str(&run.config_json).expect("parse run config");
    assert!(cfg
        .binding_warnings
        .iter()
        .any(|w| w.code == "UNRESOLVED_TEAM_PRESET"));
    let notes = list_teamwork_notes(&fx.db, &run.id).await.expect("notes");
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains("UNRESOLVED_TEAM_PRESET")
                && n.content.contains("missing-preset")),
        "notes={:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );

    // Explicit launch preset override that does not exist is a hard structured error.
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.preset_id = Some("does-not-exist");
    let err = compile_yaml_detailed(&fx.db, &yaml, args)
        .await
        .expect_err("explicit missing preset override must fail");
    assert_eq!(err.code, "PRESET_NOT_FOUND");
    assert!(err.message.contains("does-not-exist"), "err={}", err.message);

    // A resolved preset with a bad model is still a strict validation error at team.preset.
    create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Broken Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Reviewer".to_string(),
                agent_connection_id: Some(fx.claude_a.id.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::from([(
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
    let yaml = workflow_yaml(
        "  preset: Broken Preset\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
        None,
    );
    let result =
        validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "UNKNOWN_MODEL").expect("UNKNOWN_MODEL");
    assert_eq!(diag.path, "team.preset");
    assert!(diag.message.contains("bogus-preset-model"));
}

// ---------------------------------------------------------------------------
// 7. Target nodes: targetNodeName, unknown target, unknown workerNodeId
// ---------------------------------------------------------------------------

#[tokio::test]
async fn target_node_name_resolves_and_unknown_nodes_fail_launch() {
    let fx = setup_policy_fixture().await;
    let node = create_remote_node(&fx.db, "GPU Box").await;

    let roles = "  reviewer:\n    agentKind: claude-code\n    agentName: Claude Code\n    model: Claude Opus 4.5\n";
    let extra = "        targetNodeName: GPU Box\n";
    let yaml = workflow_yaml("", roles, &agent_step("review", Some("reviewer"), extra), None);
    let result =
        validate_workflow_with_db(&fx.db, &yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    assert!(result.diagnostics.is_empty(), "diags={:?}", result.diagnostics);

    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile targetNodeName workflow");
    let task = &plan.tasks[0];
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(
        task.agent_connection_id, None,
        "remote-target task must not carry a coordinator-resolved agent id"
    );
    assert_eq!(task.config_options_json, "{}");
    let ncfg = parse_workflow_node_config(Some(&task.node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(ncfg.agent_name.as_deref(), Some("claude code"));
    assert_eq!(ncfg.model.as_deref(), Some("Claude Opus 4.5"));
    assert_eq!(ncfg.agent_connection_id, None);
    assert_eq!(ncfg.binding_policy.as_deref(), Some("strict"));
    assert_eq!(plan.binding_report[0].agent.status, "remote");
    assert_eq!(plan.binding_report[0].model.status, "remote");

    // A coordinator-local workflow agentConnectionId converts to logical kind/name refs
    // (never forwarded as a coordinator UUID); worker-side pins would stay opaque.
    let pin_roles = format!("  reviewer:\n    agentConnectionId: {}\n", fx.claude_a.id);
    let pin_yaml = workflow_yaml("", &pin_roles, &agent_step("review", Some("reviewer"), extra), None);
    let plan = compile_yaml(
        &fx.db,
        &pin_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile remote pinned workflow");
    assert_eq!(plan.tasks[0].agent_connection_id, None);
    let ncfg = parse_workflow_node_config(Some(&plan.tasks[0].node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_connection_id, None);
    assert_eq!(ncfg.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(ncfg.agent_name.as_deref(), Some("Claude Code"));
    assert!(
        !plan.tasks[0]
            .node_config_json
            .as_str()
            .contains(fx.claude_a.id.as_str()),
        "coordinator-local UUID must not be sent to a remote worker"
    );

    // Unknown target node: strict validation error + structured compile error.
    let bad_yaml = workflow_yaml(
        "",
        "",
        &agent_step("implement", Some("implementer"), "        targetNodeName: Ghost Node\n"),
        None,
    );
    let result =
        validate_workflow_with_db(&fx.db, &bad_yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(!result.valid);
    let diag = find_diag(&result, "TARGET_NODE_NOT_FOUND").expect("TARGET_NODE_NOT_FOUND");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "stages[0].steps[0].targetNodeName");
    assert!(diag.message.contains("GPU Box"), "message lists available nodes: {}", diag.message);

    let err = compile_yaml_detailed(
        &fx.db,
        &bad_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("unknown target node must fail strict compile");
    assert_eq!(err.code, "TARGET_NODE_NOT_FOUND");
    assert_eq!(err.details[0].code, "TARGET_NODE_NOT_FOUND");
    assert_eq!(err.details[0].path.as_deref(), Some("stages[0].steps[0].targetNodeName"));

    // Fallback policy: unknown node warns (TARGET_NODE_FALLBACK_LOCAL) and the step runs locally.
    let fb_yaml = workflow_yaml(
        "",
        "",
        &agent_step("implement", Some("implementer"), "        targetNodeName: Ghost Node\n"),
        Some("fallback"),
    );
    let result =
        validate_workflow_with_db(&fx.db, &fb_yaml, Some(WorkflowFormat::Yaml), Some(&fx.project.id)).await;
    assert!(result.valid, "diags={:?}", result.diagnostics);
    let diag = find_diag(&result, "TARGET_NODE_FALLBACK_LOCAL").expect("TARGET_NODE_FALLBACK_LOCAL");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Warning);
    assert_eq!(diag.path, "stages[0].steps[0].targetNodeName");

    let plan = compile_yaml(
        &fx.db,
        &fb_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback target node runs locally");
    assert_eq!(plan.tasks[0].target_node_id, None);
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));
    assert!(plan
        .binding_warnings
        .iter()
        .any(|w| w.code == "TARGET_NODE_FALLBACK_LOCAL"));

    // Unknown launch workerNodeId is a launch error, never ForceNode(raw).
    let plain_yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), ""), None);
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.worker_node_id = Some("ghost-node");
    let err = compile_yaml_detailed(&fx.db, &plain_yaml, args)
        .await
        .expect_err("unknown workerNodeId must fail launch");
    assert_eq!(err.code, "TARGET_NODE_NOT_FOUND");
    assert!(err.message.contains("ghost-node"), "err={}", err.message);

    // Launch workerNodeId by name resolves to the node id and targets the task remotely.
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.worker_node_id = Some("GPU Box");
    let plan = compile_yaml(&fx.db, &plain_yaml, args)
        .await
        .expect("worker node name override compiles");
    assert_eq!(plan.worker_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(plan.tasks[0].target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(
        plan.tasks[0].agent_connection_id, None,
        "run worker override yields a remote task with worker-side resolution"
    );
}

// ---------------------------------------------------------------------------
// 8. Remote-target tasks keep logical refs; coordinator never injects defaults
// ---------------------------------------------------------------------------

#[tokio::test]
async fn remote_target_task_preserves_logical_refs_and_no_coordinator_default() {
    let fx = setup_policy_fixture().await;
    let node = create_remote_node(&fx.db, "GPU Box").await;
    let extra = "        targetNodeName: GPU Box\n";

    // `opencode` is unprobed and the model is bogus on the coordinator: remote actors must
    // not perform any local lookup, catalog validation, or canonicalization.
    let roles = "  reviewer:\n    agentKind: opencode\n    model: bogus-for-coordinator\n";
    let yaml = workflow_yaml("", roles, &agent_step("review", Some("reviewer"), extra), None);
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("remote target must not validate coordinator catalog");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id, None);
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(task.config_options_json, "{}");
    let ncfg = parse_workflow_node_config(Some(&task.node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_kind.as_deref(), Some("opencode"));
    assert_eq!(ncfg.model.as_deref(), Some("bogus-for-coordinator"));
    assert_eq!(ncfg.binding_policy.as_deref(), Some("strict"));

    let cfg: TeamworkRunConfig =
        serde_json::from_str(&plan.run_config_json).expect("parse run config");
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(reviewer.agent_connection_id, None);
    assert!(!reviewer.config_options.contains_key("model"));
    assert!(cfg.binding_report[0].warnings.is_empty());

    // Preset role targeting a remote node stores logical refs in run config roles.
    create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Remote Squad".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Reviewer".to_string(),
                agent_connection_id: None,
                agent_kind: Some("opencode".to_string()),
                agent_name: Some("Opencode Unprobed".to_string()),
                config_options: std::collections::HashMap::from([
                    ("model".to_string(), "m1".to_string()),
                    ("thought_level".to_string(), "high".to_string()),
                ]),
                instructions: String::new(),
                enabled: true,
                target_node_id: Some(node.id.clone()),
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
    .expect("create remote squad preset");
    let preset_yaml = workflow_yaml(
        "  preset: Remote Squad\n",
        "",
        &agent_step("review", Some("reviewer"), ""),
        None,
    );
    let plan = compile_yaml(
        &fx.db,
        &preset_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile preset remote target");
    assert_eq!(plan.tasks[0].target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(plan.tasks[0].agent_connection_id, None);
    let ncfg = parse_workflow_node_config(Some(&plan.tasks[0].node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_kind.as_deref(), Some("opencode"));
    assert_eq!(ncfg.model.as_deref(), Some("m1"));
    let cfg: TeamworkRunConfig =
        serde_json::from_str(&plan.run_config_json).expect("parse run config");
    let reviewer = find_role_config(&cfg.roles, "reviewer").expect("reviewer role");
    assert_eq!(reviewer.agent_kind.as_deref(), Some("opencode"));
    assert_eq!(reviewer.agent_connection_id, None);
    assert_eq!(
        reviewer.config_options.get("thought_level").map(String::as_str),
        Some("high")
    );
    assert!(!reviewer.config_options.contains_key("model"));

    // Remote task with no agent/model declarations: logical fields stay empty and no
    // coordinator runtime/session/project default agent id is injected.
    let plain_yaml = workflow_yaml("", "", &agent_step("implement", Some("implementer"), extra), None);
    let plan = compile_yaml(
        &fx.db,
        &plain_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile remote default workflow");
    let task = &plan.tasks[0];
    assert_eq!(task.agent_connection_id, None);
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    let ncfg = parse_workflow_node_config(Some(&task.node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_connection_id, None);
    assert_eq!(ncfg.agent_kind, None);
    assert_eq!(ncfg.agent_name, None);
    assert_eq!(ncfg.model, None);
    assert_eq!(ncfg.binding_policy.as_deref(), Some("strict"));
    assert_eq!(plan.binding_report[0].agent.status, "remote");

    // Remote loop: evaluator/optimizer logical refs/targets preserved worker-side.
    let loop_yaml = r#"apiVersion: helix.workflow/v1
id: remote-loop
name: Remote Loop
version: 1
mode: strict
roles:
  reviewer:
    agentKind: opencode
    model: m1
stages:
  - id: loop_stage
    name: Loop Stage
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 2
        targetNodeName: GPU Box
        evaluator:
          role: reviewer
          prompt: "Evaluate"
        optimizer:
          role: implementer
          agentKind: claude-code
          agentName: Claude Code
          model: Claude Opus 4.5
          prompt: "Fix"
"#;
    let plan = compile_yaml(
        &fx.db,
        loop_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile remote loop");
    let task = &plan.tasks[0];
    assert_eq!(task.target_node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(task.agent_connection_id, None);
    let ncfg = parse_workflow_node_config(Some(&task.node_config_json)).expect("node config");
    assert_eq!(ncfg.agent_kind.as_deref(), Some("opencode"));
    assert_eq!(ncfg.model.as_deref(), Some("m1"));
    let evaluator = ncfg.evaluator.expect("evaluator");
    assert_eq!(evaluator.agent_connection_id, None);
    assert_eq!(evaluator.agent_kind.as_deref(), Some("opencode"));
    assert_eq!(evaluator.model.as_deref(), Some("m1"));
    assert_eq!(evaluator.target_node_id.as_deref(), Some(node.id.as_str()));
    assert!(!evaluator.config_options.contains_key("model"));
    let optimizer = ncfg.optimizer.expect("optimizer");
    assert_eq!(optimizer.agent_connection_id, None);
    assert_eq!(optimizer.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(optimizer.agent_name.as_deref(), Some("claude code"));
    assert_eq!(optimizer.model.as_deref(), Some("Claude Opus 4.5"));
    assert_eq!(optimizer.target_node_id.as_deref(), Some(node.id.as_str()));
    assert!(!optimizer.config_options.contains_key("model"));
}

// ---------------------------------------------------------------------------
// 9. Repo scope portability warnings, DB-aware listing, workspace back-compat
// ---------------------------------------------------------------------------

#[tokio::test]
async fn repo_scope_non_portable_warnings_db_aware_listing_and_backcompat() {
    let fx = setup_policy_fixture().await;
    let node = create_remote_node(&fx.db, "GPU Box").await;
    create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Portable Squad".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "reviewer".to_string(),
                label: "Reviewer".to_string(),
                agent_connection_id: None,
                agent_kind: Some("claude-code".to_string()),
                agent_name: Some("Claude Code".to_string()),
                config_options: std::collections::HashMap::from([(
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
    .expect("create portable squad preset");

    let roles = format!("  reviewer:\n    agentConnectionId: {}\n", fx.claude_a.id);
    let extra = format!("        targetNodeId: {}\n", node.id);
    let yaml = workflow_yaml(
        "  preset: Portable Squad\n",
        &roles,
        &agent_step("review", Some("reviewer"), &extra),
        None,
    );

    let repo_result = validate_workflow_with_db_scoped(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
        Some(WorkflowTargetScope::Repo),
        None,
    )
    .await;
    assert!(repo_result.valid, "repo warnings only: {:?}", repo_result.diagnostics);
    let codes_list = codes(&repo_result);
    assert!(codes_list.contains(&"NON_PORTABLE_AGENT_ID"), "codes={:?}", codes_list);
    assert!(codes_list.contains(&"NON_PORTABLE_TEAM_PRESET"), "codes={:?}", codes_list);
    assert!(codes_list.contains(&"NON_PORTABLE_TARGET_NODE"), "codes={:?}", codes_list);
    let agent_diag = find_diag(&repo_result, "NON_PORTABLE_AGENT_ID").unwrap();
    assert_eq!(agent_diag.path, "roles.reviewer.agentConnectionId");
    assert_eq!(agent_diag.severity, WorkflowDiagnosticSeverity::Warning);
    let preset_diag = find_diag(&repo_result, "NON_PORTABLE_TEAM_PRESET").unwrap();
    assert_eq!(preset_diag.path, "team.preset");
    let node_diag = find_diag(&repo_result, "NON_PORTABLE_TARGET_NODE").unwrap();
    assert_eq!(node_diag.path, "stages[0].steps[0].targetNodeId");

    let ws_result = validate_workflow_with_db_scoped(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
        Some(WorkflowTargetScope::Workspace),
        None,
    )
    .await;
    assert!(ws_result.valid, "diags={:?}", ws_result.diagnostics);
    assert!(
        !codes(&ws_result)
            .iter()
            .any(|c| c.starts_with("NON_PORTABLE_")),
        "workspace scope must not emit portability warnings: {:?}",
        ws_result.diagnostics
    );

    // Save directly into the repo scope: warnings allow save.
    let saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(fx.project.id.clone()),
            slug: Some("repo-pinned".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.replace("id: binding-policy-test", "id: repo-pinned"),
        },
    )
    .await
    .expect("repo workflow with portability warnings saves");
    assert!(saved.summary.valid);

    // Write a repo workflow whose UUID pin does not exist on this machine.
    let repo_dir = fx._tmp.path.join(".helix").join("workflows");
    std::fs::create_dir_all(&repo_dir).expect("create repo workflows dir");
    let broken_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    let broken_yaml = workflow_yaml(
        "",
        &format!("  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n", broken_uuid),
        &agent_step("review", Some("reviewer"), ""),
        None,
    )
    .replace("id: binding-policy-test", "id: repo-broken-pin");
    std::fs::write(repo_dir.join("repo-broken-pin.yaml"), &broken_yaml).expect("write repo workflow");

    // Existing UUID-bearing workspace workflow (connection exists locally) keeps working.
    let ws_uuid_yaml = workflow_yaml(
        "",
        &format!("  reviewer:\n    agentConnectionId: {}\n    model: Claude Opus 4.5\n", fx.claude_a.id),
        &agent_step("review", Some("reviewer"), ""),
        None,
    )
    .replace("id: binding-policy-test", "id: ws-uuid-pin");
    let saved_ws = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: Some("ws-uuid-pin".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: ws_uuid_yaml,
        },
    )
    .await
    .expect("workspace UUID workflow saves");
    assert!(saved_ws.summary.valid);
    let plan = compile_yaml(
        &fx.db,
        &saved_ws.raw_content,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("workspace UUID workflow compiles");
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));

    // DB-aware listing must not show the broken repo workflow as valid.
    let listed = helix_core::workflows::list_workflows_with_dirs(
        &fx.db,
        Some(&fx.project.id),
        Some(&fx._tmp.path),
        Some(&fx._tmp.path),
    )
    .await
    .expect("list workflows");
    let broken = listed
        .iter()
        .find(|w| w.workflow_id == "repo:repo-broken-pin")
        .expect("broken repo workflow listed");
    assert!(!broken.valid, "broken repo workflow must not be listed valid");
    assert!(
        broken.diagnostics.iter().any(|d| d.code == "UNKNOWN_AGENT_CONNECTION"
            && d.severity == WorkflowDiagnosticSeverity::Error),
        "diags={:?}",
        broken.diagnostics
    );
    assert!(
        broken.diagnostics.iter().any(|d| d.code == "NON_PORTABLE_AGENT_ID"),
        "diags={:?}",
        broken.diagnostics
    );
    let ws_listed = listed
        .iter()
        .find(|w| w.workflow_id.starts_with("workspace:") && w.slug == "ws-uuid-pin")
        .expect("workspace UUID workflow listed");
    assert!(ws_listed.valid);

    // Repo workflow with the author's local UUID resolves locally but flags portability.
    let saved_record = record_from_yaml(&saved.raw_content, WorkflowSourceKind::Repo);
    let saved_def = saved_record.definition.clone().expect("definition");
    let saved_input = StartWorkflowRunInput {
        session_id: fx.session.id.clone(),
        workflow_id: saved_record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: Some(fx.project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };
    let saved_resolved = validate_and_resolve_inputs(&saved_def, &saved_input.inputs, None)
        .expect("resolve saved inputs");
    let plan = compile_workflow_plan(&fx.db, &saved_record, &saved_input, &saved_resolved)
        .await
        .expect("repo pinned workflow still runs locally on the author's machine");
    assert_eq!(plan.tasks[0].agent_connection_id, None);
    let saved_ncfg =
        parse_workflow_node_config(Some(&plan.tasks[0].node_config_json)).expect("node config");
    assert_eq!(saved_ncfg.agent_connection_id, None);
    assert_eq!(saved_ncfg.agent_kind.as_deref(), Some("claude-code"));
    assert_eq!(saved_ncfg.agent_name.as_deref(), Some("Claude Code"));
    assert!(plan.binding_warnings.iter().any(|w| w.code == "NON_PORTABLE_AGENT_ID"));
    assert!(plan.binding_warnings.iter().any(|w| w.code == "NON_PORTABLE_TEAM_PRESET"));
    assert!(plan.binding_warnings.iter().any(|w| w.code == "NON_PORTABLE_TARGET_NODE"));

    // Same broken repo workflow with bindingPolicy: fallback warns (portability + skip) and
    // compiles via runtime defaults instead of failing.
    let fb_yaml = broken_yaml.replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n");
    let repo_fb = validate_workflow_with_db_scoped(
        &fx.db,
        &fb_yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
        Some(WorkflowTargetScope::Repo),
        None,
    )
    .await;
    assert!(repo_fb.valid, "diags={:?}", repo_fb.diagnostics);
    let codes_list = codes(&repo_fb);
    assert!(codes_list.contains(&"BINDING_WOULD_FALLBACK"), "codes={:?}", codes_list);
    assert!(codes_list.contains(&"NON_PORTABLE_AGENT_ID"), "codes={:?}", codes_list);

    let fb_record = record_from_yaml(&fb_yaml, WorkflowSourceKind::Repo);
    let fb_def = fb_record.definition.clone().expect("definition");
    let input = StartWorkflowRunInput {
        session_id: fx.session.id.clone(),
        workflow_id: fb_record.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: Some(fx.project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };
    let resolved = validate_and_resolve_inputs(&fb_def, &input.inputs, None).expect("inputs");
    let plan = compile_workflow_plan(&fx.db, &fb_record, &input, &resolved)
        .await
        .expect("fallback repo workflow compiles");
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));
    assert!(plan.binding_warnings.iter().any(|w| w.code == "PINNED_AGENT_ID_NOT_FOUND"));
    assert!(plan.binding_warnings.iter().any(|w| w.code == "NON_PORTABLE_AGENT_ID"));
}

// ---------------------------------------------------------------------------
// 10. Run defaults split + layered fallback chain + source reporting
// ---------------------------------------------------------------------------

#[tokio::test]
async fn run_defaults_split_and_layered_fallback_chain() {
    let fx = setup_policy_fixture().await;

    // Ambient session config (current model/config overrides) must not override team defaultModel.
    query("UPDATE sessions SET resolved_model = ?, config_overrides = ? WHERE id = ?")
        .bind("claude-sonnet-4-5")
        .bind(json!({"model": "claude-sonnet-4-5", "thought_level": "low"}).to_string())
        .bind(&fx.session.id)
        .execute(&fx.db)
        .await
        .expect("set ambient session config");

    let team = "  defaultModel: Claude Opus 4.5\n";
    let yaml = workflow_yaml(team, "", &agent_step("implement", Some("implementer"), ""), None);
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile team default model");
    let opts = parse_opts(&plan.tasks[0].config_options_json);
    assert_eq!(
        opts.get("model").map(String::as_str),
        Some("claude-opus-4-5"),
        "team.defaultModel must not be overridden by ambient session model/config"
    );
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));
    let entry = &plan.binding_report[0];
    assert_eq!(entry.agent.source, "runtimeDefaults");
    assert_eq!(entry.model.source.as_deref(), Some("teamDefaults"));
    assert_eq!(entry.model.status, "canonical");

    // Explicit launch config options form RunDefaults and beat team defaults.
    let mut run_opts = BTreeMap::new();
    run_opts.insert("model".to_string(), "Claude Sonnet 4.5".to_string());
    let mut args = CompileArgs::new(&fx.session.id, Some(&fx.project.id));
    args.config_options = Some(run_opts);
    let plan = compile_yaml(&fx.db, &yaml, args)
        .await
        .expect("compile explicit run defaults");
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("claude-sonnet-4-5")
    );
    assert_eq!(plan.binding_report[0].model.source.as_deref(), Some("runDefaults"));

    // Layered fallback: skip invalid role layer (agent + model), never jump straight to a
    // default while a lower declared layer (team defaults) exists.
    let team = "  defaultAgentKind: claude-code\n  defaultAgentName: Claude Code\n  defaultModel: Claude Sonnet 4.5\n";
    let roles = "  reviewer:\n    agentKind: nonexistent-kind\n    model: bogus-model\n";
    let fb_yaml = workflow_yaml(team, roles, &agent_step("review", Some("reviewer"), ""), Some("fallback"));
    let plan = compile_yaml(
        &fx.db,
        &fb_yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback walks lower layers");
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));
    assert_eq!(
        parse_opts(&plan.tasks[0].config_options_json)
            .get("model")
            .map(String::as_str),
        Some("claude-sonnet-4-5")
    );
    let entry = &plan.binding_report[0];
    assert_eq!(entry.agent.source, "teamDefaults");
    assert_eq!(entry.model.source.as_deref(), Some("teamDefaults"));
    let warning_codes: Vec<&str> = plan.binding_warnings.iter().map(|w| w.code.as_str()).collect();
    assert!(warning_codes.contains(&"UNKNOWN_AGENT_KIND"), "warnings={:?}", warning_codes);
    assert!(warning_codes.contains(&"MODEL_FALLBACK"), "warnings={:?}", warning_codes);
    let agent_skip = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "UNKNOWN_AGENT_KIND")
        .unwrap();
    assert_eq!(agent_skip.layer, "workflowRole:reviewer");
    let model_skip = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_FALLBACK")
        .unwrap();
    assert_eq!(model_skip.layer, "workflowRole:reviewer");
    assert_eq!(model_skip.reference, "bogus-model");

    // Without team defaults the fallback chain continues to the runtime session agent
    // (not the global default agent).
    let yaml_runtime_fallback = workflow_yaml(
        "",
        "  reviewer:\n    agentKind: nonexistent-kind\n",
        &agent_step("review", Some("reviewer"), ""),
        Some("fallback"),
    );
    let plan = compile_yaml(
        &fx.db,
        &yaml_runtime_fallback,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback walks runtime defaults");
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.claude_a.id.as_str()));
    assert_eq!(plan.binding_report[0].agent.source, "runtimeDefaults");

    // Session without an agent falls through to the project default agent.
    let no_agent_session = service::create_session(
        &fx.db,
        Some(fx.project.id.clone()),
        "No Agent Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    query("UPDATE sessions SET agent_connection_id = NULL WHERE id = ?")
        .bind(&no_agent_session.id)
        .execute(&fx.db)
        .await
        .expect("clear session agent");
    let plan = compile_yaml(
        &fx.db,
        &yaml_runtime_fallback,
        CompileArgs::new(&no_agent_session.id, Some(&fx.project.id)),
    )
    .await
    .expect("fallback walks project default");
    assert_eq!(plan.tasks[0].agent_connection_id.as_deref(), Some(fx.omp_default.id.as_str()));
    assert_eq!(plan.binding_report[0].agent.source, "projectDefaults");
}

// ---------------------------------------------------------------------------
// 11. Binding report persisted in config_json + run notes + started run result
// ---------------------------------------------------------------------------

#[tokio::test]
async fn binding_report_persisted_in_config_json_notes_and_started_run() {
    let fx = setup_policy_fixture().await;
    let roles = "  reviewer:\n    agentKind: nonexistent-kind\n";
    let yaml = workflow_yaml("", roles, &agent_step("review", Some("reviewer"), ""), Some("fallback"));
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile fallback workflow");
    let (run, _tasks) = persist_compiled_workflow_plan(None, &fx.db, &fx.session.id, &plan)
        .await
        .expect("persist run");
    let run_row = get_teamwork_run(&fx.db, &run.id).await.expect("reload run");
    let cfg: TeamworkRunConfig =
        serde_json::from_str(&run_row.config_json).expect("parse run config");
    assert_eq!(cfg.binding_report.len(), plan.binding_report.len());
    assert_eq!(
        cfg.binding_report[0].agent.resolved_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );
    assert!(cfg.binding_warnings.iter().any(|w| w.code == "UNKNOWN_AGENT_KIND"));
    let raw: Value = serde_json::from_str(&run_row.config_json).expect("raw config json");
    assert!(raw["bindingReport"].is_array(), "raw={}", raw);
    assert!(raw["bindingWarnings"].is_array(), "raw={}", raw);
    assert_eq!(raw["bindingReport"][0]["agent"]["resolvedId"], json!(fx.claude_a.id));

    let notes = list_teamwork_notes(&fx.db, &run.id).await.expect("notes");
    assert!(
        notes.iter().any(|n| n.content.contains("Bindings resolved for")),
        "notes={:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );
    assert!(
        notes.iter().any(|n| n.content.contains("Binding [UNKNOWN_AGENT_KIND]")
            && n.content.contains("stages[0].steps[0]")),
        "notes={:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );

    // started run detailed result returns the report/warnings; a human-gate-only workflow
    // with an unresolved YAML preset surfaces a top-level binding warning and a run note.
    let gate_yaml = r#"apiVersion: helix.workflow/v1
id: started-run-check
name: Started Run Check
version: 1
mode: strict
team:
  preset: missing-started-preset
stages:
  - id: gate
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Gate
        prompt: "Review the result"
"#;
    let saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: gate_yaml.to_string(),
        },
    )
    .await
    .expect("save human gate workflow");
    let started = start_workflow_run_detailed(
        None,
        fx.db.clone(),
        test_acp_manager(),
        StartWorkflowRunInput {
            session_id: fx.session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(fx.project.id.clone()),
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
    .expect("start detailed workflow");
    assert_eq!(started.run.workflow_slug.as_deref(), Some("started-run-check"));
    assert_eq!(started.binding_report.len(), 0);
    assert!(
        started
            .binding_warnings
            .iter()
            .any(|w| w.code == "UNRESOLVED_TEAM_PRESET"),
        "warnings={:?}",
        started.binding_warnings
    );
    let started_cfg: TeamworkRunConfig =
        serde_json::from_str(&started.run.config_json).expect("started run config");
    assert!(started_cfg
        .binding_warnings
        .iter()
        .any(|w| w.code == "UNRESOLVED_TEAM_PRESET"));
}

// ---------------------------------------------------------------------------
// 11b. workflow.run.started outbound payload carries bindingReport/bindingWarnings
// ---------------------------------------------------------------------------
#[tokio::test]
async fn started_event_payload_includes_binding_report_and_warnings() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let fx = setup_policy_fixture().await;
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock webhook receiver");
    let addr = listener.local_addr().expect("local addr");
    let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_bg = Arc::clone(&captured);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let cap = Arc::clone(&captured_bg);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 2048];
                let header_end = loop {
                    match socket.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };
                let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut content_len = 0usize;
                for line in header_text.split("\r\n").skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let body_start = header_end + 4;
                while buf.len() < body_start + content_len {
                    match socket.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                }
                let body = String::from_utf8_lossy(
                    &buf[body_start..(body_start + content_len).min(buf.len())],
                )
                .to_string();
                cap.lock().unwrap().push(body);
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = socket.shutdown().await;
            });
        }
    });

    let acp = test_acp_manager();
    create_workflow_outbound_webhook(
        &fx.db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(fx.project.id.clone()),
            name: "Started Receiver".to_string(),
            url: format!("http://127.0.0.1:{}/hook", addr.port()),
            events: vec![WORKFLOW_EVENT_RUN_STARTED.to_string()],
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");

    let gate_yaml = r#"apiVersion: helix.workflow/v1
id: started-event-flow
name: Started Event Flow
version: 1
mode: strict
team:
  preset: missing-started-preset
stages:
  - id: gate
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Gate
        prompt: "Review the result"
"#;
    let saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: gate_yaml.to_string(),
        },
    )
    .await
    .expect("save human gate workflow");
    let started = start_workflow_run_detailed(
        None,
        fx.db.clone(),
        Arc::clone(&acp),
        StartWorkflowRunInput {
            session_id: fx.session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(fx.project.id.clone()),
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
    .expect("start workflow");
    assert!(started
        .binding_warnings
        .iter()
        .any(|w| w.code == "UNRESOLVED_TEAM_PRESET"));

    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(5);
    let body = loop {
        if let Some(body) = captured.lock().unwrap().first().cloned() {
            break body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for workflow.run.started outbound payload"
        );
        tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
    };
    let parsed: Value = serde_json::from_str(&body).expect("valid outbound json");
    assert_eq!(parsed["event"], json!("workflow.run.started"));
    assert!(parsed["data"]["bindingReport"].is_array(), "payload={}", parsed);
    let warnings = parsed["data"]["bindingWarnings"]
        .as_array()
        .expect("bindingWarnings array");
    assert!(
        warnings
            .iter()
            .any(|w| w["code"] == json!("UNRESOLVED_TEAM_PRESET")),
        "payload={}",
        parsed
    );
    handle.abort();
}

// ---------------------------------------------------------------------------
// 12. Preview: strict->fallback confirmation, fallback policy, blocking errors
// ---------------------------------------------------------------------------

#[tokio::test]
async fn preview_workflow_run_strict_then_fallback_confirmation() {
    let fx = setup_policy_fixture().await;
    let repo_dir = fx._tmp.path.join(".helix").join("workflows");
    std::fs::create_dir_all(&repo_dir).expect("create repo workflows dir");

    let strict_yaml = workflow_yaml(
        "",
        "  reviewer:\n    agentKind: nonexistent-kind\n",
        &agent_step("review", Some("reviewer"), ""),
        None,
    )
    .replace("id: binding-policy-test", "id: preview-strict");
    std::fs::write(repo_dir.join("preview-strict.yaml"), &strict_yaml).expect("write strict preview");

    let fallback_yaml = strict_yaml.replace("mode: strict\n", "mode: strict\nbindingPolicy: fallback\n")
        .replace("id: preview-strict", "id: preview-fallback");
    std::fs::write(repo_dir.join("preview-fallback.yaml"), &fallback_yaml)
        .expect("write fallback preview");

    let preview_input = |workflow_id: &str, override_policy: Option<WorkflowBindingPolicy>| StartWorkflowRunInput {
        session_id: fx.session.id.clone(),
        workflow_id: workflow_id.to_string(),
        inputs: BTreeMap::new(),
        project_id: Some(fx.project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: override_policy,
        working_dir: None,
    };

    // Strict workflow: strict fails on UNKNOWN_AGENT_KIND, fallback resolves -> confirmation.
    let preview = preview_workflow_run(&fx.db, &preview_input("preview-strict", None)).await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Strict);
    assert!(preview.requires_fallback_confirmation);
    assert!(!preview.binding_report.is_empty());
    assert_eq!(
        preview.binding_report[0].agent.resolved_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );
    assert!(preview
        .binding_warnings
        .iter()
        .any(|w| w.code == "UNKNOWN_AGENT_KIND"));
    assert!(preview.errors.iter().any(|e| {
        e.code == "UNKNOWN_AGENT_KIND"
            && e.path.as_deref() == Some("roles.reviewer.agentKind")
            && e.actor.is_some()
    }));

    // Fallback workflow: resolves directly, no confirmation needed.
    let preview = preview_workflow_run(&fx.db, &preview_input("preview-fallback", None)).await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Fallback);
    assert!(!preview.requires_fallback_confirmation);
    assert!(preview.errors.is_empty(), "errors={:?}", preview.errors);
    assert!(preview
        .binding_warnings
        .iter()
        .any(|w| w.code == "UNKNOWN_AGENT_KIND"));
    assert_eq!(
        preview.binding_report[0].agent.resolved_id.as_deref(),
        Some(fx.claude_a.id.as_str())
    );

    // Explicit fallback override on a strict workflow: no confirmation needed.
    let preview = preview_workflow_run(
        &fx.db,
        &preview_input("preview-strict", Some(WorkflowBindingPolicy::Fallback)),
    )
    .await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Fallback);
    assert!(!preview.requires_fallback_confirmation);
    assert!(preview.errors.is_empty(), "errors={:?}", preview.errors);

    // Explicit strict override on a fallback workflow: hard errors, no fallback attempt.
    let preview = preview_workflow_run(
        &fx.db,
        &preview_input("preview-fallback", Some(WorkflowBindingPolicy::Strict)),
    )
    .await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Strict);
    assert!(!preview.requires_fallback_confirmation);
    assert!(preview
        .errors
        .iter()
        .any(|e| e.code == "UNKNOWN_AGENT_KIND"));

    // No agents at all: fallback also fails -> blocking NO_LOCAL_AGENT error, no confirmation.
    let empty_db = init_memory_db().await.expect("init memory db");
    let tmp = TempDir::new("helix-preview-empty");
    let project = service::create_project(
        &empty_db,
        "Empty Agents Project".to_string(),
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
        &empty_db,
        Some(project.id.clone()),
        "Empty Agents Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    let empty_repo = tmp.path.join(".helix").join("workflows");
    std::fs::create_dir_all(&empty_repo).expect("create dir");
    std::fs::write(empty_repo.join("no-agents.yaml"), &strict_yaml.replace("preview-strict", "no-agents"))
        .expect("write workflow");
    let preview = preview_workflow_run(
        &empty_db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: "no-agents".to_string(),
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
    .await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Strict);
    assert!(!preview.requires_fallback_confirmation);
    assert!(preview.binding_report.is_empty());
    assert!(
        preview.errors.iter().any(|e| e.code == "NO_LOCAL_AGENT"),
        "errors={:?}",
        preview.errors
    );
}

// ---------------------------------------------------------------------------
// 13. app_start_workflow: binding audit result + explicit-only RunDefaults
// ---------------------------------------------------------------------------

#[tokio::test]
async fn app_start_workflow_returns_binding_audit_and_never_injects_ambient_run_defaults() {
    let fx = setup_policy_fixture().await;
    let acp = test_acp_manager();
    let app_control = AppControlManager::default();

    // Ambient session state: launching session has its own model/config overrides.
    query("UPDATE sessions SET resolved_model = ?, config_overrides = ? WHERE id = ?")
        .bind("claude-sonnet-4-5")
        .bind(json!({"model": "claude-sonnet-4-5", "thought_level": "low"}).to_string())
        .bind(&fx.session.id)
        .execute(&fx.db)
        .await
        .expect("set ambient session config");

    let workflow_yaml = r#"apiVersion: helix.workflow/v1
id: app-start-binding-test
name: App Start Binding Test
version: 1
mode: strict
roles:
  reviewer:
    agentKind: claude-code
    agentName: Claude Code Two
    model: Claude Opus 4.5
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        prompt: "Do the work"
"#;
    let saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: workflow_yaml.to_string(),
        },
    )
    .await
    .expect("save app-start binding workflow");

    let ctx = WorkspaceContext {
        db: &fx.db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: None,
        calling_session_id: Some(fx.session.id.as_str()),
    };

    // 1. No explicit launch selections: ambient session agent/config must NOT become
    //    RunDefaults; workflow role binding wins (claude-code + Claude Code Two -> claude_b).
    let args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
    });
    let result = call_workspace_tool(&ctx, "app_start_workflow", args.as_object().unwrap())
        .await
        .expect("app_start_workflow without explicit selections");
    assert_eq!(result["ok"], json!(true));
    let run_id = result["runId"].as_str().expect("runId").to_string();
    let report = result["bindingReport"]
        .as_array()
        .expect("bindingReport array");
    assert_eq!(report.len(), 1, "report={}", result);
    assert_eq!(report[0]["agent"]["source"], json!("workflowRole:reviewer"));
    assert_eq!(
        report[0]["agent"]["resolvedId"],
        json!(fx.claude_b.id),
        "report={}",
        result
    );
    assert_eq!(report[0]["model"]["source"], json!("workflowRole:reviewer"));
    assert_eq!(report[0]["model"]["status"], json!("canonical"));
    assert_eq!(
        report[0]["model"]["resolvedValue"],
        json!("claude-opus-4-5")
    );
    assert!(result["bindingWarnings"].as_array().is_some());

    let tasks = list_teamwork_tasks(&fx.db, &run_id)
        .await
        .expect("list run tasks");
    assert_eq!(
        tasks[0].agent_connection_id.as_deref(),
        Some(fx.claude_b.id.as_str())
    );
    let task_opts: BTreeMap<String, String> =
        serde_json::from_str(&tasks[0].config_options_json).expect("parse task config options");
    assert_eq!(
        task_opts,
        BTreeMap::from([("model".to_string(), "claude-opus-4-5".to_string())]),
        "ambient session config must not leak into workflow tasks"
    );
    let run = get_teamwork_run(&fx.db, &run_id).await.expect("run row");
    let run_cfg: TeamworkRunConfig =
        serde_json::from_str(&run.config_json).expect("parse run config");
    assert_eq!(run_cfg.binding_report.len(), 1);
    assert_eq!(run_cfg.binding_report[0].agent.source, "workflowRole:reviewer");

    // For explicit launch selections to be the winning layer, the workflow must not
    // declare a higher-layer agent/model (role/step/team) for the actor.
    let run_defaults_workflow_yaml = r#"apiVersion: helix.workflow/v1
id: app-start-run-defaults-test
name: App Start Run Defaults Test
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        prompt: "Do the work"
"#;
    let run_defaults_saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: run_defaults_workflow_yaml.to_string(),
        },
    )
    .await
    .expect("save run-defaults workflow");

    // 2. No explicit launch selections on a workflow with no higher-layer binding:
    //    runtime session agent wins (claude_a), ambient session config is not injected.
    let implicit_args = json!({
        "workflowId": run_defaults_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
    });
    let implicit_result =
        call_workspace_tool(&ctx, "app_start_workflow", implicit_args.as_object().unwrap())
            .await
            .expect("app_start_workflow implicit runtime defaults");
    let implicit_report = implicit_result["bindingReport"]
        .as_array()
        .expect("bindingReport array");
    assert_eq!(implicit_report[0]["agent"]["source"], json!("runtimeDefaults"));
    assert_eq!(
        implicit_report[0]["agent"]["resolvedId"],
        json!(fx.claude_a.id)
    );
    assert_eq!(implicit_report[0]["model"]["status"], json!("default"));
    let implicit_run_id = implicit_result["runId"].as_str().expect("runId");
    let implicit_tasks = list_teamwork_tasks(&fx.db, implicit_run_id)
        .await
        .expect("list implicit run tasks");
    let implicit_task_opts: BTreeMap<String, String> = serde_json::from_str(
        &implicit_tasks[0].config_options_json,
    )
    .expect("parse implicit task config options");
    assert!(
        implicit_task_opts.is_empty(),
        "ambient session config must not be injected: {:?}",
        implicit_task_opts
    );

    // 3. Explicit launch selections form RunDefaults and resolve via the shared resolver
    //    (agent name normalization + model display-name canonicalization).
    let explicit_args = json!({
        "workflowId": run_defaults_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
        "agentConnectionId": "Claude Code Two",
        "model": "Claude Sonnet 4.5",
    });
    let explicit_result =
        call_workspace_tool(&ctx, "app_start_workflow", explicit_args.as_object().unwrap())
            .await
            .expect("app_start_workflow with explicit selections");
    let explicit_report = explicit_result["bindingReport"]
        .as_array()
        .expect("bindingReport array");
    assert_eq!(
        explicit_report[0]["agent"]["source"],
        json!("runDefaults"),
        "result={}",
        explicit_result
    );
    assert_eq!(
        explicit_report[0]["agent"]["resolvedId"],
        json!(fx.claude_b.id)
    );
    assert_eq!(explicit_report[0]["model"]["source"], json!("runDefaults"));
    assert_eq!(
        explicit_report[0]["model"]["resolvedValue"],
        json!("claude-sonnet-4-5")
    );
    let explicit_run_id = explicit_result["runId"].as_str().expect("runId");
    let explicit_tasks = list_teamwork_tasks(&fx.db, explicit_run_id)
        .await
        .expect("list explicit run tasks");
    let explicit_task_opts: BTreeMap<String, String> = serde_json::from_str(
        &explicit_tasks[0].config_options_json,
    )
    .expect("parse explicit task config options");
    assert_eq!(
        explicit_task_opts,
        BTreeMap::from([("model".to_string(), "claude-sonnet-4-5".to_string())]),
        "ambient session thought_level/config must not be injected"
    );

    // 4. Explicit UUID pin that does not exist on this machine -> structured
    //    BINDING_UNRESOLVED error with runDefaults details (no first-match rewrite).
    let bad_args = json!({
        "workflowId": run_defaults_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
        "agentConnectionId": "00000000-0000-4000-8000-000000000000",
    });
    let err = call_workspace_tool(&ctx, "app_start_workflow", bad_args.as_object().unwrap())
        .await
        .expect_err("unresolved explicit pin must fail");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    let details = err.details.as_ref().expect("structured details");
    let details_arr = details.as_array().expect("details array");
    assert!(
        details_arr.iter().any(|d| {
            d["code"] == json!("UNKNOWN_AGENT_CONNECTION")
                && d["path"] == json!("runDefaults.agentConnectionId")
                && d["actor"].is_string()
                && d["details"]["layer"] == json!("runDefaults")
        }),
        "details={}",
        details
    );
    let err_payload = err.to_json_value();
    assert_eq!(err_payload["error"]["code"], json!("BINDING_UNRESOLVED"));
    assert!(err_payload["error"]["details"].is_array());

    // 4b. Explicit ambiguous model display name surfaces as structured
    //     BINDING_UNRESOLVED (AMBIGUOUS_MODEL, never a first-match pick).
    let ambiguous_model_args = json!({
        "workflowId": run_defaults_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
        "agentConnectionId": fx.dup_models.id.clone(),
        "model": "Same Name",
    });
    let model_err = call_workspace_tool(
        &ctx,
        "app_start_workflow",
        ambiguous_model_args.as_object().unwrap(),
    )
    .await
    .expect_err("ambiguous model must fail");
    assert_eq!(model_err.code, "BINDING_UNRESOLVED");
    let model_details = model_err.details.as_ref().expect("model details");
    assert!(
        model_details.as_array().is_some_and(|arr| arr.iter().any(|d| {
            d["code"] == json!("AMBIGUOUS_MODEL")
                && d["path"] == json!("runDefaults.configOptions.model")
        })),
        "details={}",
        model_details
    );

    // 5. Preset override semantics: YAML team.preset soft-warns and still runs,
    //    explicit missing presetId is a hard error.
    let preset_workflow_yaml = r#"apiVersion: helix.workflow/v1
id: app-start-preset-soft
name: App Start Preset Soft
version: 1
mode: strict
team:
  preset: missing-app-start-preset
stages:
  - id: gate
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Gate
        prompt: "Review"
"#;
    let soft_saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: preset_workflow_yaml.to_string(),
        },
    )
    .await
    .expect("save preset-soft workflow");
    let soft_args = json!({
        "workflowId": soft_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
    });
    let soft_result = call_workspace_tool(&ctx, "app_start_workflow", soft_args.as_object().unwrap())
        .await
        .expect("YAML preset missing is soft");
    assert!(
        soft_result["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNRESOLVED_TEAM_PRESET"))),
        "result={}",
        soft_result
    );

    let hard_args = json!({
        "workflowId": soft_saved.summary.workflow_id.clone(),
        "sessionId": fx.session.id.clone(),
        "projectId": fx.project.id.clone(),
        "presetId": "does-not-exist",
    });
    let hard_err = call_workspace_tool(&ctx, "app_start_workflow", hard_args.as_object().unwrap())
        .await
        .expect_err("explicit missing preset override must fail");
    assert!(
        hard_err.message.contains("Team preset 'does-not-exist' not found"),
        "message={}",
        hard_err.message
    );
}

#[tokio::test]
async fn fallback_unknown_model_diagnostic_is_bounded_across_validation_preview_notes_and_started_event() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let fx = setup_policy_fixture().await;
    let big = seed_agent(&fx.db, "Big Catalog Agent", "big-catalog").await;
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

    let bounded_fragment = "Valid models: catalog-model-000, catalog-model-001, catalog-model-002, catalog-model-003, catalog-model-004, … and 115 more";
    let full_catalog_marker = "catalog-model-119";

    let roles = format!(
        "  reviewer:\n    agentConnectionId: {}\n    model: not-a-model\n",
        big.id
    );
    let yaml = workflow_yaml(
        "",
        &roles,
        &agent_step("review", Some("reviewer"), ""),
        Some("fallback"),
    );

    // 1. Validation diagnostics carry the bounded message.
    let validation = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    let diag = find_diag(&validation, "BINDING_WOULD_FALLBACK")
        .expect("BINDING_WOULD_FALLBACK diagnostic");
    assert!(
        diag.message.contains(bounded_fragment),
        "message={}",
        diag.message
    );
    assert!(
        !diag.message.contains(full_catalog_marker),
        "message must not embed the full catalog: {}",
        diag.message
    );

    // 2. Compiled plan warnings carry the bounded message.
    let plan = compile_yaml(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect("compile fallback workflow");
    let plan_warning = plan
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_FALLBACK")
        .expect("MODEL_FALLBACK warning");
    assert!(
        plan_warning.reason.contains(bounded_fragment),
        "reason={}",
        plan_warning.reason
    );
    assert!(
        !plan_warning.reason.contains(full_catalog_marker),
        "reason={}",
        plan_warning.reason
    );
    assert!(
        plan_warning.reason.len() < 512,
        "warning reason must stay compact, len={} reason={}",
        plan_warning.reason.len(),
        plan_warning.reason
    );

    // 3. Preview JSON carries the bounded message and stays small.
    let saved = save_workflow(
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.clone(),
        },
    )
    .await
    .expect("save fallback workflow");
    let start_input = |binding_policy_override: Option<WorkflowBindingPolicy>| StartWorkflowRunInput {
        session_id: fx.session.id.clone(),
        workflow_id: saved.summary.workflow_id.clone(),
        inputs: BTreeMap::new(),
        project_id: Some(fx.project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override,
        working_dir: None,
    };
    let preview = preview_workflow_run(&fx.db, &start_input(None)).await;
    assert_eq!(preview.policy, WorkflowBindingPolicy::Fallback);
    let preview_warning = preview
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_FALLBACK")
        .expect("preview MODEL_FALLBACK warning");
    assert!(
        preview_warning.reason.contains(bounded_fragment),
        "reason={}",
        preview_warning.reason
    );
    assert!(
        !preview_warning.reason.contains(full_catalog_marker),
        "reason={}",
        preview_warning.reason
    );
    let preview_json = serde_json::to_string(&preview).expect("serialize preview");
    assert!(preview_json.contains(bounded_fragment), "preview={}", preview_json);
    assert!(
        !preview_json.contains(full_catalog_marker),
        "preview JSON must not embed the full catalog: {}",
        preview_json
    );
    assert!(
        preview_json.len() < 4096,
        "preview JSON must stay compact, len={} preview={}",
        preview_json.len(),
        preview_json
    );

    // 4. Started run notes, persisted run config, and outbound started event all use
    //    the bounded message.
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock webhook receiver");
    let addr = listener.local_addr().expect("local addr");
    let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_bg = Arc::clone(&captured);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let cap = Arc::clone(&captured_bg);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 2048];
                let header_end = loop {
                    match socket.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };
                let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut content_len = 0usize;
                for line in header_text.split("\r\n").skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let body_start = header_end + 4;
                while buf.len() < body_start + content_len {
                    match socket.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                }
                let body = String::from_utf8_lossy(
                    &buf[body_start..(body_start + content_len).min(buf.len())],
                )
                .to_string();
                cap.lock().unwrap().push(body);
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = socket.shutdown().await;
            });
        }
    });

    let acp = test_acp_manager();
    create_workflow_outbound_webhook(
        &fx.db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(fx.project.id.clone()),
            name: "Bounded Diagnostics Receiver".to_string(),
            url: format!("http://127.0.0.1:{}/hook", addr.port()),
            events: vec![WORKFLOW_EVENT_RUN_STARTED.to_string()],
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");

    let started = start_workflow_run_detailed(
        None,
        fx.db.clone(),
        Arc::clone(&acp),
        start_input(None),
    )
    .await
    .expect("start fallback workflow");
    let started_warning = started
        .binding_warnings
        .iter()
        .find(|w| w.code == "MODEL_FALLBACK")
        .expect("started MODEL_FALLBACK warning");
    assert!(
        started_warning.reason.contains(bounded_fragment),
        "reason={}",
        started_warning.reason
    );
    assert!(
        !started_warning.reason.contains(full_catalog_marker),
        "reason={}",
        started_warning.reason
    );
    let started_cfg: TeamworkRunConfig =
        serde_json::from_str(&started.run.config_json).expect("parse started run config");
    assert!(
        started_cfg
            .binding_warnings
            .iter()
            .any(|w| w.code == "MODEL_FALLBACK" && w.reason.contains(bounded_fragment)),
        "config warnings={:?}",
        started_cfg.binding_warnings
    );
    assert!(
        !started.run.config_json.contains(full_catalog_marker),
        "run config must not embed the full catalog: {}",
        started.run.config_json
    );

    let notes = list_teamwork_notes(&fx.db, &started.run.id)
        .await
        .expect("list notes");
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains(bounded_fragment)),
        "notes must include the bounded model list: {:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );
    assert!(
        notes.iter().all(|n| !n.content.contains(full_catalog_marker)),
        "notes must not embed the full catalog: {:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );

    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(5);
    let body = loop {
        if let Some(body) = captured.lock().unwrap().first().cloned() {
            break body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for workflow.run.started outbound payload"
        );
        tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
    };
    let parsed: Value = serde_json::from_str(&body).expect("valid outbound json");
    assert_eq!(parsed["event"], json!("workflow.run.started"));
    let warnings = parsed["data"]["bindingWarnings"]
        .as_array()
        .expect("bindingWarnings array");
    assert!(
        warnings.iter().any(|w| {
            w["code"] == json!("MODEL_FALLBACK")
                && w["reason"]
                    .as_str()
                    .is_some_and(|reason| reason.contains(bounded_fragment))
        }),
        "payload={}",
        parsed
    );
    assert!(
        !body.contains(full_catalog_marker),
        "outbound payload must not embed the full catalog: {}",
        body
    );
    assert!(
        body.len() < 4096,
        "outbound payload must stay compact, len={} body={}",
        body.len(),
        body
    );
    handle.abort();
}

// ---------------------------------------------------------------------------
// 14. app_start_workflow: new-session rollback + deferred Captain child creation
// ---------------------------------------------------------------------------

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

async fn scalar_count(db: &Db, sql: &'static str) -> i64 {
    sqlx::query_scalar::<_, i64>(sql)
        .fetch_one(db)
        .await
        .expect("scalar count")
}

async fn create_policy_captain(fx: &PolicyFixture) -> Session {
    service::create_session_with_worker_and_kind(
        &fx.db,
        Some(fx.project.id.clone()),
        "Policy Captain".to_string(),
        Some(fx.claude_a.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .expect("create captain session")
}

#[tokio::test]
async fn app_start_workflow_new_session_rolls_back_on_strict_binding_failure() {
    let fx = setup_policy_fixture().await;
    let repo_dir = fx._tmp.path.join(".helix").join("workflows");
    std::fs::create_dir_all(&repo_dir).expect("create repo workflows dir");
    let yaml = workflow_yaml(
        "",
        "  reviewer:\n    agentKind: definitely-not-installed\n",
        &agent_step("review", Some("reviewer"), ""),
        None,
    )
    .replace("id: binding-policy-test", "id: app-start-rollback-strict");
    std::fs::write(repo_dir.join("app-start-rollback-strict.yaml"), &yaml)
        .expect("write strict unresolved workflow");

    let captain = create_policy_captain(&fx).await;
    let acp = test_acp_manager();
    let app_control = AppControlManager::default();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let ctx = WorkspaceContext {
        db: &fx.db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink_dyn),
        calling_session_id: Some(captain.id.as_str()),
    };

    let sessions_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await;
    let runs_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM teamwork_runs").await;
    let tasks_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM teamwork_tasks").await;
    let messages_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM messages").await;

    let args = json!({
        "workflowId": "app-start-rollback-strict",
        "projectId": fx.project.id.clone(),
        "title": "Rolled Back Workflow Child",
    });
    let err = call_workspace_tool(&ctx, "app_start_workflow", args.as_object().unwrap())
        .await
        .expect_err("strict unresolved binding must fail new-session launch");
    assert_eq!(err.code, "BINDING_UNRESOLVED");
    assert!(
        err.details
            .as_ref()
            .and_then(|d| d.as_array())
            .is_some_and(|arr| arr.iter().any(|d| d["code"] == json!("UNKNOWN_AGENT_KIND"))),
        "details={:?}",
        err.details
    );

    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await,
        sessions_before,
        "failed new-session launch must not leave an orphan session"
    );
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM teamwork_runs").await,
        runs_before
    );
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM teamwork_tasks").await,
        tasks_before
    );
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM messages").await,
        messages_before
    );
    let children_left: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE parent_session_id = ?")
            .bind(&captain.id)
            .fetch_one(&fx.db)
            .await
            .expect("count captain children");
    assert_eq!(children_left, 0);
    let workstreams = list_captain_workstreams(&fx.db, &acp, &captain.id)
        .await
        .expect("list captain workstreams");
    assert!(workstreams.is_empty(), "workstreams={:?}", workstreams);
    assert!(
        !sink
            .events()
            .iter()
            .any(|(name, _)| name == "captain-child-event"),
        "failed launch must not emit a Captain child event: {:?}",
        sink.events()
    );

    // Caller-supplied sessionId behavior is unchanged: an existing session is not rolled back on failure.
    let existing_args = json!({
        "workflowId": "app-start-rollback-strict",
        "sessionId": captain.id.clone(),
        "projectId": fx.project.id.clone(),
    });
    let existing_err =
        call_workspace_tool(&ctx, "app_start_workflow", existing_args.as_object().unwrap())
            .await
            .expect_err("strict unresolved binding must also fail for an existing session");
    assert_eq!(existing_err.code, "BINDING_UNRESOLVED");
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await,
        sessions_before,
        "failed caller-supplied-session launch must not delete the existing session"
    );
    assert!(
        service::get_session(&fx.db, captain.id.clone()).await.is_ok(),
        "captain session must still exist after failed caller-supplied-session launch"
    );
    assert!(
        !sink
            .events()
            .iter()
            .any(|(name, _)| name == "captain-child-event"),
        "failed existing-session launch must not emit a Captain child event: {:?}",
        sink.events()
    );
}

#[tokio::test]
async fn app_start_workflow_new_session_emits_captain_child_event_only_after_launch() {
    let fx = setup_policy_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: app-start-success-child
name: App Start Success Child
version: 1
mode: strict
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
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save success workflow");

    let captain = create_policy_captain(&fx).await;
    let acp = test_acp_manager();
    let app_control = AppControlManager::default();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let ctx = WorkspaceContext {
        db: &fx.db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink_dyn),
        calling_session_id: Some(captain.id.as_str()),
    };
    let sessions_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await;

    let args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "projectId": fx.project.id.clone(),
        "title": "Workflow Child Session",
    });
    let result = call_workspace_tool(&ctx, "app_start_workflow", args.as_object().unwrap())
        .await
        .expect("new-session workflow launch should succeed");
    assert_eq!(result["ok"], json!(true));
    let child_id = result["sessionId"].as_str().expect("sessionId").to_string();
    let run_id = result["runId"].as_str().expect("runId").to_string();
    assert_ne!(child_id, captain.id);

    let child = service::get_session(&fx.db, child_id.clone())
        .await
        .expect("created child session");
    assert_eq!(result["title"], json!("Workflow Child Session"));
    assert_eq!(child.title, "Workflow Child Session");
    assert_eq!(child.project_id.as_deref(), Some(fx.project.id.as_str()));
    assert_eq!(
        child.parent_session_id.as_deref(),
        Some(captain.id.as_str())
    );
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await,
        sessions_before + 1
    );

    let run = get_teamwork_run(&fx.db, &run_id)
        .await
        .expect("workflow run");
    assert_eq!(run.session_id, child_id);

    let workstreams = list_captain_workstreams(&fx.db, &acp, &captain.id)
        .await
        .expect("list captain workstreams");
    assert!(
        workstreams.iter().any(|ws| ws.session_id == child_id),
        "expected child workstream, got {:?}",
        workstreams
    );

    let events = sink.events();
    let run_updated_idx = events
        .iter()
        .position(|(name, payload)| {
            name == "teamwork:run_updated" && payload["id"] == json!(run_id)
        })
        .expect("teamwork:run_updated event");
    let created_indices: Vec<usize> = events
        .iter()
        .enumerate()
        .filter(|(_, (name, payload))| {
            name == "captain-child-event"
                && payload["eventKind"] == json!("created")
                && payload["childSessionId"] == json!(child_id)
        })
        .map(|(idx, _)| idx)
        .collect();
    assert_eq!(created_indices.len(), 1, "events={:?}", events);
    let created_idx = created_indices[0];
    let (_, created_payload) = &events[created_idx];
    assert_eq!(
        created_payload["captainSessionId"],
        json!(captain.id)
    );
    assert_eq!(
        created_payload["childTitle"],
        json!("Workflow Child Session")
    );
    assert_eq!(created_payload["projectId"], json!(fx.project.id));
    assert!(
        run_updated_idx < created_idx,
        "Captain child `created` event must be deferred until after launch succeeds: {:?}",
        events
    );
    assert!(
        events.iter().any(|(name, payload)| {
            name == "app-control-changed" && payload["scope"] == json!("sessions")
        }),
        "expected sessions refresh event: {:?}",
        events
    );
}

#[tokio::test]
async fn app_start_workflow_invalid_caller_session_id_is_unchanged() {
    let fx = setup_policy_fixture().await;
    let yaml = r#"apiVersion: helix.workflow/v1
id: app-start-invalid-session
name: App Start Invalid Session
version: 1
mode: strict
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
        &fx.db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(fx.project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save workflow");

    let captain = create_policy_captain(&fx).await;
    let acp = test_acp_manager();
    let app_control = AppControlManager::default();
    let sink = RecordingEventSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let ctx = WorkspaceContext {
        db: &fx.db,
        acp_manager: Arc::clone(&acp),
        app_control: &app_control,
        sink: Some(&sink_dyn),
        calling_session_id: Some(captain.id.as_str()),
    };
    let sessions_before = scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await;
    let missing_id = "00000000-0000-4000-8000-000000000000";
    let args = json!({
        "workflowId": saved.summary.workflow_id.clone(),
        "sessionId": missing_id,
        "projectId": fx.project.id.clone(),
    });
    let err = call_workspace_tool(&ctx, "app_start_workflow", args.as_object().unwrap())
        .await
        .expect_err("invalid caller-supplied sessionId must fail");
    assert_eq!(err.code, "NOT_FOUND");
    assert!(
        err.message.contains("Session not found"),
        "message={}",
        err.message
    );
    assert_eq!(
        scalar_count(&fx.db, "SELECT COUNT(*) FROM sessions").await,
        sessions_before
    );
    assert!(service::get_session(&fx.db, missing_id.to_string())
        .await
        .is_err());
    let workstreams = list_captain_workstreams(&fx.db, &acp, &captain.id)
        .await
        .expect("list captain workstreams");
    assert!(workstreams.is_empty(), "workstreams={:?}", workstreams);
    assert!(
        !sink
            .events()
            .iter()
            .any(|(name, _)| name == "captain-child-event"),
        "failed launch must not emit a Captain child event: {:?}",
        sink.events()
    );
}

#[tokio::test]
async fn corrupt_team_preset_roles_json_is_structured_error_in_validator_and_compiler() {
    let fx = setup_policy_fixture().await;
    let preset = create_team_preset(
        &fx.db,
        TeamPresetInput {
            name: "Corrupt Preset".to_string(),
            description: String::new(),
            project_id: None,
            roles: vec![TeamRoleConfig {
                role: "implementer".to_string(),
                label: "Implementer".to_string(),
                agent_connection_id: Some(fx.claude_a.id.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: std::collections::HashMap::new(),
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
    .expect("create preset to corrupt");
    query("UPDATE team_presets SET roles_json = ? WHERE id = ?")
        .bind("{not-valid-json")
        .bind(&preset.id)
        .execute(&fx.db)
        .await
        .expect("corrupt team preset roles_json");

    let yaml = workflow_yaml(
        "  preset: Corrupt Preset\n",
        "",
        &agent_step("implement", Some("implementer"), ""),
        None,
    );

    let result = validate_workflow_with_db(
        &fx.db,
        &yaml,
        Some(WorkflowFormat::Yaml),
        Some(&fx.project.id),
    )
    .await;
    assert!(!result.valid, "corrupt preset roles must fail validation");
    let diag = find_diag(&result, "PRESET_ROLES_INVALID").expect("PRESET_ROLES_INVALID diagnostic");
    assert_eq!(diag.severity, WorkflowDiagnosticSeverity::Error);
    assert_eq!(diag.path, "team.preset");
    assert!(diag.line.is_some());
    assert!(diag.message.contains("Corrupt Preset"), "message={}", diag.message);
    assert!(diag.message.contains(&preset.id), "message={}", diag.message);

    let err = compile_yaml_detailed(
        &fx.db,
        &yaml,
        CompileArgs::new(&fx.session.id, Some(&fx.project.id)),
    )
    .await
    .expect_err("corrupt preset roles must fail compilation instead of falling back");
    assert_eq!(err.code, "PRESET_ROLES_INVALID");
    assert!(err.message.contains("Corrupt Preset"), "message={}", err.message);
    assert!(err.message.contains(&preset.id), "message={}", err.message);
}
