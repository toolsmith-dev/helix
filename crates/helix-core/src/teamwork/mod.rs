pub mod engine;
pub mod executor;
pub mod mcp;
pub mod remote_run;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRoleConfig {
    pub role: String,
    pub label: String,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub agent_kind: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    #[serde(default)]
    pub config_options: HashMap<String, String>,
    #[serde(default)]
    pub instructions: String,
    #[serde(default = "default_role_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub target_node_id: Option<String>,
}

fn default_role_enabled() -> bool {
    true
}

/// Finds a role config by normalized role key (`-`→`_`, lowercase), matching the
/// workflow compiler's role normalization so task `assigned_role` values agree with
/// preset and synthesized role keys.
pub fn find_role_config<'a>(
    roles: &'a [TeamRoleConfig],
    role_key: &str,
) -> Option<&'a TeamRoleConfig> {
    let normalized = crate::workflows::normalize_role_key(role_key);
    roles
        .iter()
        .find(|role| crate::workflows::normalize_role_key(&role.role) == normalized)
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TeamPreset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub project_id: Option<String>,
    pub roles_json: String,
    pub max_parallel_workers: i64,
    pub max_retries: i64,
    pub auto_run_plan: bool,
    pub auto_approve_workers: bool,
    #[serde(default = "default_auto_merge_worktrees")]
    pub auto_merge_worktrees: bool,
    pub is_default: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkRunConfig {
    #[serde(default)]
    pub roles: Vec<TeamRoleConfig>,
    #[serde(default = "default_max_parallel")]
    pub max_parallel_workers: i64,
    #[serde(default = "default_max_retries")]
    pub max_retries: i64,
    #[serde(default)]
    pub auto_run_plan: bool,
    #[serde(default = "default_auto_approve_workers")]
    pub auto_approve_workers: bool,
    #[serde(default = "default_auto_merge_worktrees")]
    pub auto_merge_worktrees: bool,
    #[serde(default)]
    pub auto_roles: bool,
    #[serde(default)]
    pub inherited_config_options: HashMap<String, String>,
    /// Effective workflow binding policy for this run (`strict` | `fallback`).
    /// Absent for classic Teamwork runs (legacy lenient runtime behavior).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_policy: Option<String>,
    /// Per-run binding audit surface persisted in `teamwork_runs.config_json`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_report: Vec<crate::workflows::BindingReportEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_warnings: Vec<crate::workflows::BindingWarning>,
    /// Effective project scope captured at launch (explicit launch project override or the
    /// launching session's project). Lets a run launched from a workspace-scoped session
    /// resolve its project working dir for the integration worktree, checks, and agents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// Working-directory hint carried by cross-project workflow launches. Used as a fallback
    /// when project lookup yields no directory for the run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
}

impl Default for TeamworkRunConfig {
    fn default() -> Self {
        Self {
            roles: Vec::new(),
            max_parallel_workers: default_max_parallel(),
            max_retries: default_max_retries(),
            auto_run_plan: false,
            auto_approve_workers: default_auto_approve_workers(),
            auto_merge_worktrees: default_auto_merge_worktrees(),
            auto_roles: false,
            inherited_config_options: HashMap::new(),
            binding_policy: None,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            project_id: None,
            working_dir: None,
        }
    }
}

fn default_max_parallel() -> i64 {
    3
}

fn default_max_retries() -> i64 {
    10
}

fn default_auto_approve_workers() -> bool {
    true
}

fn default_auto_merge_worktrees() -> bool {
    true
}

