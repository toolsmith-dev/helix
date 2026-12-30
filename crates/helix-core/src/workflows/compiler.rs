use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::query;
use uuid::Uuid;

use crate::acp::protocol::SessionConfigOption;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::AgentConnection;
use crate::service::{self, AcpSessionManager, AgentRefError};
use crate::teamwork::engine::{
    ensure_teamwork_mcp_attached, ensure_teamwork_run_integration_worktree, execute_teamwork_dag,
    validate_teamwork_agents,
};
use crate::teamwork::{
    add_teamwork_note, default_team_roles, emit_run_updated, emit_task_updated, get_team_preset,
    get_teamwork_run, list_team_presets, list_teamwork_tasks, normalize_max_retries,
    resolve_worker_node_id_by_ref, validate_task_dag, TeamPreset, TeamRoleConfig, TeamworkRun,
    TeamworkRunConfig, TeamworkTask, UpsertTeamworkTaskInput,
};

use super::bindings::{
    build_binding_layers, find_preset_role, find_workflow_role_binding, normalize_role_key,
    resolve_binding_layers, resolve_loop_actor_role, resolve_opaque_binding_layers,
    resolve_step_role, target_ref_is_remote, AgentBindingLayer, BindingLayerRequest,
    BindingSource, ModelStatus, ResolvedAgentBinding, DEFAULT_IMPLEMENTER_ROLE,
    DEFAULT_REVIEWER_ROLE,
};
use super::schema::{
    CheckExpectation, CheckOnFail, HumanGateActions, LoopAgentSpec, LoopCheckSpec,
    LoopExhaustedPolicy, StartWorkflowRunInput, WorkflowDefinition, WorkflowDiagnosticSeverity,
    WorkflowMode, WorkflowRecord, WorkflowRoleBinding, WorkflowStep, WorkflowStepKind,
    WorkflowTeamDefaults, DEFAULT_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, MIN_LOOP_ITERATIONS,
};
use super::store::{get_workflow, validate_workflow};
use super::template::validate_and_resolve_inputs;
use super::validator::validate_definition;

pub const EXECUTION_MODE_STRICT_WORKFLOW: &str = "strict_workflow";
pub const EXECUTION_MODE_GUIDED_WORKFLOW: &str = "guided_workflow";

/// Strictly clamps a loop iteration cap into `MIN_LOOP_ITERATIONS..=MAX_LOOP_ITERATIONS` (`1..=10`),
/// defaulting to `DEFAULT_LOOP_ITERATIONS` (`3`) when unspecified.
pub fn clamp_loop_max_iterations(raw: Option<u32>) -> u32 {
    raw.unwrap_or(DEFAULT_LOOP_ITERATIONS)
        .clamp(MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS)
}

/// Per-task workflow metadata serialized into `teamwork_tasks.node_config_json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowNodeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    pub stage_id: String,
    pub stage_name: String,
    #[serde(default)]
    pub stage_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    // Deterministic Shell Check fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<CheckExpectation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_fail: Option<CheckOnFail>,
    // Human Gate fields
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<HumanGateActions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_hours: Option<u32>,
    // Bounded Loop fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(default, alias = "pass_when", skip_serializing_if = "Option::is_none")]
    pub pass_when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_exhausted: Option<LoopExhaustedPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator: Option<LoopAgentSpec>,
    #[serde(default, alias = "fixer", skip_serializing_if = "Option::is_none")]
    pub optimizer: Option<LoopAgentSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_fix_check: Option<LoopCheckSpec>,
}

pub fn parse_workflow_node_config(raw: Option<&str>) -> Option<WorkflowNodeConfig> {
    raw.and_then(|s| serde_json::from_str::<WorkflowNodeConfig>(s).ok())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompiledWorkflowTask {
    pub task_key: String,
    pub title: String,
    pub description: String,
    pub acceptance_criteria: String,
    pub assigned_role: String,
    pub agent_connection_id: Option<String>,
    pub config_options_json: String,
    pub depends_on: Vec<String>,
    pub depends_on_json: String,
    pub use_worktree: bool,
    pub max_retries: i64,
    pub position: i64,
    pub target_node_id: Option<String>,
    pub node_kind: String,
    pub node_config: WorkflowNodeConfig,
    pub node_config_json: String,
    pub output_schema_json: Option<String>,
    pub loop_group_id: Option<String>,
    pub loop_max_iterations: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledWorkflowPlan {
    pub workflow_id: String,
    pub workflow_slug: String,
    pub workflow_name: String,
    pub workflow_version: i64,
    pub execution_mode: String,
    pub goal_prompt: String,
    pub preset_id: Option<String>,
    pub worker_node_id: Option<String>,
    pub resolved_inputs: BTreeMap<String, Value>,
    pub workflow_inputs_json: String,
    pub run_config: TeamworkRunConfig,
    pub run_config_json: String,
    pub tasks: Vec<CompiledWorkflowTask>,
}

enum WorkerOverride {
    Inherit,
    ForceLocal,
    ForceNode(String),
}

fn humanize_role_label(key: &str) -> String {
    key.split(['_', '-'])
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn slugify_preset_name(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

pub(crate) async fn find_preset_by_ref(
    db: &Db,
    project_id: Option<&str>,
    raw_ref: &str,
) -> Option<TeamPreset> {
    let needle = raw_ref.trim();
    if needle.is_empty() {
        return None;
    }
    if let Ok(exact) = get_team_preset(db, needle).await {
        return Some(exact);
    }
    let presets = list_team_presets(db, project_id.map(str::to_string))
        .await
        .ok()?;
    let lower = needle.to_ascii_lowercase();
    if let Some(by_name) = presets
        .iter()
        .find(|p| p.name.trim().to_ascii_lowercase() == lower)
    {
        return Some(by_name.clone());
    }
    let slug_needle = slugify_preset_name(needle);
    if !slug_needle.is_empty() {
        if let Some(by_slug) = presets
            .iter()
            .find(|p| slugify_preset_name(&p.name) == slug_needle)
        {
            return Some(by_slug.clone());
        }
    }
    None
}

async fn resolve_worker_override(db: &Db, raw_node: Option<&str>) -> WorkerOverride {
    let Some(trimmed) = raw_node.map(str::trim).filter(|s| !s.is_empty()) else {
        return WorkerOverride::Inherit;
    };
    if trimmed.eq_ignore_ascii_case("local") {
        return WorkerOverride::ForceLocal;
    }
    let resolved = resolve_worker_node_id_by_ref(db, trimmed)
        .await
        .unwrap_or_else(|| trimmed.to_string());
    WorkerOverride::ForceNode(resolved)
}

async fn resolve_step_target_node(
    db: &Db,
    step_target: Option<&str>,
    run_override: &WorkerOverride,
    role_target: Option<&str>,
    session_target: Option<&str>,
) -> Option<String> {
    if let Some(raw) = step_target.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.eq_ignore_ascii_case("local") {
            return None;
        }
        return Some(
            resolve_worker_node_id_by_ref(db, raw)
                .await
                .unwrap_or_else(|| raw.to_string()),
        );
    }

    match run_override {
        WorkerOverride::ForceLocal => None,
        WorkerOverride::ForceNode(nid) => Some(nid.clone()),
        WorkerOverride::Inherit => {
            if let Some(rt) = role_target.map(str::trim).filter(|s| !s.is_empty()) {
                if rt.eq_ignore_ascii_case("local") {
                    return None;
                }
                return Some(rt.to_string());
            }
            session_target
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("local"))
                .map(str::to_string)
        }
    }
}

fn explicit_target_remote(raw: Option<&str>) -> Option<bool> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|target| !target.eq_ignore_ascii_case("local"))
}

