use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::query;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::service::{self, AcpSessionManager};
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

use super::binding_policy::{
    collect_portability_issues, ActorBindingInput, ActorBindingOutcome, ActorResolution,
    BindingFailure, BindingPolicyResolver, DeclaredAgentBinding, DeclaredBindingLayer,
    ResolutionMode, WorkflowBindingPreview, WorkflowLaunchError, WorkflowLaunchErrorDetail,
    CODE_BINDING_UNRESOLVED, CODE_TARGET_NODE_FALLBACK_LOCAL, CODE_TARGET_NODE_NOT_FOUND,
    CODE_UNRESOLVED_TEAM_PRESET,
};
use super::bindings::{
    find_preset_role, find_workflow_role_binding, normalize_role_key, resolve_agent_ref_fields,
    resolve_loop_actor_role, resolve_step_role, BindingReportEntry, BindingWarning,
    DEFAULT_IMPLEMENTER_ROLE, DEFAULT_REVIEWER_ROLE,
};
use super::schema::{
    CheckExpectation, CheckOnFail, HumanGateActions, LoopAgentSpec, LoopCheckSpec,
    LoopExhaustedPolicy, StartWorkflowRunInput, WorkflowBindingPolicy, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowMode, WorkflowRecord, WorkflowRoleBinding, WorkflowStep,
    WorkflowStepKind, WorkflowSourceKind, DEFAULT_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS,
    MIN_LOOP_ITERATIONS,
};
use super::store::{get_workflow, get_workflow_with_dirs, validate_workflow};
use super::template::validate_and_resolve_inputs;
use super::validator::validate_definition;

pub const EXECUTION_MODE_STRICT_WORKFLOW: &str = "strict_workflow";
pub const EXECUTION_MODE_GUIDED_WORKFLOW: &str = "guided_workflow";
pub const CODE_REPO_WORKFLOW_UNBOUND: &str = "REPO_WORKFLOW_UNBOUND";

fn session_worktree_dir(session: &crate::models::Session) -> Option<&str> {
    session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn resolve_launch_workflow_record(
    db: &Db,
    workflow_id: &str,
    effective_project_id: Option<&str>,
    session: &crate::models::Session,
) -> Result<WorkflowRecord, String> {
    let wt = session_worktree_dir(session);
    match effective_project_id {
        Some(pid) => match get_workflow(db, workflow_id, Some(pid)).await {
            Ok(record) => Ok(record),
            Err(project_err) => match wt {
                // Keep the project scope on the worktree fallback so a composite
                // repo:<other-project>:<slug> id is rejected instead of resolving
                // through the embedded project.
                Some(wt) => get_workflow_with_dirs(
                    db,
                    workflow_id,
                    Some(pid),
                    Some(std::path::Path::new(wt)),
                    None,
                )
                .await
                .map_err(|_| project_err),
                None => Err(project_err),
            },
        },
        None => match wt {
            Some(wt) => {
                get_workflow_with_dirs(db, workflow_id, None, Some(std::path::Path::new(wt)), None)
                    .await
            }
            None => get_workflow(db, workflow_id, None).await,
        },
    }
}

/// Refuses repo-scoped workflow launches that would fall back to the app process cwd or
/// to a non-git directory with no project binding. Workspace-scoped workflows are exempt.
async fn validate_repo_workflow_launch(
    db: &Db,
    session: &crate::models::Session,
    effective_project_id: Option<&str>,
    working_dir_hint: Option<&str>,
    workflow_label: &str,
) -> Result<(), String> {
    let project_dir = match effective_project_id {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .ok()
            .map(|p| p.working_dir.trim().to_string())
            .filter(|s| !s.is_empty()),
        None => None,
    };
    // The DB project working dir stays authoritative; the launch hint only fills the gap
    // when project lookup yields no directory (for example a standalone launch payload).
    let project_dir = project_dir.or_else(|| {
        working_dir_hint
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });
    let has_project_binding = project_dir.is_some();
    let resolved_dir = match (session_worktree_dir(session), project_dir) {
        (Some(wt), _) => wt.to_string(),
        (None, Some(dir)) => dir,
        (None, None) => {
            return Err(crate::teamwork::engine::repo_workflow_binding_error(
                workflow_label,
                &crate::teamwork::engine::current_dir_display(),
            ));
        }
    };
    if resolved_dir.trim() == "." {
        return Err(crate::teamwork::engine::repo_workflow_binding_error(
            workflow_label,
            &crate::teamwork::engine::current_dir_display(),
        ));
    }
    if !has_project_binding
        && !crate::teamwork::engine::path_is_inside_git_worktree(&resolved_dir).await
    {
        return Err(crate::teamwork::engine::repo_workflow_binding_error(
            workflow_label,
            &resolved_dir,
        ));
    }
    Ok(())
}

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
    /// Remote-target declared/pinned agent connection reference (raw; never coordinator-resolved).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    /// Remote-target logical agent kind (worker-side resolution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    /// Remote-target logical agent name (worker-side disambiguator).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    /// Remote-target logical model reference (raw; worker validates against its catalog).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Effective binding policy for remote worker-side resolution (`strict` | `fallback`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_policy: Option<String>,
    /// Worker-reported binding snapshot (`worker:binding_resolved`) recorded by the
    /// coordinator after dispatch; absent until the worker resolves the task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_binding: Option<serde_json::Value>,
    /// Full declared binding chain (high -> low) sent to the worker for layered
    /// strict/fallback resolution (step -> workflow role -> preset role -> run -> team).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_layers: Vec<DeclaredBindingLayer>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_report: Vec<BindingReportEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_warnings: Vec<BindingWarning>,
}

