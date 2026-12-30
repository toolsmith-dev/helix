use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const WORKFLOW_API_VERSION: &str = "helix.workflow/v1";
pub const MAX_WORKFLOW_SLUG_LEN: usize = 64;
pub const MAX_WORKFLOW_FILE_BYTES: u64 = 256 * 1024;
pub const MIN_LOOP_ITERATIONS: u32 = 1;
pub const MAX_LOOP_ITERATIONS: u32 = 10;
pub const DEFAULT_LOOP_ITERATIONS: u32 = 3;

pub fn validate_workflow_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() {
        return Err("Workflow slug cannot be empty".to_string());
    }
    if slug.len() > MAX_WORKFLOW_SLUG_LEN {
        return Err(format!(
            "Workflow slug cannot exceed {} characters",
            MAX_WORKFLOW_SLUG_LEN
        ));
    }
    if slug.starts_with('-') || slug.ends_with('-') {
        return Err("Workflow slug cannot start or end with '-'".to_string());
    }
    if slug.contains("--") {
        return Err("Workflow slug cannot contain consecutive hyphens ('--')".to_string());
    }
    if !slug
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        return Err(
            "Workflow slug must contain only lowercase letters (a-z), digits (0-9), and hyphens ('-')"
                .to_string(),
        );
    }
    Ok(())
}