/// Mirrors `resolve_step_target_node` for target classification only: loop/substep
/// target > parent step target > run worker override > role target > session worker.
fn actor_target_is_remote(
    spec_target: Option<&str>,
    step_target: Option<&str>,
    role_target: Option<&str>,
    run_override: &WorkerOverride,
    session_target: Option<&str>,
) -> bool {
    if let Some(is_remote) = explicit_target_remote(spec_target) {
        return is_remote;
    }
    if let Some(is_remote) = explicit_target_remote(step_target) {
        return is_remote;
    }
    match run_override {
        WorkerOverride::ForceLocal => false,
        WorkerOverride::ForceNode(_) => true,
        WorkerOverride::Inherit => {
            if let Some(is_remote) = explicit_target_remote(role_target) {
                return is_remote;
            }
            explicit_target_remote(session_target).unwrap_or(false)
        }
    }
}

fn extract_validated_definition(record: &WorkflowRecord) -> Result<WorkflowDefinition, String> {
    let def = if let Some(ref existing) = record.definition {
        existing.clone()
    } else {
        let validation = validate_workflow(&record.raw_content, Some(record.summary.format));
        if !validation.valid {
            let errs: Vec<String> = validation
                .diagnostics
                .iter()
                .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
                .map(|d| format!("[{}] {}: {}", d.code, d.path, d.message))
                .collect();
            return Err(format!(
                "Workflow '{}' failed validation: {}",
                record.summary.slug,
                errs.join("; ")
            ));
        }
        validation.definition.ok_or_else(|| {
            format!(
                "Workflow '{}' could not be parsed into a valid definition",
                record.summary.slug
            )
        })?
    };

    let diags = validate_definition(&def);
    let errs: Vec<String> = diags
        .iter()
        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
        .map(|d| format!("[{}] {}: {}", d.code, d.path, d.message))
        .collect();
    if !errs.is_empty() {
        return Err(format!(
            "Workflow '{}' failed validation: {}",
            record.summary.slug,
            errs.join("; ")
        ));
    }

    Ok(def)
}