/// Result of a detailed workflow launch: the persisted run/tasks plus the binding
/// audit surface returned by `app_start_workflow` and emitted on `workflow.run.started`.
#[derive(Debug, Clone)]
pub struct StartedWorkflowRun {
    pub run: TeamworkRun,
    pub tasks: Vec<TeamworkTask>,
    pub binding_report: Vec<BindingReportEntry>,
    pub binding_warnings: Vec<BindingWarning>,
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

fn clean_opt_ref(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn clean_opt_str(opt: Option<&str>) -> Option<String> {
    opt.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

async fn available_worker_node_names(db: &Db) -> Vec<String> {
    crate::worker_nodes::list_worker_nodes(db)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|n| n.enabled)
        .map(|n| n.name)
        .collect()
}

async fn resolve_worker_override(
    db: &Db,
    raw_node: Option<&str>,
) -> Result<WorkerOverride, WorkflowLaunchError> {
    let Some(trimmed) = clean_opt_ref(raw_node) else {
        return Ok(WorkerOverride::Inherit);
    };
    if trimmed.eq_ignore_ascii_case("local") {
        return Ok(WorkerOverride::ForceLocal);
    }
    match resolve_worker_node_id_by_ref(db, trimmed).await {
        Some(id) => Ok(WorkerOverride::ForceNode(id)),
        None => {
            let available = available_worker_node_names(db).await;
            let available_label = if available.is_empty() {
                "<none>".to_string()
            } else {
                available.join(", ")
            };
            Err(WorkflowLaunchError::from_detail(
                WorkflowLaunchErrorDetail::new(
                    CODE_TARGET_NODE_NOT_FOUND,
                    format!(
                        "Worker node '{}' was not found (or is disabled); available worker nodes: {}",
                        trimmed, available_label
                    ),
                ),
            ))
        }
    }
}

fn step_target_ref(step: &WorkflowStep) -> Option<(&'static str, &str)> {
    if let Some(name) = clean_opt_ref(step.target_node_name.as_deref()) {
        Some(("targetNodeName", name))
    } else {
        clean_opt_ref(step.target_node_id.as_deref()).map(|id| ("targetNodeId", id))
    }
}

fn loop_spec_target_ref(spec: &LoopAgentSpec) -> Option<(&'static str, &str)> {
    if let Some(name) = clean_opt_ref(spec.target_node_name.as_deref()) {
        Some(("targetNodeName", name))
    } else {
        clean_opt_ref(spec.target_node_id.as_deref()).map(|id| ("targetNodeId", id))
    }
}

fn check_spec_target_ref(spec: &LoopCheckSpec) -> Option<(&'static str, &str)> {
    if let Some(name) = clean_opt_ref(spec.target_node_name.as_deref()) {
        Some(("targetNodeName", name))
    } else {
        clean_opt_ref(spec.target_node_id.as_deref()).map(|id| ("targetNodeId", id))
    }
}

#[derive(Default)]
struct CompileAudit {
    failures: Vec<BindingFailure>,
    report: Vec<BindingReportEntry>,
    top_level_warnings: Vec<BindingWarning>,
}

impl CompileAudit {
    fn push_target_failure(&mut self, path: String, raw: String, message: String) {
        self.failures.push(BindingFailure {
            code: CODE_TARGET_NODE_NOT_FOUND.to_string(),
            path,
            actor: String::new(),
            layer: "targetNode".to_string(),
            reference: raw,
            message,
        });
    }

    fn push_target_fallback(&mut self, path: String, raw: String, reason: String) {
        self.top_level_warnings.push(BindingWarning {
            code: CODE_TARGET_NODE_FALLBACK_LOCAL.to_string(),
            layer: path,
            reference: raw,
            reason,
        });
    }

    fn push_top_level_warning(&mut self, warning: BindingWarning) {
        self.top_level_warnings.push(warning);
    }

    fn binding_warnings(&self) -> Vec<BindingWarning> {
        let mut out = self.top_level_warnings.clone();
        for entry in &self.report {
            out.extend(entry.warnings.clone());
        }
        out
    }
}

/// Resolves an explicitly declared target node ref under the effective policy. Returns
/// `None` when no target ref is declared, `Some(None)` for explicit local / policy
/// fallback-to-local, `Some(Some(node_id))` for a resolved worker node.
async fn resolve_declared_target_ref(
    db: &Db,
    raw: Option<(&'static str, &str)>,
    path_base: &str,
    policy: WorkflowBindingPolicy,
    audit: &mut CompileAudit,
) -> Option<Option<String>> {
    let (field, value) = raw?;
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") {
        return Some(None);
    }
    match resolve_worker_node_id_by_ref(db, trimmed).await {
        Some(id) => Some(Some(id)),
        None => {
            let path = format!("{}.{}", path_base, field);
            let available = available_worker_node_names(db).await;
            let available_label = if available.is_empty() {
                "<none>".to_string()
            } else {
                available.join(", ")
            };
            let msg = format!(
                "Target node '{}' was not found (or is disabled); available worker nodes: {}",
                trimmed, available_label
            );
            match policy {
                WorkflowBindingPolicy::Fallback => audit.push_target_fallback(
                    path,
                    trimmed.to_string(),
                    format!(
                        "{}; under bindingPolicy: fallback this step runs locally",
                        msg
                    ),
                ),
                WorkflowBindingPolicy::Strict => {
                    audit.push_target_failure(path, trimmed.to_string(), msg)
                }
            }
            Some(None)
        }
    }
}

/// Returns `Some(true)` when the raw target reference names an enabled remote worker
/// node, `Some(false)` when it is empty/`local`/unresolved, and `None` when not provided.
async fn raw_target_remote_state(db: &Db, raw: Option<&str>) -> Option<bool> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    if trimmed.eq_ignore_ascii_case("local") {
        return Some(false);
    }
    Some(resolve_worker_node_id_by_ref(db, trimmed).await.is_some())
}

/// Classifies whether an actor resolves to a remote target, mirroring the loop/substep
/// target > parent step target > run override > role target > session target precedence
/// used by task compilation. Unresolved explicit targets fall back to local.
async fn actor_target_is_remote(
    db: &Db,
    spec_target: Option<&str>,
    step_target: Option<&str>,
    role_target: Option<&str>,
    run_override: &WorkerOverride,
    session_target: Option<&str>,
) -> bool {
    if let Some(is_remote) = raw_target_remote_state(db, spec_target).await {
        return is_remote;
    }
    if let Some(is_remote) = raw_target_remote_state(db, step_target).await {
        return is_remote;
    }
    match run_override {
        WorkerOverride::ForceLocal => false,
        WorkerOverride::ForceNode(_) => true,
        WorkerOverride::Inherit => {
            if role_target.map(str::trim).is_some_and(|s| !s.is_empty()) {
                return true;
            }
            session_target.map(str::trim).is_some_and(|s| !s.is_empty())
        }
    }
}

struct BindingRuntimeContext<'a> {
    policy: WorkflowBindingPolicy,
    def: &'a WorkflowDefinition,
    preset_roles: &'a [TeamRoleConfig],
    project_agent_connection_id: Option<&'a str>,
    project_config_options: &'a BTreeMap<String, String>,
    global_default_agent_connection_id: Option<&'a str>,
    session_agent_connection_id: Option<&'a str>,
    run_agent_connection_id: Option<&'a str>,
    run_config_options: &'a BTreeMap<String, String>,
}

struct CompileActorRequest<'a> {
    actor: String,
    actor_path: String,
    step_path: Option<String>,
    role: String,
    loop_spec: Option<&'a LoopAgentSpec>,
    step: Option<&'a WorkflowStep>,
    workflow_role: Option<(&'a str, &'a WorkflowRoleBinding)>,
    preset_role: Option<&'a TeamRoleConfig>,
    remote: bool,
    /// Resolve only the step's explicit parent layer (loop container inheriting a
    /// role consumed exclusively by remote actors).
    step_layer_only: bool,
    context: Option<String>,
}

async fn resolve_compile_actor(
    db: &Db,
    resolver: &mut BindingPolicyResolver,
    binding_ctx: &BindingRuntimeContext<'_>,
    audit: &mut CompileAudit,
    req: &CompileActorRequest<'_>,
    include_diagnostics: bool,
) -> ActorBindingOutcome {
    let step_layer_only = req.step_layer_only;
    let step_declares_agent = req.step.is_some_and(|step| {
        step.agent_connection_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
            || step
                .agent_kind
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
            || step
                .agent_name
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
    });
    let omit_runtime_defaults = step_layer_only;
    let input = ActorBindingInput {
        actor: req.actor.clone(),
        actor_path: req.actor_path.clone(),
        step_path: req.step_path.clone(),
        role: req.role.clone(),
        loop_spec: if step_layer_only { None } else { req.loop_spec },
        step: req.step,
        workflow_role: if step_layer_only { None } else { req.workflow_role },
        preset_role: if step_layer_only { None } else { req.preset_role },
        run_agent_connection_id: if step_layer_only {
            None
        } else {
            binding_ctx.run_agent_connection_id
        },
        run_config_options: if step_layer_only {
            None
        } else {
            Some(binding_ctx.run_config_options)
        },
        team_defaults: if step_layer_only {
            None
        } else {
            binding_ctx.def.team.as_ref()
        },
        session_agent_connection_id: if omit_runtime_defaults {
            None
        } else {
            binding_ctx.session_agent_connection_id
        },
        project_agent_connection_id: if omit_runtime_defaults {
            None
        } else {
            binding_ctx.project_agent_connection_id
        },
        project_config_options: if omit_runtime_defaults {
            None
        } else {
            Some(binding_ctx.project_config_options)
        },
        global_default_agent_connection_id: if omit_runtime_defaults {
            None
        } else {
            binding_ctx.global_default_agent_connection_id
        },
        policy: binding_ctx.policy,
        // A step-layer-only loop container with no declared agent must not require a
        // local agent: extract its declared step layer without resolution/failures.
        remote: req.remote || (step_layer_only && !step_declares_agent),
        mode: ResolutionMode::Compile,
        context: req.context.clone(),
    };
    let resolution = resolver.resolve_actor(db, &input).await;
    let ActorResolution {
        outcome,
        report,
        binding_warnings,
        issues: _,
        failures,
    } = resolution;
    if include_diagnostics {
        audit.report.push(report);
        audit.failures.extend(failures);
        // Skipped-layer warnings are carried on the report entry; nothing else to flatten.
        let _ = binding_warnings;
    }
    outcome
}