pub fn is_valid_identifier(ident: &str) -> bool {
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowMode {
    #[default]
    Strict,
    Guided,
}

impl WorkflowMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowMode::Strict => "strict",
            WorkflowMode::Guided => "guided",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowSourceKind {
    Repo,
    Workspace,
    Builtin,
}

impl WorkflowSourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowSourceKind::Repo => "repo",
            WorkflowSourceKind::Workspace => "workspace",
            WorkflowSourceKind::Builtin => "builtin",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowTargetScope {
    Repo,
    Workspace,
}

impl WorkflowTargetScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowTargetScope::Repo => "repo",
            WorkflowTargetScope::Workspace => "workspace",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowFormat {
    #[default]
    #[serde(alias = "yml")]
    Yaml,
    #[serde(alias = "md")]
    Markdown,
}

impl WorkflowFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowFormat::Yaml => "yaml",
            WorkflowFormat::Markdown => "markdown",
        }
    }

    pub fn file_extension(&self) -> &'static str {
        match self {
            WorkflowFormat::Yaml => "yaml",
            WorkflowFormat::Markdown => "md",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTeamDefaults {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_parallel_workers: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_merge_worktrees: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approve_workers: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowInputType {
    String,
    Text,
    Boolean,
    Number,
    Enum,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowInputSpec {
    #[serde(rename = "type")]
    pub input_type: WorkflowInputType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub primary: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowOutputType {
    String,
    Number,
    Boolean,
    Enum,
    Url,
    FilePath,
    StringArray,
    FilePathArray,
    Json,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOutputField {
    #[serde(rename = "type")]
    pub output_type: WorkflowOutputType,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTrigger {
    #[serde(rename = "type")]
    pub trigger_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs_map: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowStepKind {
    Agent,
    Check,
    HumanGate,
    Loop,
}

impl WorkflowStepKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkflowStepKind::Agent => "agent",
            WorkflowStepKind::Check => "check",
            WorkflowStepKind::HumanGate => "human_gate",
            WorkflowStepKind::Loop => "loop",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CheckExpectation {
    #[serde(rename = "exit_0")]
    Exit0,
    #[serde(rename = "exit_nonzero")]
    ExitNonzero,
    #[serde(rename = "output_matches")]
    OutputMatches,
}

impl CheckExpectation {
    pub fn as_str(&self) -> &'static str {
        match self {
            CheckExpectation::Exit0 => "exit_0",
            CheckExpectation::ExitNonzero => "exit_nonzero",
            CheckExpectation::OutputMatches => "output_matches",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckOnFail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanGateAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_to: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanGateActions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approve: Option<HumanGateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework: Option<HumanGateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reject: Option<HumanGateAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LoopExhaustedPolicy {
    #[default]
    HumanGate,
    Fail,
}

impl LoopExhaustedPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            LoopExhaustedPolicy::HumanGate => "human_gate",
            LoopExhaustedPolicy::Fail => "fail",
        }
    }
}

fn default_loop_agent_kind() -> WorkflowStepKind {
    WorkflowStepKind::Agent
}

fn default_loop_check_kind() -> WorkflowStepKind {
    WorkflowStepKind::Check
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopAgentSpec {
    #[serde(default = "default_loop_agent_kind")]
    pub kind: WorkflowStepKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub outputs: BTreeMap<String, WorkflowOutputField>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopCheckSpec {
    #[serde(default = "default_loop_check_kind")]
    pub kind: WorkflowStepKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<CheckExpectation>,
    #[serde(
        default,
        alias = "outputPattern",
        alias = "output_pattern",
        alias = "matchPattern",
        skip_serializing_if = "Option::is_none"
    )]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStep {
    pub id: String,
    pub kind: WorkflowStepKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_criteria: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub outputs: BTreeMap<String, WorkflowOutputField>,
    // Check fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<CheckExpectation>,
    #[serde(
        default,
        alias = "outputPattern",
        alias = "output_pattern",
        alias = "matchPattern",
        skip_serializing_if = "Option::is_none"
    )]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_fail: Option<CheckOnFail>,
    // Human gate fields
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<HumanGateActions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_hours: Option<u32>,
    // Loop fields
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStage {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub steps: Vec<WorkflowStep>,
}

fn default_workflow_version() -> i64 {
    1
}

fn default_workflow_category() -> String {
    "general".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinition {
    pub api_version: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_workflow_version")]
    pub version: i64,
    #[serde(default = "default_workflow_category")]
    pub category: String,
    #[serde(default)]
    pub mode: WorkflowMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<WorkflowTeamDefaults>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<String, WorkflowInputSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub triggers: Vec<WorkflowTrigger>,
    #[serde(default)]
    pub stages: Vec<WorkflowStage>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCounts {
    pub stage_count: usize,
    pub step_count: usize,
    pub agent_count: usize,
    pub check_count: usize,
    pub gate_count: usize,
    pub loop_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStagePreview {
    pub id: String,
    pub name: String,
    pub step_count: usize,
    pub step_kinds: Vec<WorkflowStepKind>,
}

impl WorkflowDefinition {
    pub fn compute_counts(&self) -> WorkflowCounts {
        let mut counts = WorkflowCounts {
            stage_count: self.stages.len(),
            ..Default::default()
        };
        for stage in &self.stages {
            for step in &stage.steps {
                counts.step_count += 1;
                match step.kind {
                    WorkflowStepKind::Agent => counts.agent_count += 1,
                    WorkflowStepKind::Check => counts.check_count += 1,
                    WorkflowStepKind::HumanGate => counts.gate_count += 1,
                    WorkflowStepKind::Loop => counts.loop_count += 1,
                }
            }
        }
        counts
    }

    pub fn stage_previews(&self) -> Vec<WorkflowStagePreview> {
        self.stages
            .iter()
            .map(|stage| WorkflowStagePreview {
                id: stage.id.clone(),
                name: stage.name.clone(),
                step_count: stage.steps.len(),
                step_kinds: stage.steps.iter().map(|s| s.kind).collect(),
            })
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowDiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationDiagnostic {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    pub severity: WorkflowDiagnosticSeverity,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationResult {
    pub valid: bool,
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<WorkflowDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSummary {
    pub workflow_id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub version: i64,
    pub mode: WorkflowMode,
    pub source_kind: WorkflowSourceKind,
    pub format: WorkflowFormat,
    pub is_read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadowed_by: Option<String>,
    #[serde(default)]
    pub has_uncommitted_changes: bool,
    pub stage_count: usize,
    pub step_count: usize,
    pub agent_count: usize,
    pub check_count: usize,
    pub gate_count: usize,
    pub loop_count: usize,
    #[serde(default)]
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<String, WorkflowInputSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<WorkflowTeamDefaults>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stages: Vec<WorkflowStagePreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecord {
    pub summary: WorkflowSummary,
    pub raw_content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<WorkflowDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkflowInput {
    pub target_scope: WorkflowTargetScope,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub format: Option<WorkflowFormat>,
    pub raw_content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkWorkflowInput {
    pub source_workflow_id: String,
    pub target_scope: WorkflowTargetScope,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
}

/// Shared launch contract for Wave 2 (#367 runtime compiler and #370 frontend composer UX).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartWorkflowRunInput {
    pub session_id: String,
    pub workflow_id: String,
    #[serde(default)]
    pub inputs: BTreeMap<String, Value>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub goal_override: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub config_options: Option<BTreeMap<String, String>>,
}