pub fn normalize_max_retries(value: i64) -> i64 {
    if value < 0 {
        -1
    } else {
        value.clamp(0, 50)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TeamworkRun {
    pub id: String,
    pub session_id: String,
    pub preset_id: Option<String>,
    pub goal_prompt: String,
    pub status: String,
    pub config_json: String,
    pub error: Option<String>,
    #[serde(default)]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub remote_run_id: Option<String>,
    #[serde(default)]
    pub remote_session_id: Option<String>,
    #[serde(default)]
    pub integration_worktree_path: Option<String>,
    #[serde(default)]
    pub integration_branch: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub workflow_slug: Option<String>,
    #[serde(default)]
    pub workflow_version: Option<i64>,
    #[serde(default)]
    pub workflow_inputs_json: Option<String>,
    #[serde(default = "default_execution_mode")]
    pub execution_mode: String,
    #[serde(default)]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub completed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TeamworkTask {
    pub id: String,
    pub run_id: String,
    pub task_key: String,
    pub title: String,
    pub description: String,
    pub acceptance_criteria: String,
    pub assigned_role: String,
    pub agent_connection_id: Option<String>,
    #[serde(default = "default_empty_json_object")]
    pub config_options_json: String,
    pub depends_on_json: String,
    pub status: String,
    pub use_worktree: bool,
    pub worker_session_id: Option<String>,
    pub worktree_branch: Option<String>,
    pub worktree_merged: bool,
    #[serde(default)]
    pub worktree_merge_error: Option<String>,
    pub retry_count: i64,
    pub max_retries: i64,
    pub result_summary: Option<String>,
    pub rework_feedback: Option<String>,
    pub position: i64,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub remote_task_id: Option<String>,
    #[serde(default)]
    pub resolved_os: Option<String>,
    #[serde(default = "default_node_kind")]
    pub node_kind: String,
    #[serde(default)]
    pub node_config_json: Option<String>,
    #[serde(default)]
    pub outputs_json: Option<String>,
    #[serde(default)]
    pub output_schema_json: Option<String>,
    #[serde(default)]
    pub loop_group_id: Option<String>,
    #[serde(default)]
    pub loop_iteration: i64,
    #[serde(default)]
    pub loop_max_iterations: Option<i64>,
    #[serde(default)]
    pub gate_payload_json: Option<String>,
    #[serde(default)]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub completed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Resolved (interpolated) display text for workflow tasks. Computed on read via
    /// the same template context as worker prompts; never persisted, so raw templates
    /// remain intact for re-resolution. `None` when the raw text has no template or
    /// interpolation failed (e.g. pending `steps.*` outputs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[sqlx(default)]
    pub resolved_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[sqlx(default)]
    pub resolved_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[sqlx(default)]
    pub resolved_acceptance_criteria: Option<String>,
}

fn default_empty_json_object() -> String {
    "{}".to_string()
}

fn default_execution_mode() -> String {
    "auto_dag".to_string()
}

fn default_node_kind() -> String {
    "agent".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TeamworkNote {
    pub id: String,
    pub run_id: String,
    pub task_id: Option<String>,
    pub author_role: String,
    pub author_label: String,
    pub kind: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkTaskStats {
    pub task_id: String,
    pub turns: i64,
    pub steps: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_read_tokens: i64,
    pub total_tokens: i64,
    pub llm_ms: i64,
    pub tool_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkRunStats {
    pub run_id: String,
    pub total_turns: i64,
    pub total_steps: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_read_tokens: i64,
    pub total_tokens: i64,
    pub total_llm_ms: i64,
    pub total_tool_ms: i64,
    pub planner_tokens: i64,
    pub by_task: HashMap<String, TeamworkTaskStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkArtifactFile {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
}

pub const EVENT_WORKFLOW_GATE_AWAITING: &str = "workflow-gate-awaiting";
pub const EVENT_WORKFLOW_GATE_RESOLVED: &str = "workflow-gate-resolved";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGateArtifactPreview {
    pub path: String,
    pub name: String,
    /// "markdown" | "text" | "image" | "binary" | "missing"
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGateSummaryPill {
    pub step_id: String,
    /// "check" | "review" | "loop" | "agent"
    pub kind: String,
    pub label: String,
    /// "passed" | "failed" | "warning" | "info"
    pub tone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iteration: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGateActionOption {
    pub enabled: bool,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGateAvailableActions {
    pub approve: WorkflowGateActionOption,
    pub request_changes: WorkflowGateActionOption,
    pub abort: WorkflowGateActionOption,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGatePayload {
    pub run_id: String,
    pub task_id: String,
    pub task_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_name: Option<String>,
    pub title: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default)]
    pub preview_artifacts: Vec<WorkflowGateArtifactPreview>,
    #[serde(default)]
    pub upstream_outputs: BTreeMap<String, Value>,
    #[serde(default)]
    pub summary_pills: Vec<WorkflowGateSummaryPill>,
    pub available_actions: WorkflowGateAvailableActions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_hours: Option<u32>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveWorkflowGateInput {
    pub run_id: String,
    pub task_id: String,
    /// "approve" | "request_changes" | "rework" | "abort" | "reject" | "cancel"
    pub decision: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub route_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveWorkflowGateResult {
    pub run_id: String,
    pub task_id: String,
    pub task_key: String,
    /// Canonical normalized decision: "approve" | "request_changes" | "abort"
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routed_to_task_key: Option<String>,
    #[serde(default)]
    pub reset_task_keys: Vec<String>,
    pub already_resolved: bool,
    pub task_status: String,
    pub run_status: String,
    pub run: TeamworkRun,
    pub task: TeamworkTask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkRunSnapshot {
    pub run: TeamworkRun,
    pub tasks: Vec<TeamworkTask>,
    pub notes: Vec<TeamworkNote>,
    pub stats: TeamworkRunStats,
    #[serde(default)]
    pub artifacts: Vec<TeamworkArtifactFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPresetInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub roles: Vec<TeamRoleConfig>,
    #[serde(default = "default_max_parallel")]
    pub max_parallel_workers: i64,
    #[serde(default = "default_max_retries")]
    pub max_retries: i64,
    #[serde(default)]
    pub auto_run_plan: bool,
    #[serde(default = "default_auto_approve_workers")]
    pub auto_approve_workers: bool,
    #[serde(default = "default_auto_merge_worktrees")]
    pub auto_merge_worktrees: bool,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTeamPresetInput {
    pub description: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub current_config: Option<TeamworkRunConfig>,
    #[serde(default)]
    pub current_preset_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedTeamPreset {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub roles: Vec<TeamRoleConfig>,
    #[serde(default = "default_max_parallel")]
    pub max_parallel_workers: i64,
    #[serde(default = "default_max_retries")]
    pub max_retries: i64,
    #[serde(default)]
    pub auto_run_plan: bool,
    #[serde(default = "default_auto_approve_workers")]
    pub auto_approve_workers: bool,
    #[serde(default = "default_auto_merge_worktrees")]
    pub auto_merge_worktrees: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartTeamworkRunInput {
    pub session_id: String,
    pub goal_prompt: String,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub roles: Option<Vec<TeamRoleConfig>>,
    #[serde(default)]
    pub max_parallel_workers: Option<i64>,
    #[serde(default)]
    pub max_retries: Option<i64>,
    #[serde(default)]
    pub auto_run_plan: Option<bool>,
    #[serde(default)]
    pub auto_approve_workers: Option<bool>,
    #[serde(default)]
    pub auto_merge_worktrees: Option<bool>,
    #[serde(default)]
    pub auto_roles: bool,
    #[serde(default)]
    pub inherited_config_options: Option<HashMap<String, String>>,
    /// Agent/MCP-authored goals opt into markdown rendering in the user bubble.
    /// Defaults to false so human UI/composer goals stay plain text.
    #[serde(default)]
    pub render_markdown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertTeamworkTaskInput {
    pub task_key: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub acceptance_criteria: String,
    #[serde(default = "default_role")]
    pub assigned_role: String,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub use_worktree: bool,
}

fn default_role() -> String {
    "implementer".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopRoleOverridePatch {
    #[serde(default)]
    pub agent_connection_id: Option<Option<String>>,
    #[serde(default)]
    pub model: Option<Option<String>>,
    #[serde(default)]
    pub config_options: Option<std::collections::HashMap<String, String>>,
    #[serde(default)]
    pub target_node_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTeamworkRoleOverrides {
    #[serde(default)]
    pub evaluator: Option<LoopRoleOverridePatch>,
    #[serde(default)]
    pub optimizer: Option<LoopRoleOverridePatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTeamworkTaskPatch {
    pub title: Option<String>,
    pub description: Option<String>,
    pub acceptance_criteria: Option<String>,
    pub assigned_role: Option<String>,
    pub agent_connection_id: Option<Option<String>>,
    pub config_options: Option<std::collections::HashMap<String, String>>,
    pub depends_on: Option<Vec<String>>,
    pub use_worktree: Option<bool>,
    #[serde(default)]
    pub target_node_id: Option<Option<String>>,
    /// Role-scoped actor overrides for bounded-loop tasks, persisted into
    /// `node_config_json.evaluator` / `.optimizer` without touching the sibling role.
    #[serde(default)]
    pub role_overrides: Option<UpdateTeamworkRoleOverrides>,
}

async fn apply_loop_role_override_to_spec(
    db: &Db,
    spec: &mut serde_json::Map<String, Value>,
    patch: &LoopRoleOverridePatch,
) -> Result<(), String> {
    if let Some(agent_patch) = patch.agent_connection_id.as_ref() {
        match agent_patch {
            Some(id) => {
                let trimmed = id.trim();
                if trimmed.is_empty() {
                    spec.remove("agentConnectionId");
                    spec.remove("agentKind");
                    spec.remove("agentName");
                } else {
                    spec.insert("agentConnectionId".to_string(), json!(trimmed));
                    match crate::service::get_agent_connection(db, trimmed.to_string()).await {
                        Ok(agent) => {
                            spec.insert("agentName".to_string(), json!(agent.name));
                            if let Some(kind) = agent
                                .agent_kind
                                .as_deref()
                                .map(str::trim)
                                .filter(|k| !k.is_empty())
                            {
                                spec.insert("agentKind".to_string(), json!(kind));
                            } else {
                                spec.remove("agentKind");
                            }
                        }
                        Err(_) => {
                            spec.remove("agentKind");
                            spec.remove("agentName");
                        }
                    }
                }
            }
            None => {
                spec.remove("agentConnectionId");
                spec.remove("agentKind");
                spec.remove("agentName");
            }
        }
    }
    if let Some(model_patch) = patch.model.as_ref() {
        match model_patch {
            Some(model) => {
                let trimmed = model.trim();
                if trimmed.is_empty() {
                    spec.remove("model");
                } else {
                    spec.insert("model".to_string(), json!(trimmed));
                }
            }
            None => {
                spec.remove("model");
            }
        }
    }
    if let Some(opts) = patch.config_options.as_ref() {
        if opts.is_empty() {
            spec.remove("configOptions");
        } else {
            let val = serde_json::to_value(opts).map_err(|e| e.to_string())?;
            spec.insert("configOptions".to_string(), val);
        }
    }
    if let Some(target_patch) = patch.target_node_id.as_ref() {
        match target_patch {
            Some(id) => {
                let trimmed = id.trim();
                if trimmed.is_empty() {
                    spec.remove("targetNodeId");
                } else {
                    spec.insert("targetNodeId".to_string(), json!(trimmed));
                }
            }
            None => {
                spec.remove("targetNodeId");
            }
        }
    }
    Ok(())
}

/// Applies role-scoped evaluator/optimizer overrides to a loop task's
/// `node_config_json` without touching the untouched sibling role.
pub async fn apply_loop_role_overrides(
    db: &Db,
    node_config_json: Option<&str>,
    overrides: &UpdateTeamworkRoleOverrides,
) -> Result<String, String> {
    let raw = node_config_json
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Loop task is missing node_config_json; cannot apply role overrides.".to_string()
        })?;
    let mut cfg_val: Value =
        serde_json::from_str(raw).map_err(|e| format!("Invalid loop node configuration: {}", e))?;
    let root = cfg_val
        .as_object_mut()
        .ok_or_else(|| "Loop node configuration must be a JSON object.".to_string())?;

    if let Some(evaluator_patch) = overrides.evaluator.as_ref() {
        let Some(role_val) = root.get_mut("evaluator") else {
            return Err("Loop configuration has no 'evaluator' role to override.".to_string());
        };
        let spec = role_val
            .as_object_mut()
            .ok_or_else(|| "Loop evaluator configuration must be a JSON object.".to_string())?;
        apply_loop_role_override_to_spec(db, spec, evaluator_patch).await?;
    }
    if let Some(optimizer_patch) = overrides.optimizer.as_ref() {
        let key = if root.contains_key("optimizer") || !root.contains_key("fixer") {
            "optimizer"
        } else {
            "fixer"
        };
        let Some(role_val) = root.get_mut(key) else {
            return Err("Loop configuration has no 'optimizer' role to override.".to_string());
        };
        let spec = role_val
            .as_object_mut()
            .ok_or_else(|| "Loop optimizer configuration must be a JSON object.".to_string())?;
        apply_loop_role_override_to_spec(db, spec, optimizer_patch).await?;
    }
    Ok(serde_json::to_string(&cfg_val).map_err(|e| e.to_string())?)
}

#[derive(Debug, Clone)]
pub enum TeamworkSessionBinding {
    Planner {
        run_id: String,
    },
    Worker {
        run_id: String,
        task_id: String,
        task_key: String,
        role: String,
        parent_session_id: String,
    },
    RemoteWorker {
        run_id: String,
        task_id: String,
        task_key: String,
        remote_task_id: String,
        coordinator_mcp_url: String,
        coordinator_mcp_token: String,
    },
}

pub fn default_team_roles(default_agent_id: Option<String>) -> Vec<TeamRoleConfig> {
    vec![
        TeamRoleConfig {
            role: "planner".to_string(),
            label: "Planner".to_string(),
            agent_connection_id: default_agent_id.clone(),
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: "Decompose the goal into a clear, minimal DAG of tasks with explicit dependencies, acceptance criteria, and role assignments. Default file-editing implementation tasks to isolated worktrees (use_worktree=true), even when sequential (auto-merge lands them before dependent tasks); leave use_worktree=false for read-only, QA/testing, or review tasks.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "implementer".to_string(),
            label: "Implementer".to_string(),
            agent_connection_id: default_agent_id.clone(),
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: "Implement the assigned task cleanly, following existing codebase patterns and adding tests for new behavior.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "tester".to_string(),
            label: "Tester".to_string(),
            agent_connection_id: default_agent_id.clone(),
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: "Run tests, typechecks, and verification commands against the implementation. Report needs_rework with concrete failure details if anything fails.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "reviewer".to_string(),
            label: "Reviewer".to_string(),
            agent_connection_id: default_agent_id,
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions: "Review the code changes for correctness, edge cases, and adherence to acceptance criteria. Report needs_rework if fixes are needed.".to_string(),
            enabled: true,
            target_node_id: None,
        },
    ]
}

// ---------------------------------------------------------------------------
// DAG validation & JSON fallback parsing
// ---------------------------------------------------------------------------

pub fn validate_task_dag(tasks: &[UpsertTeamworkTaskInput]) -> Result<(), String> {
    let mut keys: HashSet<String> = HashSet::new();
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();

    for t in tasks {
        let key = t.task_key.trim().to_string();
        if key.is_empty() {
            return Err("Task key cannot be empty".to_string());
        }
        if !keys.insert(key.clone()) {
            return Err(format!("Duplicate task_key '{}'", key));
        }
        let mut deps = Vec::new();
        for d in &t.depends_on {
            let dep = d.trim().to_string();
            if dep == key {
                return Err(format!("Task '{}' cannot depend on itself", key));
            }
            if !dep.is_empty() {
                deps.push(dep);
            }
        }
        adj.insert(key, deps);
    }

    for (key, deps) in &adj {
        for dep in deps {
            if !keys.contains(dep) {
                return Err(format!(
                    "Task '{}' depends on unknown task '{}'",
                    key, dep
                ));
            }
        }
    }

    // Kahn / 3-color DFS cycle detection
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Color {
        White,
        Gray,
        Black,
    }
    let mut color: HashMap<String, Color> = keys.iter().map(|k| (k.clone(), Color::White)).collect();

    fn dfs(
        node: &str,
        adj: &HashMap<String, Vec<String>>,
        color: &mut HashMap<String, Color>,
    ) -> Result<(), String> {
        color.insert(node.to_string(), Color::Gray);
        if let Some(deps) = adj.get(node) {
            for dep in deps {
                match color.get(dep).copied().unwrap_or(Color::White) {
                    Color::Gray => {
                        return Err(format!(
                            "Dependency cycle detected involving '{}' and '{}'",
                            node, dep
                        ));
                    }
                    Color::White => dfs(dep, adj, color)?,
                    Color::Black => {}
                }
            }
        }
        color.insert(node.to_string(), Color::Black);
        Ok(())
    }

    for k in &keys {
        if color.get(k).copied() == Some(Color::White) {
            dfs(k, &adj, &mut color)?;
        }
    }

    Ok(())
}

/// Returns `true` when making `task_key` depend on `new_dep_key` would introduce a cycle,
/// i.e. `new_dep_key` is `task_key` itself or transitively depends on `task_key`.
pub fn dependency_would_cycle(
    task_key: &str,
    new_dep_key: &str,
    tasks: &[TeamworkTask],
) -> bool {
    if task_key == new_dep_key {
        return true;
    }

    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: Vec<String> = vec![new_dep_key.to_string()];
    while let Some(cur) = queue.pop() {
        if !visited.insert(cur.clone()) {
            continue;
        }
        let Some(task) = tasks.iter().find(|t| t.task_key == cur) else {
            continue;
        };
        let deps: Vec<String> =
            serde_json::from_str(&task.depends_on_json).unwrap_or_default();
        for dep in deps {
            if dep == task_key {
                return true;
            }
            queue.push(dep);
        }
    }

    false
}

/// Parses a fenced ```json teamwork-plan ... ``` (or ```json ... ```) block from a Planner
/// response when the ACP agent did not invoke `teamwork_upsert_tasks` via MCP.
pub fn parse_json_plan_fallback(text: &str) -> Option<Vec<UpsertTeamworkTaskInput>> {
    parse_json_plan_with_roles_fallback(text).map(|(tasks, _)| tasks)
}

/// Parses a fenced ```json teamwork-plan ... ``` (or ```json ... ```) block returning both
/// tasks and any optional auto-generated `roles` definitions.
pub fn parse_json_plan_with_roles_fallback(
    text: &str,
) -> Option<(Vec<UpsertTeamworkTaskInput>, Vec<Value>)> {
    let mut candidates: Vec<&str> = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after_fence = &rest[start + 3..];
        let Some(nl) = after_fence.find('\n') else {
            break;
        };
        let lang = after_fence[..nl].trim().to_ascii_lowercase();
        let body_start = &after_fence[nl + 1..];
        let Some(end) = body_start.find("```") else {
            break;
        };
        let body = body_start[..end].trim();
        if lang.contains("teamwork-plan") || lang == "json" || lang.is_empty() {
            candidates.push(body);
        }
        rest = &body_start[end + 3..];
    }

    // Prefer explicit teamwork-plan or arrays with task_key
    for body in candidates.into_iter().rev() {
        if let Ok(tasks) = serde_json::from_str::<Vec<UpsertTeamworkTaskInput>>(body) {
            if !tasks.is_empty() {
                return Some((tasks, Vec::new()));
            }
        }
        if let Ok(val) = serde_json::from_str::<Value>(body) {
            if let Some(arr) = val.get("tasks") {
                if let Ok(tasks) = serde_json::from_value::<Vec<UpsertTeamworkTaskInput>>(arr.clone()) {
                    if !tasks.is_empty() {
                        let roles = val
                            .get("roles")
                            .and_then(|r| r.as_array())
                            .cloned()
                            .unwrap_or_default();
                        return Some((tasks, roles));
                    }
                }
            }
        }
    }

    None
}

fn humanize_role_key(key: &str) -> String {
    key.split('_')
        .filter(|s| !s.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Merges Planner-supplied auto-generated worker roles (and any missing roles referenced by
/// task `assigned_role` values) into `cfg.roles`, preserving the `planner` role at index 0
/// and inheriting `default_agent_id` + `cfg.inherited_config_options`.
/// Returns `true` if `cfg.roles` changed.
pub fn merge_auto_generated_roles(
    cfg: &mut TeamworkRunConfig,
    incoming_roles: &[Value],
    task_assigned_roles: &[String],
    default_agent_id: Option<String>,
) -> bool {
    let inherited_opts = cfg.inherited_config_options.clone();
    let existing_planner = cfg
        .roles
        .iter()
        .find(|r| r.role == "planner")
        .cloned()
        .unwrap_or_else(|| TeamRoleConfig {
            role: "planner".to_string(),
            label: "Planner".to_string(),
            agent_connection_id: default_agent_id.clone(),
            agent_kind: None,
            agent_name: None,
            config_options: inherited_opts.clone(),
            instructions: "Decompose the goal into tailored worker roles and a clear DAG of tasks."
                .to_string(),
            enabled: true,
            target_node_id: None,
        });

    let mut next_roles: Vec<TeamRoleConfig> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert("planner".to_string());
    next_roles.push(existing_planner);

    if !incoming_roles.is_empty() {
        for (idx, item) in incoming_roles.iter().enumerate() {
            let raw_label = value_str(item, &["label", "name"]).unwrap_or("").trim();
            let raw_role = value_str(item, &["role", "key", "id"]).unwrap_or("").trim();
            let instructions = value_str(item, &["instructions", "prompt"])
                .unwrap_or("")
                .trim()
                .to_string();

            let mut key = sanitize_role_key(raw_role);
            if key.is_empty() {
                key = sanitize_role_key(raw_label);
            }
            if key.is_empty() {
                key = format!("specialist_{}", idx + 1);
            }
            if key == "planner" {
                if !instructions.is_empty() {
                    next_roles[0].instructions = instructions;
                }
                if !raw_label.is_empty() {
                    next_roles[0].label = raw_label.to_string();
                }
                continue;
            }
            if !seen.insert(key.clone()) {
                continue;
            }
            let label = if raw_label.is_empty() {
                humanize_role_key(&key)
            } else {
                raw_label.to_string()
            };
            let existing = find_role_config(&cfg.roles, &key);
            let explicit_target_node = value_str(
                item,
                &[
                    "targetNodeId",
                    "target_node_id",
                    "workerNodeId",
                    "worker_node_id",
                ],
            )
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("local"))
            .map(String::from);
            next_roles.push(TeamRoleConfig {
                role: key,
                label,
                agent_connection_id: existing
                    .and_then(|r| r.agent_connection_id.clone())
                    .or_else(|| default_agent_id.clone()),
                agent_kind: existing.and_then(|r| r.agent_kind.clone()),
                agent_name: existing.and_then(|r| r.agent_name.clone()),
                config_options: existing
                    .filter(|r| !r.config_options.is_empty())
                    .map(|r| r.config_options.clone())
                    .unwrap_or_else(|| inherited_opts.clone()),
                instructions,
                enabled: true,
                target_node_id: explicit_target_node
                    .or_else(|| existing.and_then(|r| r.target_node_id.clone())),
            });
        }
    } else {
        // Keep any existing non-planner roles when no incoming roles array was supplied
        for r in &cfg.roles {
            if r.role != "planner" && seen.insert(r.role.clone()) {
                next_roles.push(r.clone());
            }
        }
    }

    // Ensure every assignedRole referenced by tasks exists in cfg.roles
    for raw_assigned in task_assigned_roles {
        let trimmed = raw_assigned.trim();
        if trimmed.is_empty() || trimmed == "planner" {
            continue;
        }
        let key = sanitize_role_key(trimmed);
        let effective_key = if key.is_empty() {
            trimmed.to_string()
        } else {
            key
        };
        if seen.contains(trimmed) || seen.contains(&effective_key) {
            continue;
        }
        seen.insert(trimmed.to_string());
        seen.insert(effective_key.clone());
        next_roles.push(TeamRoleConfig {
            role: trimmed.to_string(),
            label: humanize_role_key(&effective_key),
            agent_connection_id: default_agent_id.clone(),
            agent_kind: None,
            agent_name: None,
            config_options: inherited_opts.clone(),
            instructions: format!(
                "Execute tasks assigned to the {} role cleanly and verify acceptance criteria.",
                humanize_role_key(&effective_key)
            ),
            enabled: true,
            target_node_id: None,
        });
    }

    if next_roles != cfg.roles {
        cfg.roles = next_roles;
        true
    } else {
        false
    }
}

pub async fn resolve_worker_node_id_by_ref(db: &Db, raw_ref: &str) -> Option<String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") {
        return None;
    }
    let nodes = crate::worker_nodes::list_worker_nodes(db).await.ok()?;
    let enabled_nodes: Vec<_> = nodes.into_iter().filter(|n| n.enabled).collect();
    if let Some(exact_id) = enabled_nodes.iter().find(|n| n.id == trimmed) {
        return Some(exact_id.id.clone());
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(exact_name) = enabled_nodes
        .iter()
        .find(|n| n.name.trim().to_ascii_lowercase() == lower)
    {
        return Some(exact_name.id.clone());
    }
    let partial: Vec<_> = enabled_nodes
        .iter()
        .filter(|n| {
            n.name.to_ascii_lowercase().contains(&lower)
                || n.os
                    .as_deref()
                    .map(|o| o.to_ascii_lowercase().contains(&lower))
                    .unwrap_or(false)
        })
        .collect();
    if partial.len() == 1 {
        return Some(partial[0].id.clone());
    }
    None
}

pub async fn apply_task_target_nodes_from_json(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    tasks_val: &Value,
) -> Result<(), String> {
    let Some(arr) = tasks_val.as_array() else {
        return Ok(());
    };
    let existing = list_teamwork_tasks(db, run_id).await?;
    let by_key: HashMap<String, TeamworkTask> = existing
        .into_iter()
        .map(|t| (t.task_key.clone(), t))
        .collect();

    for item in arr {
        let Some(key) = value_str(item, &["taskKey", "task_key"])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(raw_node) = value_str(
            item,
            &[
                "targetNodeId",
                "target_node_id",
                "workerNodeId",
                "worker_node_id",
            ],
        ) else {
            continue;
        };
        let Some(task) = by_key.get(key) else {
            continue;
        };
        let resolved = resolve_worker_node_id_by_ref(db, raw_node).await;
        let now = Utc::now();
        query("UPDATE teamwork_tasks SET target_node_id = ?, updated_at = ? WHERE id = ?")
            .bind(&resolved)
            .bind(&now)
            .bind(&task.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(updated) = get_teamwork_task(db, &task.id).await {
            emit_task_updated(sink, &updated);
        }
    }
    Ok(())
}

pub async fn apply_auto_generated_roles(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    incoming_roles: &[Value],
    task_assigned_roles: &[String],
) -> Result<TeamworkRun, String> {
    let run = get_teamwork_run(db, run_id).await?;
    let mut cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    if incoming_roles.is_empty() && !cfg.auto_roles {
        return Ok(run);
    }

    let session = crate::service::get_session(db, run.session_id.clone())
        .await
        .ok();
    let session_agent_id = session
        .as_ref()
        .and_then(|s| s.agent_connection_id.clone())
        .or_else(|| {
            cfg.roles
                .iter()
                .find(|r| r.role == "planner")
                .and_then(|r| r.agent_connection_id.clone())
        });

    let mut changed = merge_auto_generated_roles(
        &mut cfg,
        incoming_roles,
        task_assigned_roles,
        session_agent_id,
    );

    // Resolve any Planner-supplied role target_node_id references (by node ID, name, or OS)
    for role in &mut cfg.roles {
        if let Some(raw_ref) = role.target_node_id.clone() {
            let resolved = resolve_worker_node_id_by_ref(db, &raw_ref).await;
            if resolved != role.target_node_id {
                role.target_node_id = resolved;
                changed = true;
            }
        }
    }

    // If this local run is a container_profile fallback for a remote-bound session,
    // default any newly auto-generated non-planner roles to target that container worker node.
    if let Some(node_id) = session
        .as_ref()
        .and_then(|s| s.worker_node_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(node) = crate::worker_nodes::get_worker_node(db, node_id).await {
            if node.kind == crate::worker_nodes::WORKER_KIND_CONTAINER_PROFILE {
                for role in &mut cfg.roles {
                    if role.role != "planner"
                        && role
                            .target_node_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .is_none()
                    {
                        role.target_node_id = Some(node.id.clone());
                        changed = true;
                    }
                }
            }
        }
    }
    if !changed {
        return Ok(run);
    }

    let cfg_json = serde_json::to_string(&cfg).map_err(|e| e.to_string())?;
    let now = Utc::now();
    query("UPDATE teamwork_runs SET config_json = ?, updated_at = ? WHERE id = ?")
        .bind(&cfg_json)
        .bind(&now)
        .bind(run_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let updated = get_teamwork_run(db, run_id).await?;
    emit_run_updated(sink, &updated);
    Ok(updated)
}

// ---------------------------------------------------------------------------
// AI Team / Preset Builder helpers
// ---------------------------------------------------------------------------

pub fn build_team_generator_prompt(
    description: &str,
    project_context: Option<(&str, &str)>,
) -> String {
    build_team_generator_prompt_with_current(description, project_context, None, None)
}

pub fn build_team_generator_prompt_with_current(
    description: &str,
    project_context: Option<(&str, &str)>,
    current_config: Option<&TeamworkRunConfig>,
    current_preset_name: Option<&str>,
) -> String {
    let context_block = match project_context {
        Some((proj_name, proj_desc)) if !proj_name.trim().is_empty() => {
            if proj_desc.trim().is_empty() {
                format!("\nProject context:\n- Name: {}\n", proj_name.trim())
            } else {
                format!(
                    "\nProject context:\n- Name: {}\n- Description: {}\n",
                    proj_name.trim(),
                    proj_desc.trim()
                )
            }
        }
        _ => String::new(),
    };

    let current_block = match current_config {
        Some(cfg) if !cfg.roles.is_empty() => {
            let preset_line = current_preset_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|n| format!("- Preset name: {}\n", n))
                .unwrap_or_default();
            let roles_lines = cfg
                .roles
                .iter()
                .map(|r| {
                    let state = if r.enabled { "enabled" } else { "disabled" };
                    let instr = if r.instructions.trim().is_empty() {
                        "(none)".to_string()
                    } else {
                        r.instructions.trim().replace('\n', " ")
                    };
                    format!(
                        "  - role: `{}`, label: \"{}\", {} — instructions: {}",
                        r.role, r.label, state, instr
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!(
                "\nCurrent team configuration:\n{preset_line}- Guardrails: maxParallelWorkers={}, maxRetries={}, autoRunPlan={}, autoApproveWorkers={}, autoMergeWorktrees={}\n- Roles:\n{}\n\nEditing guidance:\n- If the user is asking to update, tweak, or extend this existing team (e.g. add/modify/remove a role or refine instructions), preserve existing `role` keys, unchanged roles, and guardrails unless the user asked to change them.\n- If the user describes a completely new or unrelated workflow, design a fresh team.\n",
                cfg.max_parallel_workers,
                cfg.max_retries,
                cfg.auto_run_plan,
                cfg.auto_approve_workers,
                cfg.auto_merge_worktrees,
                roles_lines,
            )
        }
        _ => String::new(),
    };

    format!(
        r#"You are designing a multi-agent orchestration team preset for Helix Agent Teamwork.

User's goal / workflow description:
{desc}
{context_block}{current_block}
How Helix Agent Teamwork works:
1. The first role in `roles` MUST have `"role": "planner"`. The Planner decomposes the user's goal into a DAG of tasks (`taskKey`, `dependsOn`, `acceptanceCriteria`, `useWorktree`) and assigns each task to one of the worker roles.
2. Include 2 to 5 worker roles tailored to the user's domain (e.g., for game development: gameplay engineer, graphics/UI/audio engineer, playtester/QA, code reviewer).
3. Each role needs:
   - `role`: lowercase snake_case identifier (e.g. `planner`, `gameplay_engineer`, `qa_playtester`, `reviewer`)
   - `label`: short human-readable title (e.g. `Game Architect`, `Gameplay Engineer`)
   - `instructions`: clear, actionable instructions for that role, including handoff and rework/verification expectations.
   - The `planner` role's instructions should explain how to break down work for this domain and which worker `role` keys to assign tasks to.
4. Also choose sensible execution guardrails:
   - `maxParallelWorkers`: integer 1..=8 (typically 2-4)
   - `maxRetries`: integer -1..=50 (-1 for unlimited, typically 10)
   - `autoRunPlan`: boolean (usually `false` so the user can review the plan)
   - `autoApproveWorkers`: boolean (usually `true`)
   - `autoMergeWorktrees`: boolean (usually `true` so clean worktree branches auto-merge before dependent stages)

IMPORTANT: Do NOT invoke any tools, read files, or modify files. Reply ONLY with a single fenced ```json``` code block matching this exact schema:
```json
{{
  "name": "Short Preset Name",
  "description": "One-sentence summary of this pipeline",
  "maxParallelWorkers": 3,
  "maxRetries": 10,
  "autoRunPlan": false,
  "autoApproveWorkers": true,
  "autoMergeWorktrees": true,
  "roles": [
    {{
      "role": "planner",
      "label": "Planner",
      "instructions": "..."
    }},
    {{
      "role": "implementer",
      "label": "Implementer",
      "instructions": "..."
    }}
  ]
}}
```"#,
        desc = description.trim(),
        context_block = context_block,
        current_block = current_block
    )
}

pub fn preserve_existing_role_bindings(
    generated: &mut GeneratedTeamPreset,
    current_config: Option<&TeamworkRunConfig>,
) {
    let Some(cfg) = current_config else {
        return;
    };
    for role in &mut generated.roles {
        if let Some(existing) = cfg.roles.iter().find(|r| r.role == role.role) {
            if existing.agent_connection_id.is_some() {
                role.agent_connection_id = existing.agent_connection_id.clone();
            }
            if !existing.config_options.is_empty() {
                role.config_options = existing.config_options.clone();
            }
            if existing.target_node_id.is_some() {
                role.target_node_id = existing.target_node_id.clone();
            }
        }
    }
}

fn sanitize_role_key(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }
    out.trim_matches('_').to_string()
}

fn extract_json_object_candidates(text: &str) -> Vec<&str> {
    let mut candidates = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after_fence = &rest[start + 3..];
        let Some(nl) = after_fence.find('\n') else {
            break;
        };
        let lang = after_fence[..nl].trim().to_ascii_lowercase();
        let body_start = &after_fence[nl + 1..];
        let Some(end) = body_start.find("```") else {
            break;
        };
        let body = body_start[..end].trim();
        if lang == "json" || lang.is_empty() || lang.contains("json") {
            candidates.push(body);
        }
        rest = &body_start[end + 3..];
    }

    let mut ordered: Vec<&str> = candidates.into_iter().rev().collect();
    if let (Some(first_brace), Some(last_brace)) = (text.find('{'), text.rfind('}')) {
        if first_brace < last_brace {
            ordered.push(text[first_brace..=last_brace].trim());
        }
    }
    ordered
}

fn value_i64(val: &Value, keys: &[&str]) -> Option<i64> {
    for k in keys {
        if let Some(v) = val.get(*k).and_then(|v| v.as_i64()) {
            return Some(v);
        }
    }
    None
}

fn value_bool(val: &Value, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(v) = val.get(*k).and_then(|v| v.as_bool()) {
            return Some(v);
        }
    }
    None
}

fn value_str<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = val.get(*k).and_then(|v| v.as_str()) {
            return Some(s);
        }
    }
    None
}

pub fn parse_generated_team_preset(
    text: &str,
    default_agent_id: Option<String>,
) -> Result<GeneratedTeamPreset, String> {
    let candidates = extract_json_object_candidates(text);
    let mut parsed_root: Option<Value> = None;

    for candidate in candidates {
        if let Ok(val) = serde_json::from_str::<Value>(candidate) {
            if val.get("roles").and_then(|r| r.as_array()).is_some() {
                parsed_root = Some(val);
                break;
            }
        }
    }

    let root = parsed_root.ok_or_else(|| {
        "AI response did not contain a valid team preset JSON object with a 'roles' array."
            .to_string()
    })?;

    let raw_roles = root
        .get("roles")
        .and_then(|r| r.as_array())
        .ok_or_else(|| "Generated preset is missing a 'roles' array.".to_string())?;

    let mut used_keys: HashSet<String> = HashSet::new();
    let mut roles: Vec<TeamRoleConfig> = Vec::new();

    for (idx, item) in raw_roles.iter().enumerate() {
        let raw_label = value_str(item, &["label", "name"]).unwrap_or("").trim();
        let raw_role = value_str(item, &["role", "key", "id"]).unwrap_or("").trim();
        let instructions = value_str(item, &["instructions", "prompt"])
            .unwrap_or("")
            .trim()
            .to_string();

        let mut base_key = sanitize_role_key(raw_role);
        if base_key.is_empty() {
            base_key = sanitize_role_key(raw_label);
        }
        if base_key.is_empty() {
            base_key = format!("specialist_{}", idx + 1);
        }

        let mut unique_key = base_key.clone();
        let mut suffix = 2;
        while !used_keys.insert(unique_key.clone()) {
            unique_key = format!("{}_{}", base_key, suffix);
            suffix += 1;
        }

        let label = if raw_label.is_empty() {
            unique_key
                .split('_')
                .filter(|s| !s.is_empty())
                .map(|w| {
                    let mut chars = w.chars();
                    match chars.next() {
                        Some(first) => {
                            format!("{}{}", first.to_uppercase(), chars.as_str())
                        }
                        None => String::new(),
                    }
                })
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            raw_label.to_string()
        };

        let explicit_agent = value_str(item, &["agentConnectionId", "agent_connection_id"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        roles.push(TeamRoleConfig {
            role: unique_key,
            label,
            agent_connection_id: explicit_agent.or_else(|| default_agent_id.clone()),
            agent_kind: None,
            agent_name: None,
            config_options: HashMap::new(),
            instructions,
            enabled: true,
            target_node_id: None,
        });
    }

    if let Some(planner_idx) = roles.iter().position(|r| r.role == "planner") {
        if planner_idx != 0 {
            let planner = roles.remove(planner_idx);
            roles.insert(0, planner);
        }
    } else {
        let worker_keys: Vec<String> = roles.iter().map(|r| r.role.clone()).collect();
        let worker_list = if worker_keys.is_empty() {
            "implementer, tester".to_string()
        } else {
            worker_keys.join(", ")
        };
        roles.insert(
            0,
            TeamRoleConfig {
                role: "planner".to_string(),
                label: "Planner".to_string(),
                agent_connection_id: default_agent_id.clone(),
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::new(),
                instructions: format!(
                    "Decompose the goal into a clear, minimal DAG of tasks with explicit dependencies, acceptance criteria, and role assignments across: {}.",
                    worker_list
                ),
                enabled: true,
                target_node_id: None,
            },
        );
    }

    let worker_count = roles.iter().filter(|r| r.role != "planner").count();
    if worker_count == 0 {
        return Err(
            "Generated preset must include at least one worker role in addition to Planner."
                .to_string(),
        );
    }

    let name = value_str(&root, &["name", "title"])
        .unwrap_or("")
        .trim()
        .to_string();
    let name = if name.is_empty() {
        "AI Generated Team".to_string()
    } else {
        name
    };

    let description = value_str(&root, &["description", "summary"])
        .unwrap_or("")
        .trim()
        .to_string();

    let max_parallel_workers =
        value_i64(&root, &["maxParallelWorkers", "max_parallel_workers"])
            .unwrap_or_else(default_max_parallel)
            .clamp(1, 8);
    let max_retries = normalize_max_retries(
        value_i64(&root, &["maxRetries", "max_retries"]).unwrap_or_else(default_max_retries),
    );
    let auto_run_plan = value_bool(&root, &["autoRunPlan", "auto_run_plan"]).unwrap_or(false);
    let auto_approve_workers =
        value_bool(&root, &["autoApproveWorkers", "auto_approve_workers"]).unwrap_or(true);
    let auto_merge_worktrees =
        value_bool(&root, &["autoMergeWorktrees", "auto_merge_worktrees"]).unwrap_or(true);

    Ok(GeneratedTeamPreset {
        name,
        description,
        roles,
        max_parallel_workers,
        max_retries,
        auto_run_plan,
        auto_approve_workers,
        auto_merge_worktrees,
    })
}

// ---------------------------------------------------------------------------
// Event helpers
// ---------------------------------------------------------------------------

pub fn emit_run_updated(sink: Option<&Arc<dyn EventSink>>, run: &TeamworkRun) {
    if let Some(s) = sink {
        s.emit("teamwork:run_updated", json!(run));
    }
    if matches!(
        run.status.as_str(),
        "planning" | "running" | "paused" | "awaiting_gate" | "failed" | "completed" | "cancelled"
    ) {
        crate::notifications::emit_inbox_updated(
            sink,
            "teamwork_run_updated",
            None,
            Some(&run.session_id),
        );
    }
}

pub fn emit_task_updated(sink: Option<&Arc<dyn EventSink>>, task: &TeamworkTask) {
    if let Some(s) = sink {
        s.emit("teamwork:task_updated", json!(task));
    }
    let has_merge_err = task
        .worktree_merge_error
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if has_merge_err
        || matches!(
            task.status.as_str(),
            "pending"
                | "awaiting_gate"
                | "failed"
                | "blocked"
                | "needs_rework"
                | "completed"
                | "cancelled"
        )
    {
        crate::notifications::emit_inbox_updated(
            sink,
            "teamwork_task_updated",
            None,
            task.worker_session_id.as_deref(),
        );
    }
}

pub fn emit_workflow_gate_awaiting(
    sink: Option<&Arc<dyn EventSink>>,
    payload: &WorkflowGatePayload,
    project_id: Option<&str>,
) {
    if let Some(s) = sink {
        let mut val = serde_json::to_value(payload).unwrap_or_else(|_| json!({}));
        if let Some(obj) = val.as_object_mut() {
            if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("projectId".to_string(), Value::String(pid.to_string()));
            }
        }
        s.emit(EVENT_WORKFLOW_GATE_AWAITING, val);
    }
}

pub fn emit_workflow_gate_resolved(
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    task_id: &str,
    task_key: &str,
    decision: &str,
    note: Option<&str>,
    routed_to_task_key: Option<&str>,
    task_status: &str,
    run_status: &str,
    session_id: Option<&str>,
    project_id: Option<&str>,
) {
    if let Some(s) = sink {
        s.emit(
            EVENT_WORKFLOW_GATE_RESOLVED,
            json!({
                "runId": run_id,
                "taskId": task_id,
                "taskKey": task_key,
                "decision": decision,
                "note": note,
                "routedToTaskKey": routed_to_task_key,
                "taskStatus": task_status,
                "runStatus": run_status,
                "sessionId": session_id,
                "projectId": project_id,
            }),
        );
    }
}

pub fn emit_note_added(sink: Option<&Arc<dyn EventSink>>, note: &TeamworkNote) {
    if let Some(s) = sink {
        s.emit("teamwork:note_added", json!(note));
    }
}

pub fn emit_stats_updated(sink: Option<&Arc<dyn EventSink>>, stats: &TeamworkRunStats) {
    if let Some(s) = sink {
        let payload = json!(stats);
        s.emit("teamwork:stats_updated", payload.clone());
        s.emit("teamwork:stats-updated", payload);
    }
}

pub fn emit_worker_stream(sink: Option<&Arc<dyn EventSink>>, payload: Value) {
    if let Some(s) = sink {
        s.emit("teamwork:worker-stream", payload);
    }
}

// ---------------------------------------------------------------------------
// Team Presets CRUD
// ---------------------------------------------------------------------------

pub async fn list_team_presets(
    db: &Db,
    project_id: Option<String>,
) -> Result<Vec<TeamPreset>, String> {
    if let Some(pid) = project_id.as_deref().filter(|s| !s.trim().is_empty()) {
        query_as::<_, TeamPreset>(
            "SELECT * FROM team_presets WHERE project_id IS NULL OR project_id = ? ORDER BY is_default DESC, updated_at DESC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    } else {
        query_as::<_, TeamPreset>(
            "SELECT * FROM team_presets ORDER BY is_default DESC, updated_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    }
}

pub async fn get_team_preset(db: &Db, id: &str) -> Result<TeamPreset, String> {
    query_as::<_, TeamPreset>("SELECT * FROM team_presets WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn create_team_preset(db: &Db, input: TeamPresetInput) -> Result<TeamPreset, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Preset name cannot be empty".to_string());
    }
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let roles_json = serde_json::to_string(&input.roles).map_err(|e| e.to_string())?;
    let max_parallel = input.max_parallel_workers.clamp(1, 8);
    let max_retries = normalize_max_retries(input.max_retries);

    if input.is_default {
        query("UPDATE team_presets SET is_default = 0")
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    query(
        "INSERT INTO team_presets (id, name, description, project_id, roles_json, max_parallel_workers, max_retries, auto_run_plan, auto_approve_workers, auto_merge_worktrees, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(&input.description)
    .bind(&input.project_id)
    .bind(&roles_json)
    .bind(max_parallel)
    .bind(max_retries)
    .bind(input.auto_run_plan)
    .bind(input.auto_approve_workers)
    .bind(input.auto_merge_worktrees)
    .bind(input.is_default)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_team_preset(db, &id).await
}

pub async fn update_team_preset(
    db: &Db,
    id: String,
    input: TeamPresetInput,
) -> Result<TeamPreset, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Preset name cannot be empty".to_string());
    }
    let now = Utc::now();
    let roles_json = serde_json::to_string(&input.roles).map_err(|e| e.to_string())?;
    let max_parallel = input.max_parallel_workers.clamp(1, 8);
    let max_retries = normalize_max_retries(input.max_retries);

    if input.is_default {
        query("UPDATE team_presets SET is_default = 0")
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    let res = query(
        "UPDATE team_presets SET name = ?, description = ?, project_id = ?, roles_json = ?, max_parallel_workers = ?, max_retries = ?, auto_run_plan = ?, auto_approve_workers = ?, auto_merge_worktrees = ?, is_default = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&name)
    .bind(&input.description)
    .bind(&input.project_id)
    .bind(&roles_json)
    .bind(max_parallel)
    .bind(max_retries)
    .bind(input.auto_run_plan)
    .bind(input.auto_approve_workers)
    .bind(input.auto_merge_worktrees)
    .bind(input.is_default)
    .bind(&now)
    .bind(&id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Team preset '{}' not found", id));
    }

    get_team_preset(db, &id).await
}

pub async fn delete_team_preset(db: &Db, id: String) -> Result<(), String> {
    query("DELETE FROM team_presets WHERE id = ?")
        .bind(&id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Runs, Tasks & Notes CRUD
// ---------------------------------------------------------------------------

pub async fn list_teamwork_runs_for_session(
    db: &Db,
    session_id: String,
) -> Result<Vec<TeamworkRun>, String> {
    query_as::<_, TeamworkRun>(
        "SELECT * FROM teamwork_runs WHERE session_id = ? ORDER BY created_at DESC",
    )
    .bind(&session_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_teamwork_run(db: &Db, run_id: &str) -> Result<TeamworkRun, String> {
    query_as::<_, TeamworkRun>("SELECT * FROM teamwork_runs WHERE id = ?")
        .bind(run_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

async fn list_teamwork_tasks_raw(db: &Db, run_id: &str) -> Result<Vec<TeamworkTask>, String> {
    query_as::<_, TeamworkTask>(
        "SELECT * FROM teamwork_tasks WHERE run_id = ? ORDER BY position ASC, created_at ASC",
    )
    .bind(run_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

async fn populate_resolved_task_fields_for_run(
    db: &Db,
    run_id: &str,
    tasks: &mut [TeamworkTask],
) {
    if !tasks
        .iter()
        .any(crate::workflows::task_has_template_placeholders)
    {
        return;
    }
    let Ok(run) = get_teamwork_run(db, run_id).await else {
        return;
    };
    let working_dir = engine::resolve_run_working_dir(db, &run).await.ok();
    crate::workflows::populate_resolved_task_fields(&run, tasks, working_dir.as_deref());
}

pub async fn list_teamwork_tasks(db: &Db, run_id: &str) -> Result<Vec<TeamworkTask>, String> {
    let mut tasks = list_teamwork_tasks_raw(db, run_id).await?;
    populate_resolved_task_fields_for_run(db, run_id, &mut tasks).await;
    Ok(tasks)
}

pub async fn get_teamwork_task(db: &Db, task_id: &str) -> Result<TeamworkTask, String> {
    let task = query_as::<_, TeamworkTask>("SELECT * FROM teamwork_tasks WHERE id = ?")
        .bind(task_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    if !crate::workflows::task_has_template_placeholders(&task) {
        return Ok(task);
    }
    let Ok(mut tasks) = list_teamwork_tasks_raw(db, &task.run_id).await else {
        return Ok(task);
    };
    populate_resolved_task_fields_for_run(db, &task.run_id, &mut tasks).await;
    Ok(tasks
        .into_iter()
        .find(|candidate| candidate.id == task.id)
        .unwrap_or(task))
}

pub async fn list_teamwork_notes(db: &Db, run_id: &str) -> Result<Vec<TeamworkNote>, String> {
    query_as::<_, TeamworkNote>(
        "SELECT * FROM teamwork_notes WHERE run_id = ? ORDER BY created_at ASC",
    )
    .bind(run_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

fn extract_loop_task_stats_from_outputs(task: &TeamworkTask) -> Option<TeamworkTaskStats> {
    let raw = task.outputs_json.as_deref()?;
    let val = serde_json::from_str::<Value>(raw).ok()?;
    let tel = val.get("telemetry").and_then(|v| v.as_object())?;
    let get_i64 = |camel: &str, snake: &str| -> i64 {
        tel.get(camel)
            .or_else(|| tel.get(snake))
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
    };
    Some(TeamworkTaskStats {
        task_id: task.id.clone(),
        turns: get_i64("turns", "turns"),
        steps: get_i64("steps", "steps"),
        input_tokens: get_i64("inputTokens", "input_tokens"),
        output_tokens: get_i64("outputTokens", "output_tokens"),
        cached_read_tokens: get_i64("cachedReadTokens", "cached_read_tokens"),
        total_tokens: get_i64("totalTokens", "total_tokens"),
        llm_ms: get_i64("llmMs", "llm_ms"),
        tool_ms: get_i64("toolMs", "tool_ms"),
    })
}

pub async fn get_teamwork_run_stats(
    db: &Db,
    run_id: &str,
) -> Result<TeamworkRunStats, String> {
    let run = get_teamwork_run(db, run_id).await?;
    let tasks = list_teamwork_tasks(db, run_id).await?;

    let mut stats = TeamworkRunStats {
        run_id: run.id.clone(),
        ..Default::default()
    };

    type MetricAggRow = (i64, i64, i64, i64, i64, i64, i64, i64);

    for t in &tasks {
        if t.node_kind == "loop" {
            if let Some(ts) = extract_loop_task_stats_from_outputs(t) {
                stats.total_turns += ts.turns;
                stats.total_steps += ts.steps;
                stats.input_tokens += ts.input_tokens;
                stats.output_tokens += ts.output_tokens;
                stats.cached_read_tokens += ts.cached_read_tokens;
                stats.total_tokens += ts.total_tokens;
                stats.total_llm_ms += ts.llm_ms;
                stats.total_tool_ms += ts.tool_ms;
                stats.by_task.insert(t.id.clone(), ts);
                continue;
            }
        }
        let Some(ref wsid) = t.worker_session_id else {
            if t.node_kind == "check" {
                let tool_ms = t
                    .outputs_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|v| {
                        v.get("duration_ms")
                            .or_else(|| v.get("durationMs"))
                            .and_then(|n| n.as_i64())
                    })
                    .unwrap_or(0);
                let ts = TeamworkTaskStats {
                    task_id: t.id.clone(),
                    turns: 0,
                    steps: 0,
                    input_tokens: 0,
                    output_tokens: 0,
                    cached_read_tokens: 0,
                    total_tokens: 0,
                    llm_ms: 0,
                    tool_ms,
                };
                stats.total_tool_ms += ts.tool_ms;
                stats.by_task.insert(t.id.clone(), ts);
            }
            continue;
        };
        let row: MetricAggRow = query_as(
            "SELECT COUNT(*), COALESCE(SUM(steps),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_read_tokens),0), COALESCE(SUM(total_tokens),0), COALESCE(SUM(llm_ms),0), COALESCE(SUM(tool_ms),0) FROM session_turn_metrics WHERE session_id = ?",
        )
        .bind(wsid)
        .fetch_one(db)
        .await
        .unwrap_or((0, 0, 0, 0, 0, 0, 0, 0));

        let ts = TeamworkTaskStats {
            task_id: t.id.clone(),
            turns: row.0,
            steps: row.1,
            input_tokens: row.2,
            output_tokens: row.3,
            cached_read_tokens: row.4,
            total_tokens: row.5,
            llm_ms: row.6,
            tool_ms: row.7,
        };
        stats.total_turns += ts.turns;
        stats.total_steps += ts.steps;
        stats.input_tokens += ts.input_tokens;
        stats.output_tokens += ts.output_tokens;
        stats.cached_read_tokens += ts.cached_read_tokens;
        stats.total_tokens += ts.total_tokens;
        stats.total_llm_ms += ts.llm_ms;
        stats.total_tool_ms += ts.tool_ms;
        stats.by_task.insert(t.id.clone(), ts);
    }

    let parent_row: MetricAggRow = query_as(
        "SELECT COUNT(*), COALESCE(SUM(steps),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_read_tokens),0), COALESCE(SUM(total_tokens),0), COALESCE(SUM(llm_ms),0), COALESCE(SUM(tool_ms),0) FROM session_turn_metrics WHERE session_id = ? AND created_at >= ?",
    )
    .bind(&run.session_id)
    .bind(&run.created_at)
    .fetch_one(db)
    .await
    .unwrap_or((0, 0, 0, 0, 0, 0, 0, 0));

    stats.total_turns += parent_row.0;
    stats.total_steps += parent_row.1;
    stats.input_tokens += parent_row.2;
    stats.output_tokens += parent_row.3;
    stats.cached_read_tokens += parent_row.4;
    stats.total_tokens += parent_row.5;
    stats.total_llm_ms += parent_row.6;
    stats.total_tool_ms += parent_row.7;
    stats.planner_tokens = parent_row.5;

    Ok(stats)
}

fn should_ignore_artifact_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules" | "__pycache__" | "target" | "dist" | "build" | "venv" | "env" | "vendor"
    )
}

fn should_ignore_artifact_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with('.') {
        return true;
    }
    if matches!(
        lower.as_str(),
        "thumbs.db"
            | "desktop.ini"
            | "package-lock.json"
            | "yarn.lock"
            | "pnpm-lock.yaml"
            | "cargo.lock"
    ) {
        return true;
    }
    lower.ends_with("-shm")
        || lower.ends_with("-wal")
        || lower.ends_with("-journal")
        || lower.ends_with(".tmp")
        || lower.ends_with(".temp")
        || lower.ends_with(".bak")
        || lower.ends_with(".swp")
        || lower.ends_with(".swo")
        || lower.ends_with(".pyc")
        || lower.ends_with(".pyo")
        || lower.ends_with(".lock")
}

fn collect_artifacts_in_dir(
    root: &std::path::Path,
    dir: &std::path::Path,
    depth: usize,
    out: &mut Vec<TeamworkArtifactFile>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().to_string();
        if meta.is_dir() {
            if should_ignore_artifact_dir(&file_name) {
                continue;
            }
            collect_artifacts_in_dir(root, &path, depth + 1, out);
        } else if meta.is_file() {
            if should_ignore_artifact_file(&file_name) {
                continue;
            }
            let name = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(TeamworkArtifactFile {
                name,
                path: path.to_string_lossy().to_string(),
                size_bytes: meta.len(),
            });
        }
    }
}

pub fn list_teamwork_run_artifacts(run_id: &str) -> Vec<TeamworkArtifactFile> {
    let dir = engine::teamwork_run_artifacts_dir(run_id);
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    collect_artifacts_in_dir(&dir, &dir, 0, &mut out);
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

pub async fn get_teamwork_run_snapshot(
    db: &Db,
    run_id: String,
) -> Result<TeamworkRunSnapshot, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    let mut tasks = list_teamwork_tasks(db, &run_id).await?;
    let _ = engine::reconcile_run_worktree_merge_status(db, None, &run, &mut tasks).await;
    let notes = list_teamwork_notes(db, &run_id).await?;
    let stats = get_teamwork_run_stats(db, &run_id).await?;
    let artifacts = list_teamwork_run_artifacts(&run_id);
    Ok(TeamworkRunSnapshot {
        run,
        tasks,
        notes,
        stats,
        artifacts,
    })
}

pub async fn upsert_teamwork_tasks(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: String,
    tasks: Vec<UpsertTeamworkTaskInput>,
) -> Result<Vec<TeamworkTask>, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let max_retries = normalize_max_retries(cfg.max_retries);

    let existing = list_teamwork_tasks(db, &run_id).await?;
    let mut by_key: HashMap<String, TeamworkTask> = existing
        .into_iter()
        .map(|t| (t.task_key.clone(), t))
        .collect();

    // Build combined set for DAG validation (existing + incoming overrides)
    let mut combined: Vec<UpsertTeamworkTaskInput> = Vec::new();
    let incoming_keys: HashSet<String> = tasks.iter().map(|t| t.task_key.trim().to_string()).collect();
    for (k, ex) in &by_key {
        if !incoming_keys.contains(k) {
            let deps: Vec<String> = serde_json::from_str(&ex.depends_on_json).unwrap_or_default();
            combined.push(UpsertTeamworkTaskInput {
                task_key: ex.task_key.clone(),
                title: ex.title.clone(),
                description: ex.description.clone(),
                acceptance_criteria: ex.acceptance_criteria.clone(),
                assigned_role: ex.assigned_role.clone(),
                agent_connection_id: ex.agent_connection_id.clone(),
                depends_on: deps,
                use_worktree: ex.use_worktree,
            });
        }
    }
    combined.extend(tasks.clone());
    validate_task_dag(&combined)?;

    let mut next_pos = by_key.values().map(|t| t.position).max().unwrap_or(-1) + 1;
    let now = Utc::now();

    for input in tasks {
        let key = input.task_key.trim().to_string();
        let deps_json = serde_json::to_string(&input.depends_on).map_err(|e| e.to_string())?;
        let role = if input.assigned_role.trim().is_empty() {
            "implementer".to_string()
        } else {
            input.assigned_role.trim().to_lowercase()
        };

        if let Some(ex) = by_key.remove(&key) {
            query(
                "UPDATE teamwork_tasks SET title = ?, description = ?, acceptance_criteria = ?, assigned_role = ?, agent_connection_id = ?, depends_on_json = ?, use_worktree = ?, updated_at = ? WHERE id = ?",
            )
            .bind(input.title.trim())
            .bind(&input.description)
            .bind(&input.acceptance_criteria)
            .bind(&role)
            .bind(&input.agent_connection_id)
            .bind(&deps_json)
            .bind(input.use_worktree)
            .bind(&now)
            .bind(&ex.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            if let Ok(updated) = get_teamwork_task(db, &ex.id).await {
                emit_task_updated(sink, &updated);
            }
        } else {
            let id = Uuid::new_v4().to_string();
            let pos = next_pos;
            next_pos += 1;
            query(
                "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, agent_connection_id, depends_on_json, status, use_worktree, max_retries, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(&run_id)
            .bind(&key)
            .bind(input.title.trim())
            .bind(&input.description)
            .bind(&input.acceptance_criteria)
            .bind(&role)
            .bind(&input.agent_connection_id)
            .bind(&deps_json)
            .bind(input.use_worktree)
            .bind(max_retries)
            .bind(pos)
            .bind(&now)
            .bind(&now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            if let Ok(created) = get_teamwork_task(db, &id).await {
                emit_task_updated(sink, &created);
            }
        }
    }

    list_teamwork_tasks(db, &run_id).await
}

pub async fn update_teamwork_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: String,
    patch: UpdateTeamworkTaskPatch,
) -> Result<TeamworkTask, String> {
    let existing = get_teamwork_task(db, &task_id).await?;
    let title = patch.title.unwrap_or(existing.title);
    let description = patch.description.unwrap_or(existing.description);
    let acceptance_criteria = patch
        .acceptance_criteria
        .unwrap_or(existing.acceptance_criteria);
    let assigned_role = patch
        .assigned_role
        .map(|r| r.trim().to_lowercase())
        .unwrap_or(existing.assigned_role);
    let agent_connection_id = patch
        .agent_connection_id
        .unwrap_or(existing.agent_connection_id);
    let config_options_json = match patch.config_options {
        Some(opts) => serde_json::to_string(&opts).unwrap_or_else(|_| "{}".to_string()),
        None => existing.config_options_json,
    };
    let use_worktree = patch.use_worktree.unwrap_or(existing.use_worktree);
    let target_node_id = match patch.target_node_id {
        Some(opt) => opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        None => existing.target_node_id,
    };
    let node_config_json = if let Some(overrides) = patch.role_overrides.as_ref() {
        if existing.node_kind != "loop" {
            return Err(format!(
                "Role overrides are only supported for loop tasks (task '{}' has node_kind '{}').",
                existing.task_key, existing.node_kind
            ));
        }
        Some(
            apply_loop_role_overrides(db, existing.node_config_json.as_deref(), overrides).await?,
        )
    } else {
        existing.node_config_json.clone()
    };

    let deps_json = match patch.depends_on {
        Some(deps) => {
            // Validate DAG with updated dependencies
            let all = list_teamwork_tasks(db, &existing.run_id).await?;
            let mut inputs: Vec<UpsertTeamworkTaskInput> = Vec::with_capacity(all.len());
            for t in all {
                let d = if t.id == task_id {
                    deps.clone()
                } else {
                    serde_json::from_str(&t.depends_on_json).unwrap_or_default()
                };
                inputs.push(UpsertTeamworkTaskInput {
                    task_key: t.task_key,
                    title: t.title,
                    description: t.description,
                    acceptance_criteria: t.acceptance_criteria,
                    assigned_role: t.assigned_role,
                    agent_connection_id: t.agent_connection_id,
                    depends_on: d,
                    use_worktree: t.use_worktree,
                });
            }
            validate_task_dag(&inputs)?;
            serde_json::to_string(&deps).map_err(|e| e.to_string())?
        }
        None => existing.depends_on_json,
    };

    let now = Utc::now();
    query(
        "UPDATE teamwork_tasks SET title = ?, description = ?, acceptance_criteria = ?, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, depends_on_json = ?, use_worktree = ?, target_node_id = ?, node_config_json = ?, updated_at = ? WHERE id = ?",
    )
    .bind(title.trim())
    .bind(&description)
    .bind(&acceptance_criteria)
    .bind(&assigned_role)
    .bind(&agent_connection_id)
    .bind(&config_options_json)
    .bind(&deps_json)
    .bind(use_worktree)
    .bind(&target_node_id)
    .bind(&node_config_json)
    .bind(&now)
    .bind(&task_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = get_teamwork_task(db, &task_id).await?;
    emit_task_updated(sink, &updated);
    Ok(updated)
}

pub async fn delete_teamwork_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: String,
) -> Result<(), String> {
    let task = get_teamwork_task(db, &task_id).await?;
    if let Some(ref wsid) = task.worker_session_id {
        if let Ok(sess) = crate::service::get_session(db, wsid.clone()).await {
            if let Some(wt_path) = sess
                .worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            {
                let branch = task
                    .worktree_branch
                    .clone()
                    .or(sess.worktree_branch.clone());
                let repo_dir = match get_teamwork_run(db, &task.run_id).await {
                    Ok(run) => engine::resolve_run_working_dir(db, &run).await.ok(),
                    Err(_) => None,
                }
                .or_else(|| crate::worktree::resolve_main_repo_root_from_worktree(&wt_path));
                if let Some(repo) = repo_dir {
                    let wt_clone = wt_path.clone();
                    let br_clone = branch.clone();
                    let outcome = tokio::task::spawn_blocking(move || {
                        crate::worktree::cleanup_worktree_if_safe(
                            &repo,
                            &wt_clone,
                            br_clone.as_deref(),
                            true,
                            true,
                        )
                    })
                    .await
                    .ok()
                    .and_then(Result::ok);
                    if matches!(
                        outcome,
                        Some(
                            crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                                | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
                        )
                    ) {
                        let now = Utc::now();
                        let _ = query(
                            "UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&now)
                        .bind(wsid)
                        .execute(db)
                        .await;
                    }
                }
            }
        }
    }

    query("DELETE FROM teamwork_tasks WHERE id = ?")
        .bind(&task_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    // Remove deleted task_key from any downstream depends_on_json
    let remaining = list_teamwork_tasks(db, &task.run_id).await?;
    let now = Utc::now();
    for other in remaining {
        let mut deps: Vec<String> =
            serde_json::from_str(&other.depends_on_json).unwrap_or_default();
        let orig_len = deps.len();
        deps.retain(|k| k != &task.task_key);
        if deps.len() != orig_len {
            let deps_json = serde_json::to_string(&deps).map_err(|e| e.to_string())?;
            query("UPDATE teamwork_tasks SET depends_on_json = ?, updated_at = ? WHERE id = ?")
                .bind(&deps_json)
                .bind(&now)
                .bind(&other.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            if let Ok(updated) = get_teamwork_task(db, &other.id).await {
                emit_task_updated(sink, &updated);
            }
        }
    }

    Ok(())
}

pub async fn add_teamwork_note(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: String,
    task_id: Option<String>,
    author_role: String,
    author_label: String,
    kind: String,
    content: String,
) -> Result<TeamworkNote, String> {
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() {
        return Err("Note content cannot be empty".to_string());
    }
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_notes (id, run_id, task_id, author_role, author_label, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&run_id)
    .bind(&task_id)
    .bind(&author_role)
    .bind(&author_label)
    .bind(&kind)
    .bind(&trimmed)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let note = query_as::<_, TeamworkNote>("SELECT * FROM teamwork_notes WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    emit_note_added(sink, &note);
    Ok(note)
}