fn extract_validated_definition_detailed(
    record: &WorkflowRecord,
) -> Result<WorkflowDefinition, WorkflowLaunchError> {
    let def = if let Some(existing) = record.definition.clone() {
        existing
    } else {
        let validation = validate_workflow(&record.raw_content, Some(record.summary.format));
        if !validation.valid {
            let errors: Vec<&super::schema::WorkflowValidationDiagnostic> = validation
                .diagnostics
                .iter()
                .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
                .collect();
            let joined = errors
                .iter()
                .map(|d| format!("[{}] {}: {}", d.code, d.path, d.message))
                .collect::<Vec<_>>()
                .join("; ");
            let details = errors
                .iter()
                .map(|d| {
                    let mut detail =
                        WorkflowLaunchErrorDetail::new(d.code.clone(), d.message.clone());
                    if !d.path.is_empty() {
                        detail = detail.with_path(d.path.clone());
                    }
                    detail
                })
                .collect();
            return Err(WorkflowLaunchError {
                code: "WORKFLOW_VALIDATION_FAILED".to_string(),
                message: format!(
                    "Workflow '{}' failed validation: {}",
                    record.summary.slug, joined
                ),
                details,
            });
        }
        validation.definition.ok_or_else(|| {
            WorkflowLaunchError::new(
                "WORKFLOW_VALIDATION_FAILED",
                format!(
                    "Workflow '{}' could not be parsed into a valid definition",
                    record.summary.slug
                ),
            )
        })?
    };

    let diags = validate_definition(&def);
    let errors: Vec<&super::schema::WorkflowValidationDiagnostic> = diags
        .iter()
        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
        .collect();
    if !errors.is_empty() {
        let joined = errors
            .iter()
            .map(|d| format!("[{}] {}: {}", d.code, d.path, d.message))
            .collect::<Vec<_>>()
            .join("; ");
        let details = errors
            .iter()
            .map(|d| {
                let mut detail = WorkflowLaunchErrorDetail::new(d.code.clone(), d.message.clone());
                if !d.path.is_empty() {
                    detail = detail.with_path(d.path.clone());
                }
                detail
            })
            .collect();
        return Err(WorkflowLaunchError {
            code: "WORKFLOW_VALIDATION_FAILED".to_string(),
            message: format!(
                "Workflow '{}' failed validation: {}",
                record.summary.slug, joined
            ),
            details,
        });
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

fn serialize_config_options(
    opts: &BTreeMap<String, String>,
    task_key: &str,
) -> Result<String, WorkflowLaunchError> {
    if opts.is_empty() {
        Ok("{}".to_string())
    } else {
        serde_json::to_string(opts).map_err(|e| {
            WorkflowLaunchError::new(
                "SERIALIZE_FAILED",
                format!("Failed to serialize config_options for '{}': {}", task_key, e),
            )
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn resolve_loop_agent_spec(
    db: &Db,
    resolver: &mut BindingPolicyResolver,
    binding_ctx: &BindingRuntimeContext<'_>,
    audit: &mut CompileAudit,
    spec: &LoopAgentSpec,
    step: &WorkflowStep,
    default_role: &str,
    default_use_worktree: bool,
    task_key: &str,
    sub_name: &str,
    step_path: &str,
    parent_target: Option<&str>,
    step_declares_target: bool,
    run_worker_override: &WorkerOverride,
    session_target_node: Option<&str>,
    role_by_key: &HashMap<String, TeamRoleConfig>,
) -> Result<LoopAgentSpec, WorkflowLaunchError> {
    let resolved_role = resolve_loop_actor_role(spec, step, default_role);
    let actor_path = format!("{}.{}", step_path, sub_name);
    let role_cfg = role_by_key.get(&resolved_role);
    let target: Option<String> = if let Some(raw) = loop_spec_target_ref(spec) {
        resolve_declared_target_ref(db, Some(raw), &actor_path, binding_ctx.policy, audit)
            .await
            .flatten()
    } else if step_declares_target {
        parent_target.map(str::to_string)
    } else {
        match run_worker_override {
            WorkerOverride::ForceLocal => None,
            WorkerOverride::ForceNode(nid) => Some(nid.clone()),
            WorkerOverride::Inherit => role_cfg
                .and_then(|rc| rc.target_node_id.clone())
                .or_else(|| session_target_node.map(str::to_string)),
        }
    };
    let remote = target.is_some();
    let workflow_role = find_workflow_role_binding(&binding_ctx.def.roles, &resolved_role);
    let preset_role = find_preset_role(binding_ctx.preset_roles, &resolved_role);
    let req = CompileActorRequest {
        actor: format!("{} (role: {})", actor_path, resolved_role),
        actor_path: actor_path.clone(),
        step_path: Some(step_path.to_string()),
        role: resolved_role.clone(),
        loop_spec: Some(spec),
        step: Some(step),
        workflow_role,
        preset_role,
        remote,
        step_layer_only: false,
        context: Some(format!("Workflow task '{}' ({})", task_key, sub_name)),
    };
    let outcome = resolve_compile_actor(db, resolver, binding_ctx, audit, &req, true).await;

    let mut resolved = spec.clone();
    resolved.role = Some(resolved_role);
    resolved.use_worktree = Some(spec.use_worktree.unwrap_or(default_use_worktree));
    resolved.target_node_id = target;
    resolved.target_node_name = None;

    let mut merged_skills = Vec::new();
    let mut seen_skills = HashSet::new();
    for s in step.skills.iter().chain(spec.skills.iter()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() && seen_skills.insert(trimmed.to_string()) {
            merged_skills.push(trimmed.to_string());
        }
    }
    resolved.skills = merged_skills;

    match outcome {
        ActorBindingOutcome::Resolved(local) => {
            resolved.agent_connection_id = local.binding.agent_connection_id.clone();
            resolved.agent_kind = local
                .agent
                .agent_kind
                .as_deref()
                .map(|k| k.trim().to_ascii_lowercase())
                .filter(|k| !k.is_empty());
            resolved.agent_name = Some(local.agent.name.trim().to_string());
            resolved.model = local.binding.resolved_model().map(str::to_string);
            resolved.config_options = local.binding.config_options;
            resolved.binding_layers.clear();
        }
        ActorBindingOutcome::Remote(declared) => {
            resolved.agent_connection_id = declared.agent_connection_id;
            resolved.agent_kind = declared.agent_kind;
            resolved.agent_name = declared.agent_name;
            resolved.model = declared.model;
            resolved.config_options = declared.config_options;
            resolved.binding_layers = declared.remote_layers;
        }
        ActorBindingOutcome::Unresolved => {
            resolved.agent_connection_id = None;
            resolved.agent_kind = None;
            resolved.agent_name = None;
            resolved.model = None;
            resolved.config_options = BTreeMap::new();
            resolved.binding_layers.clear();
        }
    }
    Ok(resolved)
}

async fn compile_with_definition(
    db: &Db,
    record: &WorkflowRecord,
    def: &WorkflowDefinition,
    input: &StartWorkflowRunInput,
    resolved_inputs: &BTreeMap<String, Value>,
) -> Result<CompiledWorkflowPlan, WorkflowLaunchError> {
    let session = service::get_session(db, input.session_id.clone())
        .await
        .map_err(|e| WorkflowLaunchError::new("SESSION_NOT_FOUND", e))?;

    let effective_project_id = clean_opt_str(input.project_id.as_deref())
        .or_else(|| clean_opt_str(session.project_id.as_deref()));
    let policy = input.binding_policy_override.unwrap_or(def.binding_policy);

    let mut resolver = BindingPolicyResolver::load(db, effective_project_id.as_deref(), None)
        .await
        .map_err(|e| WorkflowLaunchError::new("BINDING_RESOLVER_UNAVAILABLE", e))?;
    let project_agent_connection_id = resolver.project_default_agent_connection_id.clone();
    let project_config_options = resolver.project_config_options.clone();
    let global_default_agent_connection_id = resolver.global_default_agent_id();

    let run_worker_override = resolve_worker_override(db, input.worker_node_id.as_deref()).await?;
    let run_agent_override = clean_opt_str(input.agent_connection_id.as_deref());
    // Launch-selected disambiguation: an explicit launch agent ref (id or normalized
    // unique name) resolves to its concrete id; otherwise the launching session's agent
    // is the launch-selected context per spec §3.3.2(2c)(3).
    let launch_selected_agent_id = run_agent_override
        .as_deref()
        .and_then(|raw| {
            resolve_agent_ref_fields(Some(raw), None, None, &resolver.agent_ctx)
                .ok()
                .flatten()
                .map(|resolved| resolved.agent.id)
        })
        .or_else(|| clean_opt_str(session.agent_connection_id.as_deref()));
    resolver.agent_ctx.launch_selected_agent_connection_id = launch_selected_agent_id;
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
    let session_agent_connection_id = clean_opt_str(session.agent_connection_id.as_deref());
    let session_target_node: Option<String> = match clean_opt_ref(session.worker_node_id.as_deref())
    {
        Some(raw) if !raw.eq_ignore_ascii_case("local") => {
            resolve_worker_node_id_by_ref(db, raw).await
        }
        _ => None,
    };

    let mut audit = CompileAudit::default();

    // Preset resolution precedence: explicit input.preset_id (hard error when missing)
    // > def.team.preset (soft warning + run note when unresolved, never a hard error).
    let preset = if let Some(explicit_pid) = clean_opt_str(input.preset_id.as_deref()) {
        match find_preset_by_ref(db, effective_project_id.as_deref(), &explicit_pid).await {
            Some(found) => Some(found),
            None => {
                return Err(WorkflowLaunchError::new(
                    "PRESET_NOT_FOUND",
                    format!("Team preset '{}' not found", explicit_pid),
                ));
            }
        }
    } else if let Some(default_preset_ref) = def
        .team
        .as_ref()
        .and_then(|t| clean_opt_ref(t.preset.as_deref()))
    {
        match find_preset_by_ref(db, effective_project_id.as_deref(), default_preset_ref).await {
            Some(found) => Some(found),
            None => {
                audit.push_top_level_warning(BindingWarning {
                    code: CODE_UNRESOLVED_TEAM_PRESET.to_string(),
                    layer: "team.preset".to_string(),
                    reference: default_preset_ref.to_string(),
                    reason: format!(
                        "Team preset '{}' could not be resolved on this machine; preset role bindings are ignored and lower layers/runtime defaults apply",
                        default_preset_ref
                    ),
                });
                None
            }
        }
    } else {
        None
    };

    let preset_roles: Vec<TeamRoleConfig> = match preset.as_ref() {
        Some(p) => serde_json::from_str(&p.roles_json).map_err(|e| {
            WorkflowLaunchError::new(
                "PRESET_ROLES_INVALID",
                format!(
                    "Team preset '{}' ({}) has invalid roles JSON: {}",
                    p.name, p.id, e
                ),
            )
        })?,
        None => Vec::new(),
    };
    let mut roles: Vec<TeamRoleConfig> = if preset_roles.is_empty() {
        default_team_roles(None)
    } else {
        preset_roles.clone()
    };
    for role in &mut roles {
        role.role = normalize_role_key(&role.role);
    }

    // Acting role keys (agent steps and loop evaluator/optimizer substeps) and loop
    // container role keys in deterministic encounter order. Loop containers do not
    // execute: a container whose role is consumed only by remote actors must not force
    // local resolution of that role, but the role still exists in `roles`.
    let mut actor_role_keys: HashSet<String> = HashSet::new();
    let mut container_role_keys: HashSet<String> = HashSet::new();
    let mut all_role_order: Vec<String> = Vec::new();
    let mut seen_role_order: HashSet<String> = HashSet::new();
    {
        let push_role = |key: String, seen: &mut HashSet<String>, order: &mut Vec<String>| {
            if !key.is_empty() && seen.insert(key.clone()) {
                order.push(key);
            }
        };
        for stage in &def.stages {
            for step in &stage.steps {
                match step.kind {
                    WorkflowStepKind::Agent => {
                        let key = resolve_step_role(step);
                        actor_role_keys.insert(key.clone());
                        push_role(key, &mut seen_role_order, &mut all_role_order);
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
                        container_role_keys.insert(assigned.clone());
                        push_role(assigned, &mut seen_role_order, &mut all_role_order);
                        if let Some(ev) = step.evaluator.as_ref() {
                            let key = resolve_loop_actor_role(ev, step, DEFAULT_REVIEWER_ROLE);
                            actor_role_keys.insert(key.clone());
                            push_role(key, &mut seen_role_order, &mut all_role_order);
                        }
                        if let Some(opt) = step.optimizer.as_ref() {
                            let key = resolve_loop_actor_role(opt, step, DEFAULT_IMPLEMENTER_ROLE);
                            actor_role_keys.insert(key.clone());
                            push_role(key, &mut seen_role_order, &mut all_role_order);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    // Ensure every acting/container role exists in `roles`.
    let mut existing_role_keys: HashSet<String> = roles
        .iter()
        .map(|r| normalize_role_key(&r.role))
        .collect();
    for role_key in &all_role_order {
        if !existing_role_keys.insert(role_key.clone()) {
            continue;
        }
        let role_target = match &run_worker_override {
            WorkerOverride::ForceLocal => None,
            WorkerOverride::ForceNode(nid) => Some(nid.clone()),
            WorkerOverride::Inherit => session_target_node.clone(),
        };
        let label = humanize_role_label(role_key);
        roles.push(TeamRoleConfig {
            role: role_key.clone(),
            label: label.clone(),
            agent_connection_id: None,
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: format!(
                "Execute workflow steps assigned to the {} role accurately and report structured outputs.",
                label
            ),
            enabled: true,
            target_node_id: role_target,
        });
    }

    // Resolve role worker-node targets under run-level worker overrides and policy.
    for role in &mut roles {
        let role_key = normalize_role_key(&role.role);
        role.role = role_key.clone();
        let relevant = actor_role_keys.contains(&role_key)
            || container_role_keys.contains(&role_key)
            || find_workflow_role_binding(&def.roles, &role_key).is_some();
        let raw_target = clean_opt_str(role.target_node_id.as_deref());
        let resolved = match &run_worker_override {
            WorkerOverride::ForceLocal => None,
            WorkerOverride::ForceNode(nid) => Some(nid.clone()),
            WorkerOverride::Inherit => match raw_target.as_deref() {
                Some(raw) if !raw.eq_ignore_ascii_case("local") => {
                    match resolve_worker_node_id_by_ref(db, raw).await {
                        Some(id) => Some(id),
                        None => {
                            if relevant {
                                let path = format!("roles.{}.targetNodeId", role_key);
                                let msg = format!(
                                    "Target node '{}' for role '{}' was not found (or is disabled)",
                                    raw, role_key
                                );
                                match policy {
                                    WorkflowBindingPolicy::Fallback => audit.push_target_fallback(
                                        path,
                                        raw.to_string(),
                                        format!(
                                            "{}; under bindingPolicy: fallback the role runs locally",
                                            msg
                                        ),
                                    ),
                                    WorkflowBindingPolicy::Strict => {
                                        audit.push_target_failure(path, raw.to_string(), msg)
                                    }
                                }
                            }
                            None
                        }
                    }
                }
                _ => None,
            },
        };
        role.target_node_id = resolved;
    }

    // Classify role consumers as local vs remote actors. Loop containers do not execute:
    // a container whose role is consumed only by remote actors, or whose container step /
    // all loop actors target a remote worker, resolves opaquely like remote actor roles.
    let mut role_has_local_actor: HashSet<String> = HashSet::new();
    let mut role_has_remote_actor: HashSet<String> = HashSet::new();
    let mut remote_loop_container_roles: HashSet<String> = HashSet::new();
    for stage in &def.stages {
        for step in &stage.steps {
            let step_target_raw = step_target_ref(step).map(|(_, value)| value);
            match step.kind {
                WorkflowStepKind::Agent => {
                    let role_key = resolve_step_role(step);
                    let role_target = roles
                        .iter()
                        .find(|r| normalize_role_key(&r.role) == role_key)
                        .and_then(|r| r.target_node_id.clone());
                    let target_remote = actor_target_is_remote(
                        db,
                        None,
                        step_target_raw,
                        role_target.as_deref(),
                        &run_worker_override,
                        session_target_node.as_deref(),
                    )
                    .await;
                    if target_remote {
                        role_has_remote_actor.insert(role_key);
                    } else {
                        role_has_local_actor.insert(role_key);
                    }
                }
                WorkflowStepKind::Loop => {
                    let mut actor_remotes = Vec::new();
                    for (spec, default_role) in [
                        (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE),
                        (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE),
                    ] {
                        let Some(spec) = spec else { continue };
                        let role_key = resolve_loop_actor_role(spec, step, default_role);
                        let spec_target_raw = loop_spec_target_ref(spec).map(|(_, value)| value);
                        let role_target = roles
                            .iter()
                            .find(|r| normalize_role_key(&r.role) == role_key)
                            .and_then(|r| r.target_node_id.clone());
                        let target_remote = actor_target_is_remote(
                            db,
                            spec_target_raw,
                            step_target_raw,
                            role_target.as_deref(),
                            &run_worker_override,
                            session_target_node.as_deref(),
                        )
                        .await;
                        if target_remote {
                            role_has_remote_actor.insert(role_key.clone());
                        } else {
                            role_has_local_actor.insert(role_key.clone());
                        }
                        actor_remotes.push(target_remote);
                    }
                    let container_key = clean_opt_str(step.role.as_deref())
                        .or_else(|| {
                            step.evaluator
                                .as_ref()
                                .and_then(|ev| clean_opt_str(ev.role.as_deref()))
                        })
                        .map(|r| normalize_role_key(&r))
                        .unwrap_or_else(|| DEFAULT_REVIEWER_ROLE.to_string());
                    let container_role_target = roles
                        .iter()
                        .find(|r| normalize_role_key(&r.role) == container_key)
                        .and_then(|r| r.target_node_id.clone());
                    let container_static_remote = actor_target_is_remote(
                        db,
                        None,
                        step_target_raw,
                        container_role_target.as_deref(),
                        &run_worker_override,
                        session_target_node.as_deref(),
                    )
                    .await;
                    let all_loop_actors_remote =
                        !actor_remotes.is_empty() && actor_remotes.iter().all(|r| *r);
                    if container_static_remote || all_loop_actors_remote {
                        remote_loop_container_roles.insert(container_key);
                    }
                }
                _ => {}
            }
        }
    }

    let binding_ctx = BindingRuntimeContext {
        policy,
        def,
        preset_roles: &preset_roles,
        project_agent_connection_id: project_agent_connection_id.as_deref(),
        project_config_options: &project_config_options,
        global_default_agent_connection_id: global_default_agent_connection_id.as_deref(),
        session_agent_connection_id: session_agent_connection_id.as_deref(),
        run_agent_connection_id: run_agent_override.as_deref(),
        run_config_options: &run_config_options,
    };

    // Resolve role-level bindings (workflow role > preset role > run defaults
    // > team defaults > runtime/project/agent/global defaults). Remote-target roles
    // stay opaque (logical refs preserved for worker-side resolution).
    let role_keys: Vec<String> = roles.iter().map(|r| normalize_role_key(&r.role)).collect();
    for idx in 0..roles.len() {
        let role_key = role_keys[idx].clone();
        let workflow_role = find_workflow_role_binding(&def.roles, &role_key);
        let is_step_actor = actor_role_keys.contains(&role_key);
        let is_container = container_role_keys.contains(&role_key);
        if !is_step_actor && !is_container && workflow_role.is_none() {
            continue;
        }
        let preset_role = find_preset_role(&preset_roles, &role_key);
        let role_target_remote = roles[idx].target_node_id.is_some();
        let has_remote_actor = role_has_remote_actor.contains(&role_key);
        let has_local_actor = role_has_local_actor.contains(&role_key);
        let all_remote_loop_container =
            remote_loop_container_roles.contains(&role_key) && !has_local_actor;
        // Shared roles consumed by both local and remote actors also resolve declared
        // refs opaquely: never bake the local runtime/session/project default agent into
        // `run_config.roles`; local tasks resolve their runtime default at their own
        // task layer and remote tasks receive the declared logical refs.
        let remote_resolution =
            role_target_remote || has_remote_actor || all_remote_loop_container;
        let include_diagnostics = workflow_role.is_some() && !is_step_actor;
        let req = CompileActorRequest {
            actor: format!("roles.{} (role: {})", role_key, role_key),
            actor_path: format!("roles.{}", role_key),
            step_path: None,
            role: role_key.clone(),
            loop_spec: None,
            step: None,
            workflow_role,
            preset_role,
            remote: remote_resolution,
            step_layer_only: false,
            context: Some(format!("Workflow role '{}'", role_key)),
        };
        let outcome = resolve_compile_actor(
            db,
            &mut resolver,
            &binding_ctx,
            &mut audit,
            &req,
            include_diagnostics,
        )
        .await;
        match outcome {
            ActorBindingOutcome::Resolved(local) => {
                roles[idx].agent_connection_id = local.binding.agent_connection_id.clone();
                roles[idx].agent_kind = local.declared.agent_kind.clone();
                roles[idx].agent_name = local.declared.agent_name.clone();
                roles[idx].config_options = local.binding.config_options.into_iter().collect();
            }
            ActorBindingOutcome::Remote(declared) => {
                roles[idx].agent_connection_id = declared.agent_connection_id.clone();
                roles[idx].agent_kind = declared.agent_kind.clone();
                roles[idx].agent_name = declared.agent_name.clone();
                roles[idx].config_options = declared.config_options.into_iter().collect();
            }
            ActorBindingOutcome::Unresolved => {
                roles[idx].agent_connection_id = None;
                roles[idx].config_options = HashMap::new();
            }
        }
    }

    let role_by_key: HashMap<String, TeamRoleConfig> = roles
        .iter()
        .cloned()
        .map(|r| (normalize_role_key(&r.role), r))
        .collect();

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

    // Ensure any step targeted by a check step's `onFail.routeTo` has enough `max_retries`
    // to honor the check step's configured `maxIterations` rework budget.
    let mut incoming_rework_iters: HashMap<String, i64> = HashMap::new();
    for stage in &def.stages {
        for step in &stage.steps {
            if let Some(on_fail) = &step.on_fail {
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

        for (step_idx, step) in stage.steps.iter().enumerate() {
            let task_key = step.id.trim().to_string();
            let step_path = format!("stages[{}].steps[{}]", stage_idx, step_idx);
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
            let depends_on_json = serde_json::to_string(&depends_on).map_err(|e| {
                WorkflowLaunchError::new(
                    "SERIALIZE_FAILED",
                    format!("Failed to serialize dependsOn for '{}': {}", task_key, e),
                )
            })?;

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
            let role_cfg = role_by_key.get(&assigned_role);

            // Step-level target resolution under the effective binding policy. An explicit
            // step target (targetNodeName / targetNodeId) ignores the run/role/session
            // override; otherwise the run override, role target, then session worker apply.
            let step_raw_target = step_target_ref(step);
            let step_declares_target = step_raw_target.is_some();
            let step_explicit_resolved: Option<Option<String>> = match step_raw_target {
                Some(raw) => {
                    resolve_declared_target_ref(db, Some(raw), &step_path, policy, &mut audit).await
                }
                None => None,
            };
            let parent_target: Option<String> = match &step_explicit_resolved {
                Some(inner) => inner.clone(),
                None => match &run_worker_override {
                    WorkerOverride::ForceLocal => None,
                    WorkerOverride::ForceNode(nid) => Some(nid.clone()),
                    WorkerOverride::Inherit => role_cfg
                        .and_then(|rc| rc.target_node_id.clone())
                        .or_else(|| session_target_node.clone()),
                },
            };

            let mut remote_declared: Option<DeclaredAgentBinding> = None;
            let (
                agent_connection_id,
                config_options_json,
                target_node_id,
                resolved_loop_evaluator,
                resolved_loop_optimizer,
                resolved_post_fix_check,
            ) = match step.kind {
                WorkflowStepKind::HumanGate => (
                    None,
                    "{}".to_string(),
                    None,
                    step.evaluator.clone(),
                    step.optimizer.clone(),
                    step.post_fix_check.clone(),
                ),
                WorkflowStepKind::Check => (
                    None,
                    "{}".to_string(),
                    parent_target.clone(),
                    step.evaluator.clone(),
                    step.optimizer.clone(),
                    step.post_fix_check.clone(),
                ),
                WorkflowStepKind::Agent => {
                    let workflow_role = find_workflow_role_binding(&def.roles, &assigned_role);
                    let preset_role = find_preset_role(&preset_roles, &assigned_role);
                    let req = CompileActorRequest {
                        actor: format!("{} (role: {})", step_path, assigned_role),
                        actor_path: step_path.clone(),
                        step_path: Some(step_path.clone()),
                        role: assigned_role.clone(),
                        loop_spec: None,
                        step: Some(step),
                        workflow_role,
                        preset_role,
                        remote: parent_target.is_some(),
                        step_layer_only: false,
                        context: Some(format!("Workflow task '{}'", task_key)),
                    };
                    let outcome = resolve_compile_actor(
                        db,
                        &mut resolver,
                        &binding_ctx,
                        &mut audit,
                        &req,
                        true,
                    )
                    .await;
                    let (agent_id, opts_json) = match outcome {
                        ActorBindingOutcome::Resolved(local) => {
                            let opts = serialize_config_options(
                                &local.binding.config_options,
                                &task_key,
                            )?;
                            (local.binding.agent_connection_id, opts)
                        }
                        ActorBindingOutcome::Remote(declared) => {
                            let opts =
                                serialize_config_options(&declared.config_options, &task_key)?;
                            let pin = declared.agent_connection_id.clone();
                            remote_declared = Some(declared);
                            (pin, opts)
                        }
                        ActorBindingOutcome::Unresolved => (None, "{}".to_string()),
                    };
                    (
                        agent_id,
                        opts_json,
                        parent_target.clone(),
                        step.evaluator.clone(),
                        step.optimizer.clone(),
                        step.post_fix_check.clone(),
                    )
                }
                WorkflowStepKind::Loop => {
                    let workflow_role = find_workflow_role_binding(&def.roles, &assigned_role);
                    let preset_role = find_preset_role(&preset_roles, &assigned_role);
                    let step_target_raw = step_target_ref(step).map(|(_, value)| value);
                    let mut actor_remotes = Vec::new();
                    for (spec, default_role) in [
                        (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE),
                        (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE),
                    ] {
                        let Some(spec) = spec else { continue };
                        let actor_role = resolve_loop_actor_role(spec, step, default_role);
                        let role_target = role_by_key
                            .get(&actor_role)
                            .and_then(|rc| rc.target_node_id.clone());
                        actor_remotes.push(
                            actor_target_is_remote(
                                db,
                                loop_spec_target_ref(spec).map(|(_, value)| value),
                                step_target_raw,
                                role_target.as_deref(),
                                &run_worker_override,
                                session_target_node.as_deref(),
                            )
                            .await,
                        );
                    }
                    let all_loop_actors_remote =
                        !actor_remotes.is_empty() && actor_remotes.iter().all(|r| *r);
                    let role_is_remote_only = role_has_remote_actor.contains(&assigned_role)
                        && !role_has_local_actor.contains(&assigned_role);
                    let loop_target_remote = parent_target.is_some() || all_loop_actors_remote;
                    // A mixed loop whose container role is consumed only by remote actors
                    // must not resolve the remote role binding locally or copy its remote
                    // agent onto the local loop task row; only the loop step's explicit
                    // parent layer is resolved.
                    let loop_container_step_only = !loop_target_remote && role_is_remote_only;
                    let req = CompileActorRequest {
                        actor: format!("{} (role: {})", step_path, assigned_role),
                        actor_path: step_path.clone(),
                        step_path: Some(step_path.clone()),
                        role: assigned_role.clone(),
                        loop_spec: None,
                        step: Some(step),
                        workflow_role,
                        preset_role,
                        remote: loop_target_remote && !loop_container_step_only,
                        step_layer_only: loop_container_step_only,
                        context: Some(format!("Workflow task '{}'", task_key)),
                    };
                    let outcome = resolve_compile_actor(
                        db,
                        &mut resolver,
                        &binding_ctx,
                        &mut audit,
                        &req,
                        true,
                    )
                    .await;
                    let (agent_id, opts_json) = match outcome {
                        ActorBindingOutcome::Resolved(local) => {
                            let opts = serialize_config_options(
                                &local.binding.config_options,
                                &task_key,
                            )?;
                            (local.binding.agent_connection_id, opts)
                        }
                        ActorBindingOutcome::Remote(declared) => {
                            let opts =
                                serialize_config_options(&declared.config_options, &task_key)?;
                            if loop_container_step_only {
                                // Local non-executing container: keep any declared step
                                // options but never mark the container task remote.
                                (None, opts)
                            } else {
                                let pin = declared.agent_connection_id.clone();
                                remote_declared = Some(declared);
                                (pin, opts)
                            }
                        }
                        ActorBindingOutcome::Unresolved => (None, "{}".to_string()),
                    };

                    let resolved_ev = match step.evaluator.as_ref() {
                        Some(ev) => Some(
                            resolve_loop_agent_spec(
                                db,
                                &mut resolver,
                                &binding_ctx,
                                &mut audit,
                                ev,
                                step,
                                DEFAULT_REVIEWER_ROLE,
                                false,
                                &task_key,
                                "evaluator",
                                &step_path,
                                parent_target.as_deref(),
                                step_declares_target,
                                &run_worker_override,
                                session_target_node.as_deref(),
                                &role_by_key,
                            )
                            .await?,
                        ),
                        None => None,
                    };
                    let resolved_opt = match step.optimizer.as_ref() {
                        Some(opt) => Some(
                            resolve_loop_agent_spec(
                                db,
                                &mut resolver,
                                &binding_ctx,
                                &mut audit,
                                opt,
                                step,
                                DEFAULT_IMPLEMENTER_ROLE,
                                true,
                                &task_key,
                                "optimizer",
                                &step_path,
                                parent_target.as_deref(),
                                step_declares_target,
                                &run_worker_override,
                                session_target_node.as_deref(),
                                &role_by_key,
                            )
                            .await?,
                        ),
                        None => None,
                    };
                    let resolved_pfc = match step.post_fix_check.as_ref() {
                        Some(pfc) => {
                            let pfc_target = if let Some(raw) = check_spec_target_ref(pfc) {
                                resolve_declared_target_ref(
                                    db,
                                    Some(raw),
                                    &format!("{}.postFixCheck", step_path),
                                    policy,
                                    &mut audit,
                                )
                                .await
                                .flatten()
                            } else {
                                parent_target.clone()
                            };
                            let mut pfc_clone = pfc.clone();
                            pfc_clone.target_node_id = pfc_target;
                            pfc_clone.target_node_name = None;
                            Some(pfc_clone)
                        }
                        None => None,
                    };
                    (
                        agent_id,
                        opts_json,
                        parent_target.clone(),
                        resolved_ev,
                        resolved_opt,
                        resolved_pfc,
                    )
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
                    let retries = if max_retries < 0 {
                        max_retries
                    } else {
                        max_retries.max(incoming_iters)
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
                    let retries = if max_retries < 0 {
                        max_retries
                    } else {
                        max_retries.max(incoming_iters)
                    };
                    (retries, Some(task_key.clone()), Some(clamped_iters as i64))
                }
            };

            let resolved_loop_max_iterations = if step.kind == WorkflowStepKind::Loop {
                Some(clamp_loop_max_iterations(step.max_iterations))
            } else {
                step.max_iterations
            };
            let resolved_loop_on_exhausted = if step.kind == WorkflowStepKind::Loop {
                Some(step.on_exhausted.unwrap_or(LoopExhaustedPolicy::HumanGate))
            } else {
                step.on_exhausted
            };

            let node_remote = remote_declared.as_ref();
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
                agent_connection_id: node_remote.and_then(|d| d.agent_connection_id.clone()),
                agent_kind: node_remote.and_then(|d| d.agent_kind.clone()),
                agent_name: node_remote.and_then(|d| d.agent_name.clone()),
                model: node_remote.and_then(|d| d.model.clone()),
                binding_policy: node_remote.map(|_| policy.as_str().to_string()),
                resolved_binding: None,
                binding_layers: node_remote
                    .map(|d| d.remote_layers.clone())
                    .unwrap_or_default(),
            };
            let node_config_json = serde_json::to_string(&node_config).map_err(|e| {
                WorkflowLaunchError::new(
                    "SERIALIZE_FAILED",
                    format!("Failed to serialize node_config for '{}': {}", task_key, e),
                )
            })?;

            let output_schema_json = if !step.outputs.is_empty() {
                Some(serde_json::to_string(&step.outputs).map_err(|e| {
                    WorkflowLaunchError::new(
                        "SERIALIZE_FAILED",
                        format!(
                            "Failed to serialize output_schema for '{}': {}",
                            task_key, e
                        ),
                    )
                })?)
            } else if step.kind == WorkflowStepKind::Loop {
                match step.evaluator.as_ref() {
                    Some(ev) if !ev.outputs.is_empty() => {
                        Some(serde_json::to_string(&ev.outputs).map_err(|e| {
                            WorkflowLaunchError::new(
                                "SERIALIZE_FAILED",
                                format!(
                                    "Failed to serialize evaluator output_schema for '{}': {}",
                                    task_key, e
                                ),
                            )
                        })?)
                    }
                    _ => None,
                }
            } else {
                None
            };

            let description = match step
                .prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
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

    // Repo-scoped workflows surface portability warnings in the binding audit as well.
    if record.summary.source_kind == super::schema::WorkflowSourceKind::Repo {
        for issue in collect_portability_issues(def) {
            audit.push_top_level_warning(BindingWarning {
                code: issue.code,
                layer: issue.path,
                reference: issue.reference,
                reason: issue.message,
            });
        }
    }

    if !audit.failures.is_empty() {
        let details: Vec<WorkflowLaunchErrorDetail> = audit
            .failures
            .iter()
            .map(BindingFailure::to_detail)
            .collect();
        let has_binding_failure = audit
            .failures
            .iter()
            .any(|f| f.code != CODE_TARGET_NODE_NOT_FOUND);
        let code = if has_binding_failure {
            CODE_BINDING_UNRESOLVED
        } else {
            CODE_TARGET_NODE_NOT_FOUND
        };
        return Err(WorkflowLaunchError {
            code: code.to_string(),
            message: details
                .iter()
                .map(|d| d.message.as_str())
                .collect::<Vec<_>>()
                .join("; "),
            details,
        });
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
    validate_task_dag(&dag_inputs)
        .map_err(|e| WorkflowLaunchError::new("TASK_DAG_INVALID", e))?;

    let execution_mode = match def.mode {
        WorkflowMode::Strict => EXECUTION_MODE_STRICT_WORKFLOW.to_string(),
        WorkflowMode::Guided => EXECUTION_MODE_GUIDED_WORKFLOW.to_string(),
    };

    let goal_prompt = synthesize_goal_prompt(def, resolved_inputs, input.goal_override.as_deref());
    let workflow_inputs_json = serde_json::to_string(resolved_inputs).map_err(|e| {
        WorkflowLaunchError::new(
            "SERIALIZE_FAILED",
            format!("Failed to serialize workflow inputs: {}", e),
        )
    })?;

    let binding_warnings = audit.binding_warnings();
    let binding_report = audit.report.clone();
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
        binding_policy: Some(policy.as_str().to_string()),
        binding_report: binding_report.clone(),
        binding_warnings: binding_warnings.clone(),
        project_id: effective_project_id.clone(),
        working_dir: clean_opt_str(input.working_dir.as_deref()),
    };
    let run_config_json = serde_json::to_string(&run_config).map_err(|e| {
        WorkflowLaunchError::new(
            "SERIALIZE_FAILED",
            format!("Failed to serialize workflow run config: {}", e),
        )
    })?;

    let run_worker_node_id = match &run_worker_override {
        WorkerOverride::ForceLocal => None,
        WorkerOverride::ForceNode(nid) => Some(nid.clone()),
        WorkerOverride::Inherit => session_target_node,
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
        binding_report,
        binding_warnings,
    })
}

/// Detailed compile entry point: structured [`WorkflowLaunchError`] failures (binding
/// failures carry `code = BINDING_UNRESOLVED` with per-actor details).
pub async fn compile_workflow_plan_detailed(
    db: &Db,
    record: &WorkflowRecord,
    input: &StartWorkflowRunInput,
    resolved_inputs: &BTreeMap<String, Value>,
) -> Result<CompiledWorkflowPlan, WorkflowLaunchError> {
    let def = extract_validated_definition_detailed(record)?;
    compile_with_definition(db, record, &def, input, resolved_inputs).await
}

/// Compiles a validated `WorkflowRecord` + launch inputs into a deterministic Stage-DAG plan
/// ready to be persisted into `teamwork_runs` and `teamwork_tasks` without any Planner LLM turn.
pub async fn compile_workflow_plan(
    db: &Db,
    record: &WorkflowRecord,
    input: &StartWorkflowRunInput,
    resolved_inputs: &BTreeMap<String, Value>,
) -> Result<CompiledWorkflowPlan, String> {
    compile_workflow_plan_detailed(db, record, input, resolved_inputs)
        .await
        .map_err(|e| e.message)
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

fn format_binding_summary(plan: &CompiledWorkflowPlan) -> String {
    let mut parts = Vec::new();
    for entry in &plan.binding_report {
        let agent_desc = match (
            entry.agent.resolved_name.as_deref(),
            entry.agent.resolved_id.as_deref(),
        ) {
            (Some(name), Some(id)) => format!("{} ({})", name, id),
            (None, None) if entry.agent.status == "remote" => {
                if entry.agent.reference.is_empty() {
                    "remote:worker-default".to_string()
                } else {
                    format!("remote:{}", entry.agent.reference)
                }
            }
            _ => entry.agent.reference.clone(),
        };
        let model_desc = match entry
            .model
            .resolved_value
            .as_deref()
            .or(entry.model.reference.as_deref())
        {
            Some(value) => format!("{} [{}]", value, entry.model.status),
            None => "default".to_string(),
        };
        parts.push(format!(
            "{}: agent {} [{}], model {}",
            entry.actor, agent_desc, entry.agent.source, model_desc
        ));
    }
    format!(
        "Bindings resolved for {} actor(s) with {} warning(s): {}",
        plan.binding_report.len(),
        plan.binding_warnings.len(),
        if parts.is_empty() {
            "<none>".to_string()
        } else {
            parts.join("; ")
        }
    )
}

/// Persists a `CompiledWorkflowPlan` atomically into `teamwork_runs` and `teamwork_tasks`,
/// emits run/task update events, and records an initial Orchestrator status note plus the
/// binding audit summary and one note per fallback/warning.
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

    if !plan.binding_report.is_empty() || !plan.binding_warnings.is_empty() {
        let _ = add_teamwork_note(
            db,
            sink,
            run_id.clone(),
            None,
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            format_binding_summary(plan),
        )
        .await;

        // Per-actor fallback/warning notes (each report entry owns its own warnings).
        let mut entry_warning_counts: HashMap<(String, String, String, String), usize> =
            HashMap::new();
        for entry in &plan.binding_report {
            for warning in &entry.warnings {
                *entry_warning_counts
                    .entry((
                        warning.code.clone(),
                        warning.layer.clone(),
                        warning.reference.clone(),
                        warning.reason.clone(),
                    ))
                    .or_insert(0) += 1;
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run_id.clone(),
                    None,
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!(
                        "Binding [{}] {} ({} '{}'): {}",
                        warning.code, entry.actor, warning.layer, warning.reference, warning.reason
                    ),
                )
                .await;
            }
        }
        // Top-level warnings (unresolved preset, target fallback, portability warnings).
        for warning in &plan.binding_warnings {
            let key = (
                warning.code.clone(),
                warning.layer.clone(),
                warning.reference.clone(),
                warning.reason.clone(),
            );
            if let Some(remaining) = entry_warning_counts.get_mut(&key) {
                if *remaining > 0 {
                    *remaining -= 1;
                    continue;
                }
            }
            let _ = add_teamwork_note(
                db,
                sink,
                run_id.clone(),
                None,
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Binding [{}] {} ('{}'): {}",
                    warning.code, warning.layer, warning.reference, warning.reason
                ),
            )
            .await;
        }
    }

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
/// Returns structured [`WorkflowLaunchError`] failures.
pub async fn compile_and_persist_workflow_run_detailed(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    input: &StartWorkflowRunInput,
) -> Result<(TeamworkRun, Vec<TeamworkTask>, CompiledWorkflowPlan), WorkflowLaunchError> {
    let session = service::get_session(db, input.session_id.clone())
        .await
        .map_err(|e| WorkflowLaunchError::new("SESSION_NOT_FOUND", e))?;
    let effective_project_id = clean_opt_str(input.project_id.as_deref())
        .or_else(|| clean_opt_str(session.project_id.as_deref()));

    if crate::teamwork::engine::is_repo_scoped_workflow_id(&input.workflow_id) {
        let label = crate::teamwork::engine::repo_workflow_label(&input.workflow_id, None);
        validate_repo_workflow_launch(
            db,
            &session,
            effective_project_id.as_deref(),
            input.working_dir.as_deref(),
            &label,
        )
        .await
        .map_err(|e| WorkflowLaunchError::new(CODE_REPO_WORKFLOW_UNBOUND, e))?;
    }

    let record = resolve_launch_workflow_record(
        db,
        &input.workflow_id,
        effective_project_id.as_deref(),
        &session,
    )
    .await
    .map_err(|e| WorkflowLaunchError::new("WORKFLOW_NOT_FOUND", e))?;
    if record.summary.source_kind == WorkflowSourceKind::Repo
        || crate::teamwork::engine::is_repo_scoped_workflow_id(&record.summary.workflow_id)
    {
        let label = crate::teamwork::engine::repo_workflow_label(
            &record.summary.workflow_id,
            Some(&record.summary.slug),
        );
        validate_repo_workflow_launch(
            db,
            &session,
            effective_project_id.as_deref(),
            input.working_dir.as_deref(),
            &label,
        )
        .await
        .map_err(|e| WorkflowLaunchError::new(CODE_REPO_WORKFLOW_UNBOUND, e))?;
    }
    let def = extract_validated_definition_detailed(&record)?;
    let resolved_inputs =
        validate_and_resolve_inputs(&def, &input.inputs, input.goal_override.as_deref())
            .map_err(|e| WorkflowLaunchError::new("INVALID_INPUTS", e))?;

    let plan = compile_with_definition(db, &record, &def, input, &resolved_inputs).await?;

    let has_agent_steps = plan
        .tasks
        .iter()
        .any(|t| matches!(t.node_kind.as_str(), "agent" | "loop"));
    if has_agent_steps {
        validate_teamwork_agents(db, &input.session_id, &plan.run_config)
            .await
            .map_err(|e| WorkflowLaunchError::new("AGENT_VALIDATION_FAILED", e))?;
    }

    let (run, tasks) = persist_compiled_workflow_plan(sink, db, &input.session_id, &plan)
        .await
        .map_err(|e| WorkflowLaunchError::new("PERSIST_FAILED", e))?;
    Ok((run, tasks, plan))
}

/// String-error wrapper kept for existing callers/tests.
pub async fn compile_and_persist_workflow_run(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    input: &StartWorkflowRunInput,
) -> Result<(TeamworkRun, Vec<TeamworkTask>), String> {
    compile_and_persist_workflow_run_detailed(sink, db, input)
        .await
        .map(|(run, tasks, _)| (run, tasks))
        .map_err(|e| e.message)
}

/// Detailed workflow launch: structured failures + binding report/warnings surfaced to
/// callers (`app_start_workflow`, webhooks 422 mapping). Does not auto-merge or retry.
pub async fn start_workflow_run_detailed(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    input: StartWorkflowRunInput,
) -> Result<StartedWorkflowRun, WorkflowLaunchError> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;

    let session = service::get_session(&db, input.session_id.clone())
        .await
        .map_err(|e| WorkflowLaunchError::new("SESSION_NOT_FOUND", e))?;
    if session.workstream_dismissed_at.is_some() {
        let _ =
            crate::captain::clear_workstream_dismissed_if_needed(&db, &input.session_id).await;
    }

    let (mut run, tasks, plan) =
        compile_and_persist_workflow_run_detailed(sink.as_ref(), &db, &input).await?;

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
            "bindingReport": &plan.binding_report,
            "bindingWarnings": &plan.binding_warnings,
        }),
    );

    let run_id_bg = run.id.clone();
    let sink_bg = sink.clone();
    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp_manager);
    tokio::spawn(async move {
        execute_teamwork_dag(sink_bg, db_bg, acp_bg, run_id_bg).await;
    });

    Ok(StartedWorkflowRun {
        run,
        tasks,
        binding_report: plan.binding_report,
        binding_warnings: plan.binding_warnings,
    })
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
    start_workflow_run_detailed(sink, db, acp_manager, input)
        .await
        .map(|started| started.run)
        .map_err(|e| e.message)
}

fn detail_from_diag(d: &super::schema::WorkflowValidationDiagnostic) -> WorkflowLaunchErrorDetail {
    let mut detail = WorkflowLaunchErrorDetail::new(d.code.clone(), d.message.clone());
    if !d.path.is_empty() {
        detail = detail.with_path(d.path.clone());
    }
    detail
}

fn preview_errors_from_launch_error(err: &WorkflowLaunchError) -> Vec<WorkflowLaunchErrorDetail> {
    if err.details.is_empty() {
        vec![WorkflowLaunchErrorDetail::new(
            err.code.clone(),
            err.message.clone(),
        )]
    } else {
        err.details.clone()
    }
}

fn merge_preview_errors(
    strict_err: &WorkflowLaunchError,
    fallback_err: &WorkflowLaunchError,
) -> Vec<WorkflowLaunchErrorDetail> {
    let mut out = Vec::new();
    let mut seen: HashSet<(String, Option<String>, Option<String>, String)> = HashSet::new();
    for err in [strict_err, fallback_err] {
        for detail in preview_errors_from_launch_error(err) {
            let key = (
                detail.code.clone(),
                detail.path.clone(),
                detail.actor.clone(),
                detail.message.clone(),
            );
            if seen.insert(key) {
                out.push(detail);
            }
        }
    }
    out
}

/// Dry-run launch preview (no persistence, no notes, no session mutation). For strict
/// workflows with no explicit override, tries strict resolution first; when strict fails
/// but fallback resolves, returns the fallback binding report/warnings with
/// `requires_fallback_confirmation = true` and the strict failure reasons in `errors`.
/// When fallback also fails, `errors` contains the blocking errors.
pub async fn preview_workflow_run(
    db: &Db,
    input: &StartWorkflowRunInput,
) -> WorkflowBindingPreview {
    let mut preview = WorkflowBindingPreview::default();
    let session = match service::get_session(db, input.session_id.clone()).await {
        Ok(session) => session,
        Err(err) => {
            preview
                .errors
                .push(WorkflowLaunchErrorDetail::new("SESSION_NOT_FOUND", err));
            return preview;
        }
    };
    let effective_project_id = clean_opt_str(input.project_id.as_deref())
        .or_else(|| clean_opt_str(session.project_id.as_deref()));
    if crate::teamwork::engine::is_repo_scoped_workflow_id(&input.workflow_id) {
        let label = crate::teamwork::engine::repo_workflow_label(&input.workflow_id, None);
        if let Err(err) = validate_repo_workflow_launch(
            db,
            &session,
            effective_project_id.as_deref(),
            input.working_dir.as_deref(),
            &label,
        )
        .await
        {
            preview.errors.push(WorkflowLaunchErrorDetail::new(
                CODE_REPO_WORKFLOW_UNBOUND,
                err,
            ));
            return preview;
        }
    }
    let record = match resolve_launch_workflow_record(
        db,
        &input.workflow_id,
        effective_project_id.as_deref(),
        &session,
    )
    .await
    {
        Ok(record) => record,
        Err(err) => {
            preview
                .errors
                .push(WorkflowLaunchErrorDetail::new("WORKFLOW_NOT_FOUND", err));
            return preview;
        }
    };
    if record.summary.source_kind == WorkflowSourceKind::Repo
        || crate::teamwork::engine::is_repo_scoped_workflow_id(&record.summary.workflow_id)
    {
        let label = crate::teamwork::engine::repo_workflow_label(
            &record.summary.workflow_id,
            Some(&record.summary.slug),
        );
        if let Err(err) = validate_repo_workflow_launch(
            db,
            &session,
            effective_project_id.as_deref(),
            input.working_dir.as_deref(),
            &label,
        )
        .await
        {
            preview.errors.push(WorkflowLaunchErrorDetail::new(
                CODE_REPO_WORKFLOW_UNBOUND,
                err,
            ));
            return preview;
        }
    }
    let parsed_def = match record.definition.clone() {
        Some(def) => def,
        None => {
            let validation = validate_workflow(&record.raw_content, Some(record.summary.format));
            match validation.definition {
                Some(def) => {
                    preview.errors = validation
                        .diagnostics
                        .iter()
                        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
                        .map(detail_from_diag)
                        .collect();
                    if !preview.errors.is_empty() {
                        return preview;
                    }
                    def
                }
                None => {
                    preview.errors = validation
                        .diagnostics
                        .iter()
                        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
                        .map(detail_from_diag)
                        .collect();
                    if preview.errors.is_empty() {
                        preview.errors.push(WorkflowLaunchErrorDetail::new(
                            "WORKFLOW_VALIDATION_FAILED",
                            format!("Workflow '{}' could not be parsed", record.summary.slug),
                        ));
                    }
                    return preview;
                }
            }
        }
    };
    let declared_policy = input
        .binding_policy_override
        .unwrap_or(parsed_def.binding_policy);
    preview.policy = declared_policy;

    let static_diags = validate_definition(&parsed_def);
    let static_errors: Vec<WorkflowLaunchErrorDetail> = static_diags
        .iter()
        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
        .map(detail_from_diag)
        .collect();
    if !static_errors.is_empty() {
        preview.errors = static_errors;
        return preview;
    }

    let resolved_inputs = match validate_and_resolve_inputs(
        &parsed_def,
        &input.inputs,
        input.goal_override.as_deref(),
    ) {
        Ok(inputs) => inputs,
        Err(err) => {
            preview
                .errors
                .push(WorkflowLaunchErrorDetail::new("INVALID_INPUTS", err));
            return preview;
        }
    };

    if declared_policy == WorkflowBindingPolicy::Strict && input.binding_policy_override.is_none()
    {
        match compile_with_definition(db, &record, &parsed_def, input, &resolved_inputs).await {
            Ok(plan) => {
                preview.binding_report = plan.binding_report;
                preview.binding_warnings = plan.binding_warnings;
            }
            Err(strict_err) => {
                let mut fallback_input = input.clone();
                fallback_input.binding_policy_override = Some(WorkflowBindingPolicy::Fallback);
                match compile_with_definition(
                    db,
                    &record,
                    &parsed_def,
                    &fallback_input,
                    &resolved_inputs,
                )
                .await
                {
                    Ok(plan) => {
                        preview.requires_fallback_confirmation = true;
                        preview.errors = preview_errors_from_launch_error(&strict_err);
                        preview.binding_report = plan.binding_report;
                        preview.binding_warnings = plan.binding_warnings;
                    }
                    Err(fallback_err) => {
                        preview.requires_fallback_confirmation = false;
                        preview.errors = merge_preview_errors(&strict_err, &fallback_err);
                    }
                }
            }
        }
    } else {
        let mut effective_input = input.clone();
        effective_input.binding_policy_override = Some(declared_policy);
        match compile_with_definition(
            db,
            &record,
            &parsed_def,
            &effective_input,
            &resolved_inputs,
        )
        .await
        {
            Ok(plan) => {
                preview.binding_report = plan.binding_report;
                preview.binding_warnings = plan.binding_warnings;
            }
            Err(err) => {
                preview.errors = preview_errors_from_launch_error(&err);
            }
        }
    }
    preview
}