fn synthesize_goal_prompt(
    def: &WorkflowDefinition,
    resolved_inputs: &BTreeMap<String, Value>,
    goal_override: Option<&str>,
) -> String {
    if let Some(g) = goal_override.map(str::trim).filter(|s| !s.is_empty()) {
        return g.to_string();
    }

    if let Some((primary_name, _)) = def.inputs.iter().find(|(_, spec)| spec.primary) {
        if let Some(primary_val) = resolved_inputs.get(primary_name).and_then(|v| v.as_str()) {
            let trimmed = primary_val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }

    let mut pairs = Vec::new();
    for (k, v) in resolved_inputs {
        let formatted = match v {
            Value::Null => continue,
            Value::String(s) if s.trim().is_empty() => continue,
            Value::String(s) => s.trim().to_string(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            other => other.to_string(),
        };
        pairs.push(format!("{}={}", k, formatted));
    }

    if pairs.is_empty() {
        def.name.trim().to_string()
    } else {
        format!("{} ({})", def.name.trim(), pairs.join(", "))
    }
}

fn clean_opt_str(opt: Option<&str>) -> Option<String> {
    opt.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[derive(Default)]
struct CompilationResolutionCaches {
    agent_refs: HashMap<String, Result<AgentConnection, AgentRefError>>,
    catalogs: HashMap<String, Option<Vec<SessionConfigOption>>>,
}

fn agent_ref_error_message(err: &AgentRefError) -> String {
    match err {
        AgentRefError::NotFound { reference } => format!(
            "agent connection '{}' was not found; use an agent connection id or exact connection name",
            reference
        ),
        AgentRefError::Ambiguous {
            reference,
            matching_ids,
        } => format!(
            "agent connection name '{}' matches multiple connections ({}); use the connection id instead",
            reference,
            matching_ids.join(", ")
        ),
    }
}

fn agent_label(agent: &AgentConnection) -> String {
    format!("{} ({})", agent.name.trim(), agent.id)
}

/// Resolves agent + model + config options for one workflow actor using the shared
/// precedence contract. Explicit agent references are canonicalized to connection ids;
/// explicit models are validated/canonicalized against the winning agent's persisted
/// catalog. Known-invalid models fail compilation, while an unavailable catalog keeps
/// the raw value so runtime validation applies.
async fn resolve_compilation_binding(
    db: &Db,
    layers: &[AgentBindingLayer],
    caches: &mut CompilationResolutionCaches,
    context: &str,
    target_remote: bool,
) -> Result<ResolvedAgentBinding, String> {
    // Remote worker agent ids and catalogs live on the remote peer. Never resolve
    // them, validate them, or canonicalize them against the local database; keep
    // the winning workflow/preset/run references opaque so dispatch forwards them.
    if target_remote {
        return Ok(resolve_opaque_binding_layers(layers));
    }
    let pre = resolve_binding_layers(layers, None);
    let mut resolved_agent: Option<AgentConnection> = None;
    if let Some(raw_agent) = pre.agent_connection_id.as_deref() {
        let looked_up = match caches.agent_refs.get(raw_agent) {
            Some(cached) => cached.clone(),
            None => {
                let resolved = service::resolve_agent_connection_ref(db, raw_agent).await;
                caches
                    .agent_refs
                    .insert(raw_agent.to_string(), resolved.clone());
                resolved
            }
        };
        match looked_up {
            Ok(agent) => resolved_agent = Some(agent),
            Err(err) => {
                // Stale runtime/session/project defaults fall through to executor fallback;
                // workflow-declared and preset agent references must resolve.
                if !matches!(pre.agent_source, Some(BindingSource::RuntimeDefaults)) {
                    return Err(format!("{}: {}", context, agent_ref_error_message(&err)));
                }
            }
        }
    }

    let catalog = match resolved_agent.as_ref() {
        Some(agent) => {
            if !caches.catalogs.contains_key(&agent.id) {
                let loaded = service::load_agent_config_catalog_options(db, &agent.id).await;
                caches.catalogs.insert(agent.id.clone(), loaded);
            }
            caches.catalogs.get(&agent.id).cloned().flatten()
        }
        None => None,
    };

    let mut resolved = resolve_binding_layers(layers, catalog.as_deref());
    if let Some(agent) = resolved_agent.as_ref() {
        resolved.agent_connection_id = Some(agent.id.clone());
    } else if matches!(pre.agent_source, Some(BindingSource::RuntimeDefaults)) {
        resolved.agent_connection_id = None;
    }

    let label = resolved_agent
        .as_ref()
        .map(agent_label)
        .unwrap_or_else(|| "the resolved agent".to_string());
    match &resolved.model_status {
        ModelStatus::Default
        | ModelStatus::Canonical { .. }
        | ModelStatus::CatalogUnavailable { .. } => {}
        ModelStatus::Unknown { raw, valid_values } => {
            let valid = if valid_values.is_empty() {
                "<none>".to_string()
            } else {
                valid_values.join(", ")
            };
            return Err(format!(
                "{}: model '{}' is not available on agent {}. Valid models: {}",
                context, raw, label, valid
            ));
        }
        ModelStatus::OptionUnavailable { raw } => {
            return Err(format!(
                "{}: agent {} does not expose a model configuration option; remove model '{}'",
                context, label, raw
            ));
        }
    }

    Ok(resolved)
}

#[allow(clippy::too_many_arguments)]
async fn resolve_loop_agent_spec(
    db: &Db,
    spec: &LoopAgentSpec,
    step: &WorkflowStep,
    default_role: &str,
    default_use_worktree: bool,
    workflow_roles: &BTreeMap<String, WorkflowRoleBinding>,
    preset_roles: &[TeamRoleConfig],
    team_defaults: Option<&WorkflowTeamDefaults>,
    run_agent_override: Option<&str>,
    run_config_options: &BTreeMap<String, String>,
    runtime_agent_connection_id: Option<&str>,
    session_worker_node_id: Option<&str>,
    role_by_key: &HashMap<String, &TeamRoleConfig>,
    run_worker_override: &WorkerOverride,
    caches: &mut CompilationResolutionCaches,
    actor_name: &str,
) -> Result<LoopAgentSpec, String> {
    let resolved_role = resolve_loop_actor_role(spec, step, default_role);
    let workflow_role = find_workflow_role_binding(workflow_roles, &resolved_role);
    let preset_role = find_preset_role(preset_roles, &resolved_role);
    let role_cfg = role_by_key.get(&resolved_role).copied();
    let explicit_target = clean_opt_str(spec.target_node_id.as_deref())
        .or_else(|| clean_opt_str(step.target_node_id.as_deref()));
    let resolved_target = resolve_step_target_node(
        db,
        explicit_target.as_deref(),
        run_worker_override,
        role_cfg.and_then(|rc| rc.target_node_id.as_deref()),
        session_worker_node_id,
    )
    .await;
    let target_remote = target_ref_is_remote(resolved_target.as_deref());
    let layers = build_binding_layers(&BindingLayerRequest {
        loop_spec: Some(spec),
        step: Some(step),
        workflow_role,
        preset_role,
        run_agent_connection_id: run_agent_override,
        run_config_options: Some(run_config_options),
        team_defaults,
        runtime_agent_connection_id: if target_remote {
            None
        } else {
            runtime_agent_connection_id
        },
        runtime_config_options: None,
        agent_default_config_options: None,
    });
    let context = format!("Workflow task '{}' ({})", step.id.trim(), actor_name);
    let binding =
        resolve_compilation_binding(db, &layers, caches, &context, target_remote).await?;
    let resolved_model = binding.resolved_model().map(str::to_string);

    let mut merged_skills = Vec::new();
    let mut seen_skills = HashSet::new();
    for s in step.skills.iter().chain(spec.skills.iter()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() && seen_skills.insert(trimmed.to_string()) {
            merged_skills.push(trimmed.to_string());
        }
    }

    let mut resolved = spec.clone();
    resolved.role = Some(resolved_role);
    resolved.use_worktree = Some(spec.use_worktree.unwrap_or(default_use_worktree));
    resolved.agent_connection_id = binding.agent_connection_id;
    resolved.model = resolved_model;
    resolved.target_node_id = resolved_target;
    resolved.config_options = binding.config_options;
    resolved.skills = merged_skills;
    Ok(resolved)
}

/// Compiles a validated `WorkflowRecord` + launch inputs into a deterministic Stage-DAG plan
/// ready to be persisted into `teamwork_runs` and `teamwork_tasks` without any Planner LLM turn.
pub async fn compile_workflow_plan(
    db: &Db,
    record: &WorkflowRecord,
    input: &StartWorkflowRunInput,
    resolved_inputs: &BTreeMap<String, Value>,
) -> Result<CompiledWorkflowPlan, String> {
    let def = extract_validated_definition(record)?;
    let session = service::get_session(db, input.session_id.clone()).await?;

    let effective_project_id = clean_opt_str(input.project_id.as_deref())
        .or_else(|| clean_opt_str(session.project_id.as_deref()));

    let project_default_agent = match effective_project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .ok()
            .and_then(|p| p.default_agent_connection_id),
        None => None,
    };

    // Preset resolution precedence: input.preset_id > def.team.preset
    let preset = if let Some(explicit_pid) = clean_opt_str(input.preset_id.as_deref()) {
        let found = find_preset_by_ref(db, effective_project_id.as_deref(), &explicit_pid)
            .await
            .ok_or_else(|| format!("Team preset '{}' not found", explicit_pid))?;
        Some(found)
    } else if let Some(default_preset_ref) = def
        .team
        .as_ref()
        .and_then(|t| clean_opt_str(t.preset.as_deref()))
    {
        find_preset_by_ref(db, effective_project_id.as_deref(), &default_preset_ref).await
    } else {
        None
    };

    let run_agent_override = clean_opt_str(input.agent_connection_id.as_deref());
    let runtime_agent_connection_id = clean_opt_str(session.agent_connection_id.as_deref())
        .or_else(|| clean_opt_str(project_default_agent.as_deref()));

    let run_worker_override = resolve_worker_override(db, input.worker_node_id.as_deref()).await;

    let run_config_options: BTreeMap<String, String> = input
        .config_options
        .as_ref()
        .map(|opts| {
            opts.iter()
                .filter(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
                .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
                .collect()
        })
        .unwrap_or_default();

    let preset_roles: Vec<TeamRoleConfig> = match preset.as_ref() {
        Some(p) => serde_json::from_str(&p.roles_json).unwrap_or_default(),
        None => Vec::new(),
    };
    let mut roles: Vec<TeamRoleConfig> = if preset_roles.is_empty() {
        default_team_roles(None)
    } else {
        preset_roles.clone()
    };

    // Resolve role worker-node targets under run-level worker overrides.
    for role in &mut roles {
        role.role = normalize_role_key(&role.role);
        match &run_worker_override {
            WorkerOverride::ForceLocal => {
                role.target_node_id = None;
            }
            WorkerOverride::ForceNode(nid) => {
                role.target_node_id = Some(nid.clone());
            }
            WorkerOverride::Inherit => {
                if let Some(raw_target) = role.target_node_id.clone() {
                    if let Some(resolved) = resolve_worker_node_id_by_ref(db, &raw_target).await {
                        role.target_node_id = Some(resolved);
                    }
                }
            }
        }
    }

    // Collect all role keys referenced by agent/loop steps and ensure they exist in `roles`.
    // Loop containers are not executing actors: only agent steps and loop evaluator/optimizer
    // substeps count as local/remote role consumers. A loop container that inherits its role
    // from a remote-only evaluator/optimizer must not force that role's agent/model binding
    // through local resolution or catalog validation.
    let mut actor_role_keys: HashSet<String> = HashSet::new();
    let mut role_has_local_actor: HashSet<String> = HashSet::new();
    let mut role_has_remote_actor: HashSet<String> = HashSet::new();
    // Container roles of loops whose container itself targets a remote worker or whose
    // actors all target remote workers are not local role consumers either: when such a
    // role is not used by any local actor, its workflow/preset/run/team bindings resolve
    // opaquely like remote actor roles. This mirrors the validator's container
    // classification (static step/container target or all actors remote).
    let mut remote_loop_container_roles: HashSet<String> = HashSet::new();
    let mut existing_role_keys: HashSet<String> =
        roles.iter().map(|r| normalize_role_key(&r.role)).collect();
    let synthesized_role_target = match &run_worker_override {
        WorkerOverride::ForceLocal => None,
        WorkerOverride::ForceNode(nid) => Some(nid.clone()),
        WorkerOverride::Inherit => clean_opt_str(session.worker_node_id.as_deref()),
    };
    let ensure_role =
        |roles: &mut Vec<TeamRoleConfig>,
         existing_role_keys: &mut HashSet<String>,
         role_key: &str| {
            if role_key.is_empty() || !existing_role_keys.insert(role_key.to_string()) {
                return;
            }
            let label = humanize_role_label(role_key);
            roles.push(TeamRoleConfig {
                role: role_key.to_string(),
                label: label.clone(),
                agent_connection_id: None,
                config_options: HashMap::new(),
                instructions: format!(
                    "Execute workflow steps assigned to the {} role accurately and report structured outputs.",
                    label
                ),
                enabled: true,
                target_node_id: synthesized_role_target.clone(),
            });
        };
    for stage in &def.stages {
        for step in &stage.steps {
            let mut actor_roles: Vec<(String, Option<&str>)> = Vec::new();
            let mut container_role: Option<String> = None;
            let mut loop_actor_remotes: Vec<bool> = Vec::new();
            match step.kind {
                WorkflowStepKind::Agent => {
                    actor_roles.push((resolve_step_role(step), None));
                }
                WorkflowStepKind::Loop => {
                    let assigned = clean_opt_str(step.role.as_deref())
                        .or_else(|| {
                            step.evaluator
                                .as_ref()
                                .and_then(|ev| clean_opt_str(ev.role.as_deref()))
                        })
                        .map(|r| normalize_role_key(&r))
                        .unwrap_or_else(|| DEFAULT_REVIEWER_ROLE.to_string());
                    container_role = Some(assigned);
                    if let Some(ev) = step.evaluator.as_ref() {
                        actor_roles.push((
                            resolve_loop_actor_role(ev, step, DEFAULT_REVIEWER_ROLE),
                            ev.target_node_id.as_deref(),
                        ));
                    }
                    if let Some(opt) = step.optimizer.as_ref() {
                        actor_roles.push((
                            resolve_loop_actor_role(opt, step, DEFAULT_IMPLEMENTER_ROLE),
                            opt.target_node_id.as_deref(),
                        ));
                    }
                }
                _ => {}
            }
            for (role_key, spec_target) in actor_roles {
                if role_key.is_empty() {
                    continue;
                }
                let existing_target = roles
                    .iter()
                    .find(|r| normalize_role_key(&r.role) == role_key)
                    .map(|r| r.target_node_id.clone());
                let role_target = match existing_target {
                    Some(target) => target,
                    None => synthesized_role_target.clone(),
                };
                let target_remote = actor_target_is_remote(
                    spec_target,
                    step.target_node_id.as_deref(),
                    role_target.as_deref(),
                    &run_worker_override,
                    session.worker_node_id.as_deref(),
                );
                if target_remote {
                    role_has_remote_actor.insert(role_key.clone());
                } else {
                    role_has_local_actor.insert(role_key.clone());
                }
                if step.kind == WorkflowStepKind::Loop {
                    loop_actor_remotes.push(target_remote);
                }
                actor_role_keys.insert(role_key.clone());
                ensure_role(&mut roles, &mut existing_role_keys, &role_key);
            }
            if let Some(container_key) = container_role {
                let container_role_target = roles
                    .iter()
                    .find(|r| normalize_role_key(&r.role) == container_key)
                    .map(|r| r.target_node_id.clone())
                    .unwrap_or_else(|| synthesized_role_target.clone());
                let container_target_remote = actor_target_is_remote(
                    None,
                    step.target_node_id.as_deref(),
                    container_role_target.as_deref(),
                    &run_worker_override,
                    session.worker_node_id.as_deref(),
                );
                let all_loop_actors_remote = !loop_actor_remotes.is_empty()
                    && loop_actor_remotes.iter().all(|remote| *remote);
                if container_target_remote || all_loop_actors_remote {
                    remote_loop_container_roles.insert(container_key.clone());
                }
                ensure_role(&mut roles, &mut existing_role_keys, &container_key);
            }
        }
    }

    // Resolve every role's effective agent + model + config options from the shared
    // precedence layers: workflow roles[role] > preset role > run launch defaults
    // > workflow team defaults > runtime/session/project defaults. Remote-targeted roles
    // (or roles used exclusively by remote actors) keep raw remote agent/model refs opaque.
    let mut caches = CompilationResolutionCaches::default();
    let mut role_keys: Vec<String> = Vec::with_capacity(roles.len());
    for role in &roles {
        role_keys.push(normalize_role_key(&role.role));
    }
    for (idx, role) in roles.iter_mut().enumerate() {
        let role_key = &role_keys[idx];
        let workflow_role = find_workflow_role_binding(&def.roles, role_key);
        let is_step_actor = actor_role_keys.contains(role_key);
        // Unused preset/default fallback entries are carried through untouched: only roles
        // referenced by workflow steps or declared in the workflow `roles` map are validated
        // and resolved against agent catalogs.
        if !is_step_actor && workflow_role.is_none() {
            continue;
        }
        let preset_role = find_preset_role(&preset_roles, role_key);
        let role_target_remote = target_ref_is_remote(role.target_node_id.as_deref());
        let has_remote_actor = is_step_actor && role_has_remote_actor.contains(role_key);
        let all_actors_remote = has_remote_actor && !role_has_local_actor.contains(role_key);
        let all_remote_loop_container = remote_loop_container_roles.contains(role_key)
            && !role_has_local_actor.contains(role_key);
        let remote_resolution = role_target_remote || all_actors_remote || all_remote_loop_container;
        let layers = build_binding_layers(&BindingLayerRequest {
            loop_spec: None,
            step: None,
            workflow_role,
            preset_role,
            run_agent_connection_id: is_step_actor
                .then_some(run_agent_override.as_deref())
                .flatten(),
            run_config_options: is_step_actor.then_some(&run_config_options),
            team_defaults: def.team.as_ref(),
            // Shared roles consumed by both local and remote actors must not bake the
            // local runtime/session/project default agent into `run_config.roles`: remote
            // dispatch falls back to the role agent before the remote mapping/node default,
            // while local tasks still resolve the runtime default at their own task layer.
            runtime_agent_connection_id: if remote_resolution || has_remote_actor {
                None
            } else {
                runtime_agent_connection_id.as_deref()
            },
            runtime_config_options: None,
            agent_default_config_options: None,
        });
        let context = format!("Workflow role '{}'", role.role);
        let resolved = resolve_compilation_binding(
            db,
            &layers,
            &mut caches,
            &context,
            remote_resolution,
        )
        .await?;
        role.agent_connection_id = resolved.agent_connection_id;
        role.config_options = resolved.config_options.into_iter().collect();
    }

    let max_parallel_workers = def
        .team
        .as_ref()
        .and_then(|t| t.max_parallel_workers)
        .or_else(|| preset.as_ref().map(|p| p.max_parallel_workers))
        .unwrap_or(3)
        .clamp(1, 8);
    let max_retries = normalize_max_retries(
        def.team
            .as_ref()
            .and_then(|t| t.max_retries)
            .or_else(|| preset.as_ref().map(|p| p.max_retries))
            .unwrap_or(10),
    );
    let auto_approve_workers = def
        .team
        .as_ref()
        .and_then(|t| t.auto_approve_workers)
        .or_else(|| preset.as_ref().map(|p| p.auto_approve_workers))
        .unwrap_or(true);
    let auto_merge_worktrees = def
        .team
        .as_ref()
        .and_then(|t| t.auto_merge_worktrees)
        .or_else(|| preset.as_ref().map(|p| p.auto_merge_worktrees))
        .unwrap_or(true);

    let run_config = TeamworkRunConfig {
        roles: roles.clone(),
        max_parallel_workers,
        max_retries,
        auto_run_plan: true,
        auto_approve_workers,
        auto_merge_worktrees,
        auto_roles: false,
        inherited_config_options: run_config_options
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    };

    let role_by_key: HashMap<String, &TeamRoleConfig> = roles
        .iter()
        .map(|r| (normalize_role_key(&r.role), r))
        .collect();

    // Ensure any step targeted by a check step's `onFail.routeTo` has enough `max_retries`
    // to honor the check step's configured `maxIterations` rework budget.
    let mut incoming_rework_iters: HashMap<String, i64> = HashMap::new();
    for stage in &def.stages {
        for step in &stage.steps {
            if let Some(ref on_fail) = step.on_fail {
                if let Some(target) = clean_opt_str(on_fail.route_to.as_deref()) {
                    let iters = on_fail.max_iterations.unwrap_or(1).max(1) as i64;
                    incoming_rework_iters
                        .entry(target)
                        .and_modify(|cur| *cur = (*cur).max(iters))
                        .or_insert(iters);
                }
            }
        }
    }

    let mut compiled_tasks = Vec::new();
    let mut prev_stage_step_ids: Vec<String> = Vec::new();
    let mut position: i64 = 0;

    for (stage_idx, stage) in def.stages.iter().enumerate() {
        let mut current_stage_step_ids = Vec::with_capacity(stage.steps.len());

        for step in &stage.steps {
            let task_key = step.id.trim().to_string();
            current_stage_step_ids.push(task_key.clone());

            // Stage-ordering + explicit dependsOn override/narrowing
            let depends_on: Vec<String> = if !step.depends_on.is_empty() {
                let mut seen = HashSet::new();
                step.depends_on
                    .iter()
                    .map(|d| d.trim().to_string())
                    .filter(|d| !d.is_empty() && seen.insert(d.clone()))
                    .collect()
            } else if stage_idx > 0 {
                prev_stage_step_ids.clone()
            } else {
                Vec::new()
            };
            let depends_on_json = serde_json::to_string(&depends_on)
                .map_err(|e| format!("Failed to serialize dependsOn for '{}': {}", task_key, e))?;

            let assigned_role = match step.kind {
                WorkflowStepKind::Agent => resolve_step_role(step),
                WorkflowStepKind::Check => clean_opt_str(step.role.as_deref())
                    .map(|r| normalize_role_key(&r))
                    .unwrap_or_else(|| "check".to_string()),
                WorkflowStepKind::HumanGate => clean_opt_str(step.role.as_deref())
                    .map(|r| normalize_role_key(&r))
                    .unwrap_or_else(|| "human_gate".to_string()),
                WorkflowStepKind::Loop => clean_opt_str(step.role.as_deref())
                    .or_else(|| {
                        step.evaluator
                            .as_ref()
                            .and_then(|ev| clean_opt_str(ev.role.as_deref()))
                    })
                    .map(|r| normalize_role_key(&r))
                    .unwrap_or_else(|| DEFAULT_REVIEWER_ROLE.to_string()),
            };

            let role_cfg = role_by_key.get(&assigned_role).copied();

            let (agent_connection_id, config_options_json, target_node_id) = match step.kind {
                WorkflowStepKind::HumanGate => (None, "{}".to_string(), None),
                WorkflowStepKind::Check => {
                    let target = resolve_step_target_node(
                        db,
                        step.target_node_id.as_deref(),
                        &run_worker_override,
                        None,
                        session.worker_node_id.as_deref(),
                    )
                    .await;
                    (None, "{}".to_string(), target)
                }
                WorkflowStepKind::Agent | WorkflowStepKind::Loop => {
                    let workflow_role = find_workflow_role_binding(&def.roles, &assigned_role);
                    let preset_role = find_preset_role(&preset_roles, &assigned_role);
                    let target = resolve_step_target_node(
                        db,
                        step.target_node_id.as_deref(),
                        &run_worker_override,
                        role_cfg.and_then(|rc| rc.target_node_id.as_deref()),
                        session.worker_node_id.as_deref(),
                    )
                    .await;
                    let mut all_loop_actors_remote = false;
                    if step.kind == WorkflowStepKind::Loop {
                        let mut actor_remotes = Vec::new();
                        for (spec, default_role) in [
                            (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE),
                            (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE),
                        ] {
                            let Some(spec) = spec else { continue };
                            let actor_role =
                                resolve_loop_actor_role(spec, step, default_role);
                            let actor_role_cfg =
                                role_by_key.get(&actor_role).copied();
                            actor_remotes.push(actor_target_is_remote(
                                spec.target_node_id.as_deref(),
                                step.target_node_id.as_deref(),
                                actor_role_cfg.and_then(|rc| rc.target_node_id.as_deref()),
                                &run_worker_override,
                                session.worker_node_id.as_deref(),
                            ));
                        }
                        all_loop_actors_remote =
                            !actor_remotes.is_empty() && actor_remotes.iter().all(|r| *r);
                    }
                    let role_is_remote_only =
                        role_has_remote_actor.contains(&assigned_role)
                            && !role_has_local_actor.contains(&assigned_role);
                    let target_remote = target_ref_is_remote(target.as_deref())
                        || (step.kind == WorkflowStepKind::Loop && all_loop_actors_remote);
                    // A mixed loop whose container role is consumed only by remote actors
                    // (for example the default container role inherits a remote-only
                    // evaluator role while the optimizer runs locally) must not resolve the
                    // remote role binding locally or copy its remote agent onto the local
                    // loop task row. Only the loop step's explicit parent layer is resolved.
                    let loop_container_step_only = step.kind == WorkflowStepKind::Loop
                        && !target_remote
                        && role_is_remote_only;
                    let (layers, resolve_remote) = if loop_container_step_only {
                        (
                            build_binding_layers(&BindingLayerRequest {
                                loop_spec: None,
                                step: Some(step),
                                workflow_role: None,
                                preset_role: None,
                                run_agent_connection_id: None,
                                run_config_options: None,
                                team_defaults: None,
                                runtime_agent_connection_id: None,
                                runtime_config_options: None,
                                agent_default_config_options: None,
                            }),
                            false,
                        )
                    } else {
                        (
                            build_binding_layers(&BindingLayerRequest {
                                loop_spec: None,
                                step: Some(step),
                                workflow_role,
                                preset_role,
                                run_agent_connection_id: run_agent_override.as_deref(),
                                run_config_options: Some(&run_config_options),
                                team_defaults: def.team.as_ref(),
                                runtime_agent_connection_id: if target_remote {
                                    None
                                } else {
                                    runtime_agent_connection_id.as_deref()
                                },
                                runtime_config_options: None,
                                agent_default_config_options: None,
                            }),
                            target_remote,
                        )
                    };
                    let context = format!("Workflow task '{}'", task_key);
                    let binding = resolve_compilation_binding(
                        db,
                        &layers,
                        &mut caches,
                        &context,
                        resolve_remote,
                    )
                    .await?;
                    let agent_id = binding.agent_connection_id;
                    let opts_json = if binding.config_options.is_empty() {
                        "{}".to_string()
                    } else {
                        serde_json::to_string(&binding.config_options).map_err(|e| {
                            format!(
                                "Failed to serialize config_options for '{}': {}",
                                task_key, e
                            )
                        })?
                    };

                    (agent_id, opts_json, target)
                }
            };

            let use_worktree = match step.kind {
                WorkflowStepKind::Agent => step.use_worktree.unwrap_or(false),
                WorkflowStepKind::Check
                | WorkflowStepKind::HumanGate
                | WorkflowStepKind::Loop => false,
            };

            let incoming_iters = incoming_rework_iters.get(&task_key).copied().unwrap_or(0);
            let (task_max_retries, loop_group_id, loop_max_iterations) = match step.kind {
                WorkflowStepKind::Agent => {
                    let retries = if run_config.max_retries < 0 {
                        run_config.max_retries
                    } else {
                        run_config.max_retries.max(incoming_iters)
                    };
                    (retries, None, None)
                }
                WorkflowStepKind::Check => {
                    let check_iters = step
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.max_iterations)
                        .map(|v| v as i64);
                    (check_iters.unwrap_or(0).max(incoming_iters), None, check_iters)
                }
                WorkflowStepKind::HumanGate => (0, None, None),
                WorkflowStepKind::Loop => {
                    let clamped_iters = clamp_loop_max_iterations(step.max_iterations);
                    let retries = if run_config.max_retries < 0 {
                        run_config.max_retries
                    } else {
                        run_config.max_retries.max(incoming_iters)
                    };
                    (retries, Some(task_key.clone()), Some(clamped_iters as i64))
                }
            };

            let (
                resolved_loop_max_iterations,
                resolved_loop_on_exhausted,
                resolved_loop_evaluator,
                resolved_loop_optimizer,
                resolved_post_fix_check,
            ) = if step.kind == WorkflowStepKind::Loop {
                let clamped = clamp_loop_max_iterations(step.max_iterations);
                let on_exhausted = step.on_exhausted.unwrap_or(LoopExhaustedPolicy::HumanGate);
                let resolved_ev = match step.evaluator.as_ref() {
                    Some(ev) => Some(
                        resolve_loop_agent_spec(
                            db,
                            ev,
                            step,
                            DEFAULT_REVIEWER_ROLE,
                            false,
                            &def.roles,
                            &preset_roles,
                            def.team.as_ref(),
                            run_agent_override.as_deref(),
                            &run_config_options,
                            runtime_agent_connection_id.as_deref(),
                            session.worker_node_id.as_deref(),
                            &role_by_key,
                            &run_worker_override,
                            &mut caches,
                            "evaluator",
                        )
                        .await?,
                    ),
                    None => None,
                };
                let resolved_opt = match step.optimizer.as_ref() {
                    Some(opt) => Some(
                        resolve_loop_agent_spec(
                            db,
                            opt,
                            step,
                            DEFAULT_IMPLEMENTER_ROLE,
                            true,
                            &def.roles,
                            &preset_roles,
                            def.team.as_ref(),
                            run_agent_override.as_deref(),
                            &run_config_options,
                            runtime_agent_connection_id.as_deref(),
                            session.worker_node_id.as_deref(),
                            &role_by_key,
                            &run_worker_override,
                            &mut caches,
                            "optimizer",
                        )
                        .await?,
                    ),
                    None => None,
                };
                let resolved_pfc = match step.post_fix_check.as_ref() {
                    Some(pfc) => {
                        let explicit_target = clean_opt_str(pfc.target_node_id.as_deref())
                            .or_else(|| clean_opt_str(step.target_node_id.as_deref()));
                        let resolved_target = resolve_step_target_node(
                            db,
                            explicit_target.as_deref(),
                            &run_worker_override,
                            None,
                            session.worker_node_id.as_deref(),
                        )
                        .await;
                        let mut pfc_clone = pfc.clone();
                        pfc_clone.target_node_id = resolved_target;
                        Some(pfc_clone)
                    }
                    None => None,
                };
                (
                    Some(clamped),
                    Some(on_exhausted),
                    resolved_ev,
                    resolved_opt,
                    resolved_pfc,
                )
            } else {
                (
                    step.max_iterations,
                    step.on_exhausted,
                    step.evaluator.clone(),
                    step.optimizer.clone(),
                    step.post_fix_check.clone(),
                )
            };

            let node_config = WorkflowNodeConfig {
                workflow_name: clean_opt_str(Some(def.name.as_str())),
                stage_id: stage.id.trim().to_string(),
                stage_name: stage.name.trim().to_string(),
                stage_index: stage_idx,
                when: clean_opt_str(step.when.as_deref()),
                skills: step.skills.clone(),
                command: step.command.clone(),
                expect: step.expect,
                pattern: step.pattern.clone(),
                timeout_seconds: step.timeout_seconds,
                on_fail: step.on_fail.clone(),
                preview_artifacts: step.preview_artifacts.clone(),
                actions: step.actions.clone(),
                timeout_hours: step.timeout_hours,
                loop_group_id: loop_group_id.clone(),
                max_iterations: resolved_loop_max_iterations,
                pass_when: clean_opt_str(step.pass_when.as_deref()),
                on_exhausted: resolved_loop_on_exhausted,
                evaluator: resolved_loop_evaluator,
                optimizer: resolved_loop_optimizer,
                post_fix_check: resolved_post_fix_check,
            };
            let node_config_json = serde_json::to_string(&node_config).map_err(|e| {
                format!("Failed to serialize node_config for '{}': {}", task_key, e)
            })?;

            let output_schema_json = if !step.outputs.is_empty() {
                Some(serde_json::to_string(&step.outputs).map_err(|e| {
                    format!(
                        "Failed to serialize output_schema for '{}': {}",
                        task_key, e
                    )
                })?)
            } else if step.kind == WorkflowStepKind::Loop {
                match step.evaluator.as_ref() {
                    Some(ev) if !ev.outputs.is_empty() => {
                        Some(serde_json::to_string(&ev.outputs).map_err(|e| {
                            format!(
                                "Failed to serialize evaluator output_schema for '{}': {}",
                                task_key, e
                            )
                        })?)
                    }
                    _ => None,
                }
            } else {
                None
            };

            let description = match step.prompt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(_) => step.prompt.clone().unwrap_or_default(),
                None => match step.kind {
                    WorkflowStepKind::Check => format!(
                        "Deterministic Shell Check: {}",
                        step.command.as_deref().unwrap_or("").trim()
                    ),
                    WorkflowStepKind::Loop => step
                        .evaluator
                        .as_ref()
                        .map(|ev| ev.prompt.clone())
                        .unwrap_or_default(),
                    WorkflowStepKind::Agent | WorkflowStepKind::HumanGate => String::new(),
                },
            };

            compiled_tasks.push(CompiledWorkflowTask {
                task_key,
                title: step.title.trim().to_string(),
                description,
                acceptance_criteria: step.acceptance_criteria.clone().unwrap_or_default(),
                assigned_role,
                agent_connection_id,
                config_options_json,
                depends_on,
                depends_on_json,
                use_worktree,
                max_retries: task_max_retries,
                position,
                target_node_id,
                node_kind: step.kind.as_str().to_string(),
                node_config,
                node_config_json,
                output_schema_json,
                loop_group_id,
                loop_max_iterations,
            });
            position += 1;
        }

        prev_stage_step_ids = current_stage_step_ids;
    }

    // Defensive DAG acyclicity & edge check on the compiled task list
    let dag_inputs: Vec<UpsertTeamworkTaskInput> = compiled_tasks
        .iter()
        .map(|t| UpsertTeamworkTaskInput {
            task_key: t.task_key.clone(),
            title: t.title.clone(),
            description: t.description.clone(),
            acceptance_criteria: t.acceptance_criteria.clone(),
            assigned_role: t.assigned_role.clone(),
            agent_connection_id: t.agent_connection_id.clone(),
            depends_on: t.depends_on.clone(),
            use_worktree: t.use_worktree,
        })
        .collect();
    validate_task_dag(&dag_inputs)?;

    let execution_mode = match def.mode {
        WorkflowMode::Strict => EXECUTION_MODE_STRICT_WORKFLOW.to_string(),
        WorkflowMode::Guided => EXECUTION_MODE_GUIDED_WORKFLOW.to_string(),
    };

    let goal_prompt = synthesize_goal_prompt(&def, resolved_inputs, input.goal_override.as_deref());
    let workflow_inputs_json = serde_json::to_string(resolved_inputs)
        .map_err(|e| format!("Failed to serialize workflow inputs: {}", e))?;
    let run_config_json = serde_json::to_string(&run_config)
        .map_err(|e| format!("Failed to serialize workflow run config: {}", e))?;

    let run_worker_node_id = match &run_worker_override {
        WorkerOverride::ForceLocal => None,
        WorkerOverride::ForceNode(nid) => Some(nid.clone()),
        WorkerOverride::Inherit => clean_opt_str(session.worker_node_id.as_deref()),
    };

    Ok(CompiledWorkflowPlan {
        workflow_id: record.summary.workflow_id.clone(),
        workflow_slug: def.id.trim().to_string(),
        workflow_name: def.name.trim().to_string(),
        workflow_version: def.version,
        execution_mode,
        goal_prompt,
        preset_id: preset.map(|p| p.id),
        worker_node_id: run_worker_node_id,
        resolved_inputs: resolved_inputs.clone(),
        workflow_inputs_json,
        run_config,
        run_config_json,
        tasks: compiled_tasks,
    })
}

async fn persist_workflow_launch_user_message(
    db: &Db,
    session_id: &str,
    content: &str,
    created_at: DateTime<Utc>,
) -> Result<(), String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let last_msg: Option<(String, String)> = sqlx::query_as(
        "SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;
    if let Some((role, existing)) = last_msg {
        if role == "user" && existing.trim() == trimmed {
            return Ok(());
        }
    }
    let msg_id = Uuid::new_v4().to_string();
    query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(&created_at)
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    query(
        "INSERT INTO messages (id, session_id, role, content, attachments, metadata_json, created_at) VALUES (?, ?, 'user', ?, '[]', ?, ?)",
    )
    .bind(&msg_id)
    .bind(session_id)
    .bind(trimmed)
    .bind(service::agent_prompt_metadata_json(false))
    .bind(&created_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Persists a `CompiledWorkflowPlan` atomically into `teamwork_runs` and `teamwork_tasks`,
/// emits run/task update events, and records an initial Orchestrator status note.
pub async fn persist_compiled_workflow_plan(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    session_id: &str,
    plan: &CompiledWorkflowPlan,
) -> Result<(TeamworkRun, Vec<TeamworkTask>), String> {
    let run_id = Uuid::new_v4().to_string();
    let now = Utc::now();

    let mut tx = db
        .begin()
        .await
        .map_err(|e| format!("Failed to start workflow persistence transaction: {}", e))?;

    query(
        "INSERT INTO teamwork_runs (
            id, session_id, preset_id, goal_prompt, status, config_json, worker_node_id,
            workflow_id, workflow_slug, workflow_version, workflow_inputs_json, execution_mode,
            started_at, completed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind(&plan.preset_id)
    .bind(&plan.goal_prompt)
    .bind(&plan.run_config_json)
    .bind(&plan.worker_node_id)
    .bind(&plan.workflow_id)
    .bind(&plan.workflow_slug)
    .bind(plan.workflow_version)
    .bind(&plan.workflow_inputs_json)
    .bind(&plan.execution_mode)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("Failed to insert workflow teamwork_run: {}", e))?;

    for task in &plan.tasks {
        let task_id = Uuid::new_v4().to_string();
        query(
            "INSERT INTO teamwork_tasks (
                id, run_id, task_key, title, description, acceptance_criteria,
                assigned_role, agent_connection_id, config_options_json,
                depends_on_json, status, use_worktree, max_retries, position,
                target_node_id, node_kind, node_config_json, outputs_json,
                output_schema_json, loop_group_id, loop_iteration,
                loop_max_iterations, gate_payload_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, NULL, ?, ?)",
        )
        .bind(&task_id)
        .bind(&run_id)
        .bind(&task.task_key)
        .bind(&task.title)
        .bind(&task.description)
        .bind(&task.acceptance_criteria)
        .bind(&task.assigned_role)
        .bind(&task.agent_connection_id)
        .bind(&task.config_options_json)
        .bind(&task.depends_on_json)
        .bind(task.use_worktree)
        .bind(task.max_retries)
        .bind(task.position)
        .bind(&task.target_node_id)
        .bind(&task.node_kind)
        .bind(&task.node_config_json)
        .bind(&task.output_schema_json)
        .bind(&task.loop_group_id)
        .bind(task.loop_max_iterations)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert workflow task '{}': {}", task.task_key, e))?;
    }

    tx.commit()
        .await
        .map_err(|e| format!("Failed to commit workflow run transaction: {}", e))?;

    persist_workflow_launch_user_message(db, session_id, &plan.goal_prompt, now).await?;

    let _ = add_teamwork_note(
        db,
        sink,
        run_id.clone(),
        None,
        "system".to_string(),
        "Orchestrator".to_string(),
        "status".to_string(),
        format!(
            "Compiled workflow '{}' ({} v{}, mode: {}) into {} step(s); executing stage DAG directly without a planner turn.",
            plan.workflow_name,
            plan.workflow_slug,
            plan.workflow_version,
            plan.execution_mode,
            plan.tasks.len()
        ),
    )
    .await;

    let run = get_teamwork_run(db, &run_id).await?;
    let tasks = list_teamwork_tasks(db, &run_id).await?;
    emit_run_updated(sink, &run);
    for task in &tasks {
        emit_task_updated(sink, task);
    }

    Ok((run, tasks))
}

/// Resolves the workflow, validates launch inputs, compiles the Stage-DAG, validates agent
/// compatibility (when agent/loop steps are present), and persists the `teamwork_runs` +
/// `teamwork_tasks` rows in `running` state without spawning the background execution loop.
pub async fn compile_and_persist_workflow_run(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    input: &StartWorkflowRunInput,
) -> Result<(TeamworkRun, Vec<TeamworkTask>), String> {
    let session = service::get_session(db, input.session_id.clone()).await?;
    let effective_project_id = clean_opt_str(input.project_id.as_deref())
        .or_else(|| clean_opt_str(session.project_id.as_deref()));

    let record = get_workflow(db, &input.workflow_id, effective_project_id.as_deref()).await?;
    let def = extract_validated_definition(&record)?;
    let resolved_inputs =
        validate_and_resolve_inputs(&def, &input.inputs, input.goal_override.as_deref())?;

    let plan = compile_workflow_plan(db, &record, input, &resolved_inputs).await?;

    let has_agent_steps = plan
        .tasks
        .iter()
        .any(|t| matches!(t.node_kind.as_str(), "agent" | "loop"));
    if has_agent_steps {
        validate_teamwork_agents(db, &input.session_id, &plan.run_config).await?;
    }

    persist_compiled_workflow_plan(sink, db, &input.session_id, &plan).await
}

/// Launches a declarative Helix Workflow directly on top of the Teamwork DAG runtime:
/// compiles & persists the Stage-DAG immediately (zero Planner LLM turns), ensures the
/// per-run integration worktree, and spawns `execute_teamwork_dag`.
pub async fn start_workflow_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    input: StartWorkflowRunInput,
) -> Result<TeamworkRun, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;

    let session = service::get_session(&db, input.session_id.clone()).await?;
    if session.workstream_dismissed_at.is_some() {
        let _ = crate::captain::clear_workstream_dismissed_if_needed(&db, &input.session_id).await;
    }

    let (mut run, _tasks) = compile_and_persist_workflow_run(sink.as_ref(), &db, &input).await?;

    match ensure_teamwork_run_integration_worktree(sink.as_ref(), &db, &acp_manager, &run.id).await
    {
        Ok(Some(_)) => {
            if let Ok(refreshed) = get_teamwork_run(&db, &run.id).await {
                run = refreshed;
            }
        }
        Ok(None) => {}
        Err(err) => {
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                None,
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Warning: failed to create per-run integration worktree (continuing in project workspace): {}",
                    err
                ),
            )
            .await;
        }
    }

    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(&db, &acp_manager, sink.as_ref(), pid).await;
    }

    super::webhooks::spawn_workflow_outbound_event(
        db.clone(),
        Arc::clone(&acp_manager.secret_store),
        super::webhooks::WORKFLOW_EVENT_RUN_STARTED,
        run.clone(),
        None,
        serde_json::json!({
            "status": run.status,
            "goalPrompt": run.goal_prompt,
            "executionMode": run.execution_mode,
        }),
    );

    let run_id_bg = run.id.clone();
    let sink_bg = sink.clone();
    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp_manager);
    tokio::spawn(async move {
        execute_teamwork_dag(sink_bg, db_bg, acp_bg, run_id_bg).await;
    });

    Ok(run)
}
