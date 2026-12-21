pub mod engine;
pub mod executor;
pub mod mcp;

use std::collections::{HashMap, HashSet};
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum TeamWorkflowMode {
    #[default]
    Dynamic,
    Direct,
    PlannerHydrated,
}

impl TeamWorkflowMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            TeamWorkflowMode::Dynamic => "dynamic",
            TeamWorkflowMode::Direct => "direct",
            TeamWorkflowMode::PlannerHydrated => "planner_hydrated",
        }
    }

    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "direct" => TeamWorkflowMode::Direct,
            "planner_hydrated" | "planner-hydrated" | "plannerhydrated" => {
                TeamWorkflowMode::PlannerHydrated
            }
            _ => TeamWorkflowMode::Dynamic,
        }
    }
}

fn default_workflow_mode_str() -> String {
    TeamWorkflowMode::Dynamic.as_str().to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkflowPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkflowNode {
    pub node_key: String,
    pub role: String,
    pub title: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub acceptance_criteria: String,
    #[serde(default)]
    pub use_worktree: bool,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub config_options: HashMap<String, String>,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub rework_target_node_key: Option<String>,
    #[serde(default)]
    pub position: Option<TeamWorkflowPosition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkflowEdge {
    #[serde(default)]
    pub id: String,
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkflowDefinition {
    #[serde(default)]
    pub nodes: Vec<TeamWorkflowNode>,
    #[serde(default)]
    pub edges: Vec<TeamWorkflowEdge>,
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
    pub is_default: bool,
    #[serde(default = "default_workflow_mode_str")]
    pub workflow_mode: String,
    #[serde(default)]
    pub workflow_json: Option<String>,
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
    #[serde(default)]
    pub auto_roles: bool,
    #[serde(default)]
    pub inherited_config_options: HashMap<String, String>,
    #[serde(default)]
    pub workflow_mode: TeamWorkflowMode,
    #[serde(default)]
    pub workflow: Option<TeamWorkflowDefinition>,
}

impl Default for TeamworkRunConfig {
    fn default() -> Self {
        Self {
            roles: Vec::new(),
            max_parallel_workers: default_max_parallel(),
            max_retries: default_max_retries(),
            auto_run_plan: false,
            auto_approve_workers: default_auto_approve_workers(),
            auto_roles: false,
            inherited_config_options: HashMap::new(),
            workflow_mode: TeamWorkflowMode::Dynamic,
            workflow: None,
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
    #[serde(default)]
    pub rework_target_task_key: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

fn default_empty_json_object() -> String {
    "{}".to_string()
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
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub workflow_mode: TeamWorkflowMode,
    #[serde(default)]
    pub workflow: Option<TeamWorkflowDefinition>,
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
    #[serde(default)]
    pub workflow_mode: TeamWorkflowMode,
    #[serde(default)]
    pub workflow: Option<TeamWorkflowDefinition>,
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
    pub auto_roles: bool,
    #[serde(default)]
    pub inherited_config_options: Option<HashMap<String, String>>,
    #[serde(default)]
    pub workflow_mode: Option<TeamWorkflowMode>,
    #[serde(default)]
    pub workflow: Option<TeamWorkflowDefinition>,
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
    #[serde(default)]
    pub rework_target_task_key: Option<String>,
}

fn default_role() -> String {
    "implementer".to_string()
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
    #[serde(default)]
    pub rework_target_task_key: Option<Option<String>>,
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
            config_options: HashMap::new(),
            instructions: "Decompose the goal into a clear, minimal DAG of tasks with explicit dependencies, acceptance criteria, and role assignments. Set use_worktree=true only for parallel tasks that would otherwise edit overlapping files.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "implementer".to_string(),
            label: "Implementer".to_string(),
            agent_connection_id: default_agent_id.clone(),
            config_options: HashMap::new(),
            instructions: "Implement the assigned task cleanly, following existing codebase patterns and adding tests for new behavior.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "tester".to_string(),
            label: "Tester".to_string(),
            agent_connection_id: default_agent_id.clone(),
            config_options: HashMap::new(),
            instructions: "Run tests, typechecks, and verification commands against the implementation. Report needs_rework with concrete failure details if anything fails.".to_string(),
            enabled: true,
            target_node_id: None,
        },
        TeamRoleConfig {
            role: "reviewer".to_string(),
            label: "Reviewer".to_string(),
            agent_connection_id: default_agent_id,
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

pub fn workflow_node_depends_on(workflow: &TeamWorkflowDefinition, node_key: &str) -> Vec<String> {
    let target = node_key.trim();
    let mut deps = Vec::new();
    let mut seen = HashSet::new();
    for edge in &workflow.edges {
        if edge.target.trim() == target {
            let src = edge.source.trim();
            if !src.is_empty() && seen.insert(src.to_string()) {
                deps.push(src.to_string());
            }
        }
    }
    deps
}

pub fn interpolate_workflow_text(template: &str, goal: &str, auto_append_goal: bool) -> String {
    let trimmed = template.trim();
    if trimmed.contains("{{goal}}") {
        trimmed.replace("{{goal}}", goal)
    } else if trimmed.is_empty() {
        if auto_append_goal {
            goal.to_string()
        } else {
            String::new()
        }
    } else if auto_append_goal {
        format!("{}\n\nGoal:\n{}", trimmed, goal)
    } else {
        trimmed.to_string()
    }
}

pub fn validate_workflow_definition(
    workflow: &TeamWorkflowDefinition,
    roles: &[TeamRoleConfig],
) -> Result<(), String> {
    if workflow.nodes.is_empty() {
        return Err("Workflow must contain at least one step node".to_string());
    }

    let mut node_keys: HashSet<String> = HashSet::new();
    for node in &workflow.nodes {
        let key = node.node_key.trim().to_string();
        if key.is_empty() {
            return Err("Workflow nodeKey cannot be empty".to_string());
        }
        if !node_keys.insert(key.clone()) {
            return Err(format!("Duplicate workflow nodeKey '{}'", key));
        }

        let role_key = node.role.trim();
        if role_key.is_empty() {
            return Err(format!("Workflow node '{}' must specify a role", key));
        }
        if !roles.is_empty()
            && !roles
                .iter()
                .any(|r| r.role.eq_ignore_ascii_case(role_key))
        {
            return Err(format!(
                "Workflow node '{}' references unknown role '{}'",
                key, role_key
            ));
        }
    }

    let mut forward: HashMap<String, Vec<String>> = HashMap::new();
    for edge in &workflow.edges {
        let source = edge.source.trim().to_string();
        let target = edge.target.trim().to_string();
        if source.is_empty() || !node_keys.contains(&source) {
            return Err(format!(
                "Workflow edge references unknown source node '{}'",
                source
            ));
        }
        if target.is_empty() || !node_keys.contains(&target) {
            return Err(format!(
                "Workflow edge references unknown target node '{}'",
                target
            ));
        }
        if source == target {
            return Err(format!(
                "Workflow node '{}' cannot connect to itself",
                source
            ));
        }
        forward.entry(source).or_default().push(target);
    }

    // 3-color DFS cycle detection on forward edges
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Color {
        White,
        Gray,
        Black,
    }
    let mut color: HashMap<String, Color> = node_keys
        .iter()
        .map(|k| (k.clone(), Color::White))
        .collect();

    fn dfs_wf(
        node: &str,
        adj: &HashMap<String, Vec<String>>,
        color: &mut HashMap<String, Color>,
    ) -> Result<(), String> {
        color.insert(node.to_string(), Color::Gray);
        if let Some(nexts) = adj.get(node) {
            for next in nexts {
                match color.get(next).copied().unwrap_or(Color::White) {
                    Color::Gray => {
                        return Err(format!(
                            "Workflow dependency cycle detected involving '{}' and '{}'",
                            node, next
                        ));
                    }
                    Color::White => dfs_wf(next, adj, color)?,
                    Color::Black => {}
                }
            }
        }
        color.insert(node.to_string(), Color::Black);
        Ok(())
    }

    for k in &node_keys {
        if color.get(k).copied() == Some(Color::White) {
            dfs_wf(k, &forward, &mut color)?;
        }
    }

    // Validate reworkTargetNodeKey on every node
    for node in &workflow.nodes {
        let key = node.node_key.trim();
        if let Some(ref raw_target) = node.rework_target_node_key {
            let rt = raw_target.trim();
            if rt.is_empty() {
                continue;
            }
            if !node_keys.contains(rt) {
                return Err(format!(
                    "Workflow node '{}' has unknown reworkTargetNodeKey '{}'",
                    key, rt
                ));
            }
            if rt == key {
                return Err(format!(
                    "Workflow node '{}' cannot set itself as reworkTargetNodeKey",
                    key
                ));
            }
            // Prevent routing rework to a downstream node (which would deadlock)
            let mut visited: HashSet<String> = HashSet::new();
            let mut stack: Vec<String> = vec![key.to_string()];
            while let Some(cur) = stack.pop() {
                if let Some(nexts) = forward.get(&cur) {
                    for n in nexts {
                        if n == rt {
                            return Err(format!(
                                "Workflow node '{}' cannot set downstream node '{}' as reworkTargetNodeKey",
                                key, rt
                            ));
                        }
                        if visited.insert(n.clone()) {
                            stack.push(n.clone());
                        }
                    }
                }
            }
        }
    }

    Ok(())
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
            config_options: HashMap::new(),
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
            let existing = cfg.roles.iter().find(|r| r.role == key);
            next_roles.push(TeamRoleConfig {
                role: key,
                label,
                agent_connection_id: existing
                    .and_then(|r| r.agent_connection_id.clone())
                    .or_else(|| default_agent_id.clone()),
                config_options: existing
                    .filter(|r| !r.config_options.is_empty())
                    .map(|r| r.config_options.clone())
                    .unwrap_or_else(|| inherited_opts.clone()),
                instructions,
                enabled: true,
                target_node_id: existing.and_then(|r| r.target_node_id.clone()),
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

    let session_agent_id = crate::service::get_session(db, run.session_id.clone())
        .await
        .ok()
        .and_then(|s| s.agent_connection_id)
        .or_else(|| {
            cfg.roles
                .iter()
                .find(|r| r.role == "planner")
                .and_then(|r| r.agent_connection_id.clone())
        });

    let changed = merge_auto_generated_roles(
        &mut cfg,
        incoming_roles,
        task_assigned_roles,
        session_agent_id,
    );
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
            let workflow_summary = match &cfg.workflow {
                Some(wf) if !wf.nodes.is_empty() => {
                    let node_lines = wf
                        .nodes
                        .iter()
                        .map(|n| {
                            let rw = n
                                .rework_target_node_key
                                .as_deref()
                                .filter(|s| !s.trim().is_empty())
                                .map(|k| format!(", reworkTarget={}", k))
                                .unwrap_or_default();
                            format!("  - {} [{}] \"{}\"{}", n.node_key, n.role, n.title, rw)
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    let edge_lines = wf
                        .edges
                        .iter()
                        .map(|e| format!("{} -> {}", e.source, e.target))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(
                        "- Workflow mode: `{}`\n- Workflow steps:\n{}\n- Workflow edges: {}\n",
                        cfg.workflow_mode.as_str(),
                        node_lines,
                        if edge_lines.is_empty() {
                            "(none)".to_string()
                        } else {
                            edge_lines
                        }
                    )
                }
                _ => format!("- Workflow mode: `{}`\n", cfg.workflow_mode.as_str()),
            };
            format!(
                "\nCurrent team configuration:\n{preset_line}- Guardrails: maxParallelWorkers={}, maxRetries={}, autoRunPlan={}, autoApproveWorkers={}\n{workflow_summary}- Roles:\n{}\n\nEditing guidance:\n- If the user is asking to update, tweak, or extend this existing team (e.g. add/modify/remove a role or refine instructions), preserve existing `role` keys, unchanged roles, and guardrails unless the user asked to change them.\n- If the user describes a completely new or unrelated workflow, design a fresh team.\n",
                cfg.max_parallel_workers,
                cfg.max_retries,
                cfg.auto_run_plan,
                cfg.auto_approve_workers,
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
5. Choose `workflowMode` and an optional starter `workflow` DAG:
   - `workflowMode`: `"dynamic"` (default — planner creates tasks freely per run), `"planner_hydrated"` (fixed stage DAG whose step descriptions are hydrated by the planner per goal), or `"direct"` (fixed step-by-step DAG run directly without a planner).
   - `workflow` (optional, recommended when `workflowMode` is `"direct"` or `"planner_hydrated"`, or as a starter pipeline): object with `nodes` (`nodeKey` like `S1`, `S2`, `role` matching a worker role key, `title`, `instructions`, `acceptanceCriteria`, `useWorktree`, optional `reworkTargetNodeKey` pointing to an upstream node, `position: {{ "x": ..., "y": ... }}`) and `edges` (`id`, `source`, `target`).

IMPORTANT: Do NOT invoke any tools, read files, or modify files. Reply ONLY with a single fenced ```json``` code block matching this exact schema:
```json
{{
  "name": "Short Preset Name",
  "description": "One-sentence summary of this pipeline",
  "maxParallelWorkers": 3,
  "maxRetries": 10,
  "autoRunPlan": false,
  "autoApproveWorkers": true,
  "workflowMode": "dynamic",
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
  ],
  "workflow": {{
    "nodes": [
      {{
        "nodeKey": "S1",
        "role": "implementer",
        "title": "Implement feature",
        "instructions": "Implement {{{{goal}}}} cleanly.",
        "acceptanceCriteria": "Builds and passes tests.",
        "useWorktree": false,
        "reworkTargetNodeKey": null,
        "position": {{ "x": 120, "y": 100 }}
      }}
    ],
    "edges": []
  }}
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

    let mut workflow_mode = value_str(&root, &["workflowMode", "workflow_mode"])
        .map(TeamWorkflowMode::from_str_lossy)
        .unwrap_or(TeamWorkflowMode::Dynamic);

    let workflow = root
        .get("workflow")
        .filter(|v| !v.is_null())
        .and_then(|wf_val| serde_json::from_value::<TeamWorkflowDefinition>(wf_val.clone()).ok())
        .and_then(|mut wf| {
            // Normalize edge IDs and node positions if missing
            for (idx, node) in wf.nodes.iter_mut().enumerate() {
                node.node_key = node.node_key.trim().to_string();
                let sanitized_role = sanitize_role_key(&node.role);
                if !sanitized_role.is_empty() {
                    node.role = sanitized_role;
                }
                if node.position.is_none() {
                    node.position = Some(TeamWorkflowPosition {
                        x: 120.0 + (idx as f64) * 260.0,
                        y: 120.0,
                    });
                }
            }
            for edge in &mut wf.edges {
                edge.source = edge.source.trim().to_string();
                edge.target = edge.target.trim().to_string();
                if edge.id.trim().is_empty() {
                    edge.id = format!("e-{}-{}", edge.source, edge.target);
                }
            }
            if validate_workflow_definition(&wf, &roles).is_ok() {
                Some(wf)
            } else {
                None
            }
        });

    if workflow.is_none() && workflow_mode != TeamWorkflowMode::Dynamic {
        workflow_mode = TeamWorkflowMode::Dynamic;
    }

    Ok(GeneratedTeamPreset {
        name,
        description,
        roles,
        max_parallel_workers,
        max_retries,
        auto_run_plan,
        auto_approve_workers,
        workflow_mode,
        workflow,
    })
}

// ---------------------------------------------------------------------------
// Event helpers
// ---------------------------------------------------------------------------

pub fn emit_run_updated(sink: Option<&Arc<dyn EventSink>>, run: &TeamworkRun) {
    if let Some(s) = sink {
        s.emit("teamwork:run_updated", json!(run));
    }
}

pub fn emit_task_updated(sink: Option<&Arc<dyn EventSink>>, task: &TeamworkTask) {
    if let Some(s) = sink {
        s.emit("teamwork:task_updated", json!(task));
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

fn validate_and_serialize_preset_workflow(
    workflow_mode: TeamWorkflowMode,
    workflow: &Option<TeamWorkflowDefinition>,
    roles: &[TeamRoleConfig],
) -> Result<Option<String>, String> {
    match workflow {
        Some(wf) => {
            if wf.nodes.is_empty() && workflow_mode == TeamWorkflowMode::Dynamic {
                return Ok(None);
            }
            validate_workflow_definition(wf, roles)?;
            let json = serde_json::to_string(wf).map_err(|e| e.to_string())?;
            Ok(Some(json))
        }
        None => Ok(None),
    }
}

pub async fn create_team_preset(db: &Db, input: TeamPresetInput) -> Result<TeamPreset, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Preset name cannot be empty".to_string());
    }
    let workflow_json =
        validate_and_serialize_preset_workflow(input.workflow_mode, &input.workflow, &input.roles)?;
    let workflow_mode_str = input.workflow_mode.as_str();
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
        "INSERT INTO team_presets (id, name, description, project_id, roles_json, max_parallel_workers, max_retries, auto_run_plan, auto_approve_workers, is_default, workflow_mode, workflow_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    .bind(input.is_default)
    .bind(workflow_mode_str)
    .bind(&workflow_json)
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
    let workflow_json =
        validate_and_serialize_preset_workflow(input.workflow_mode, &input.workflow, &input.roles)?;
    let workflow_mode_str = input.workflow_mode.as_str();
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
        "UPDATE team_presets SET name = ?, description = ?, project_id = ?, roles_json = ?, max_parallel_workers = ?, max_retries = ?, auto_run_plan = ?, auto_approve_workers = ?, is_default = ?, workflow_mode = ?, workflow_json = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&name)
    .bind(&input.description)
    .bind(&input.project_id)
    .bind(&roles_json)
    .bind(max_parallel)
    .bind(max_retries)
    .bind(input.auto_run_plan)
    .bind(input.auto_approve_workers)
    .bind(input.is_default)
    .bind(workflow_mode_str)
    .bind(&workflow_json)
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

pub async fn list_teamwork_tasks(db: &Db, run_id: &str) -> Result<Vec<TeamworkTask>, String> {
    query_as::<_, TeamworkTask>(
        "SELECT * FROM teamwork_tasks WHERE run_id = ? ORDER BY position ASC, created_at ASC",
    )
    .bind(run_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_teamwork_task(db: &Db, task_id: &str) -> Result<TeamworkTask, String> {
    query_as::<_, TeamworkTask>("SELECT * FROM teamwork_tasks WHERE id = ?")
        .bind(task_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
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
        let Some(ref wsid) = t.worker_session_id else {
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
    let tasks = list_teamwork_tasks(db, &run_id).await?;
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
    mut tasks: Vec<UpsertTeamworkTaskInput>,
) -> Result<Vec<TeamworkTask>, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let max_retries = normalize_max_retries(cfg.max_retries);

    let existing = list_teamwork_tasks(db, &run_id).await?;
    let mut by_key: HashMap<String, TeamworkTask> = existing
        .into_iter()
        .map(|t| (t.task_key.clone(), t))
        .collect();

    // Enforce locked DAG topology in planner_hydrated mode
    let mut hydrated_step_extras: HashMap<String, (String, Option<String>)> = HashMap::new();
    if cfg.workflow_mode == TeamWorkflowMode::PlannerHydrated {
        if let Some(ref wf) = cfg.workflow {
            let node_by_key: HashMap<String, &TeamWorkflowNode> = wf
                .nodes
                .iter()
                .map(|n| (n.node_key.trim().to_string(), n))
                .collect();

            let mut incoming_keys_set: HashSet<String> = HashSet::new();
            for t in &mut tasks {
                let key = t.task_key.trim().to_string();
                let Some(node) = node_by_key.get(&key) else {
                    let allowed: Vec<&str> =
                        wf.nodes.iter().map(|n| n.node_key.trim()).collect();
                    return Err(format!(
                        "Planner-hydrated workflow does not allow unknown task key '{}'. Allowed keys: {}",
                        key,
                        allowed.join(", ")
                    ));
                };
                incoming_keys_set.insert(key.clone());

                let role_key = node.role.trim().to_lowercase();
                let role_cfg = cfg
                    .roles
                    .iter()
                    .find(|r| r.role.eq_ignore_ascii_case(&role_key));

                // Preserve locked topology fields from workflow definition
                t.task_key = key.clone();
                t.assigned_role = role_key;
                t.depends_on = workflow_node_depends_on(wf, &key);
                t.use_worktree = node.use_worktree;
                t.rework_target_task_key = node
                    .rework_target_node_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                t.agent_connection_id = node
                    .agent_connection_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        role_cfg
                            .and_then(|r| r.agent_connection_id.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .or_else(|| t.agent_connection_id.clone());

                if t.title.trim().is_empty() {
                    let fallback_title =
                        interpolate_workflow_text(&node.title, &run.goal_prompt, false);
                    t.title = if fallback_title.is_empty() {
                        key.clone()
                    } else {
                        fallback_title
                    };
                }
                if t.description.trim().is_empty() {
                    t.description =
                        interpolate_workflow_text(&node.instructions, &run.goal_prompt, true);
                }
                if t.acceptance_criteria.trim().is_empty() {
                    t.acceptance_criteria =
                        interpolate_workflow_text(&node.acceptance_criteria, &run.goal_prompt, false);
                }

                // Merge role defaults + per-step config_options & target_node_id
                let mut merged_opts = role_cfg
                    .map(|r| r.config_options.clone())
                    .unwrap_or_default();
                for (k, v) in &node.config_options {
                    if !v.trim().is_empty() {
                        merged_opts.insert(k.clone(), v.clone());
                    }
                }
                let opts_json =
                    serde_json::to_string(&merged_opts).unwrap_or_else(|_| "{}".to_string());
                let target_node_id = node
                    .target_node_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        role_cfg
                            .and_then(|r| r.target_node_id.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    });
                hydrated_step_extras.insert(key, (opts_json, target_node_id));
            }

            if by_key.is_empty() {
                let missing: Vec<&str> = wf
                    .nodes
                    .iter()
                    .map(|n| n.node_key.trim())
                    .filter(|k| !incoming_keys_set.contains(*k))
                    .collect();
                if !missing.is_empty() {
                    return Err(format!(
                        "Planner-hydrated workflow is missing required step(s): {}",
                        missing.join(", ")
                    ));
                }
            }
        }
    }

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
                rework_target_task_key: ex.rework_target_task_key.clone(),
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
        let rework_target = input
            .rework_target_task_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let extra = hydrated_step_extras.get(&key);

        if let Some(ex) = by_key.remove(&key) {
            let config_options_json = extra
                .map(|(opts, _)| opts.clone())
                .unwrap_or_else(|| ex.config_options_json.clone());
            let target_node_id = extra
                .map(|(_, tn)| tn.clone())
                .unwrap_or_else(|| ex.target_node_id.clone());
            let effective_rework_target = rework_target.or(ex.rework_target_task_key);

            query(
                "UPDATE teamwork_tasks SET title = ?, description = ?, acceptance_criteria = ?, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, depends_on_json = ?, use_worktree = ?, target_node_id = ?, rework_target_task_key = ?, updated_at = ? WHERE id = ?",
            )
            .bind(input.title.trim())
            .bind(&input.description)
            .bind(&input.acceptance_criteria)
            .bind(&role)
            .bind(&input.agent_connection_id)
            .bind(&config_options_json)
            .bind(&deps_json)
            .bind(input.use_worktree)
            .bind(&target_node_id)
            .bind(&effective_rework_target)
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
            let config_options_json = extra
                .map(|(opts, _)| opts.clone())
                .unwrap_or_else(|| "{}".to_string());
            let target_node_id = extra.and_then(|(_, tn)| tn.clone());

            query(
                "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, agent_connection_id, config_options_json, depends_on_json, status, use_worktree, max_retries, position, target_node_id, rework_target_task_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(&run_id)
            .bind(&key)
            .bind(input.title.trim())
            .bind(&input.description)
            .bind(&input.acceptance_criteria)
            .bind(&role)
            .bind(&input.agent_connection_id)
            .bind(&config_options_json)
            .bind(&deps_json)
            .bind(input.use_worktree)
            .bind(max_retries)
            .bind(pos)
            .bind(&target_node_id)
            .bind(&rework_target)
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
    let rework_target_task_key = match patch.rework_target_task_key {
        Some(opt) => opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        None => existing.rework_target_task_key,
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
                    rework_target_task_key: t.rework_target_task_key,
                });
            }
            validate_task_dag(&inputs)?;
            serde_json::to_string(&deps).map_err(|e| e.to_string())?
        }
        None => existing.depends_on_json,
    };

    let now = Utc::now();
    query(
        "UPDATE teamwork_tasks SET title = ?, description = ?, acceptance_criteria = ?, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, depends_on_json = ?, use_worktree = ?, target_node_id = ?, rework_target_task_key = ?, updated_at = ? WHERE id = ?",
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
    .bind(&rework_target_task_key)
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
