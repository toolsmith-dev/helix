use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const PROJECT_LIFECYCLE_ACTIVE: &str = "active";
pub const PROJECT_LIFECYCLE_PAUSED: &str = "paused";
pub const PROJECT_LIFECYCLE_ARCHIVED: &str = "archived";

pub fn normalize_project_lifecycle_status(value: &str) -> Result<String, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "active" => Ok(PROJECT_LIFECYCLE_ACTIVE.to_string()),
        "paused" => Ok(PROJECT_LIFECYCLE_PAUSED.to_string()),
        "archived" => Ok(PROJECT_LIFECYCLE_ARCHIVED.to_string()),
        other => Err(format!(
            "Invalid project lifecycle_status '{}'. Expected 'active', 'paused', or 'archived'.",
            other
        )),
    }
}

fn deserialize_nullable_opt<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectMetadataInput {
    pub lifecycle_status: Option<String>,
    pub pinned: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_nullable_opt")]
    pub group_name: Option<Option<String>>,
    pub sort_order: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_nullable_opt")]
    pub accent_color: Option<Option<String>>,
}

/// Validates and normalizes a per-project `worktree_base_branch` value.
///
/// - Trims surrounding whitespace; empty / `None` returns `Ok(None)` (auto-detect).
/// - Rejects leading `-` (prevents Git option/flag injection) and invalid Git ref
///   syntax per `git check-ref-format` rules.
pub fn validate_and_normalize_worktree_base_branch(
    input: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(trimmed) = input.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.starts_with('-') {
        return Err(
            "Invalid worktree base branch: branch name cannot start with '-'.".to_string(),
        );
    }
    if trimmed == "@" {
        return Err("Invalid worktree base branch: '@' is not a valid Git ref.".to_string());
    }
    if trimmed.starts_with('/') || trimmed.ends_with('/') {
        return Err(
            "Invalid worktree base branch: branch name cannot start or end with '/'.".to_string(),
        );
    }
    if trimmed.starts_with('.') || trimmed.ends_with('.') {
        return Err(
            "Invalid worktree base branch: branch name cannot start or end with '.'.".to_string(),
        );
    }
    if trimmed.contains("..") || trimmed.contains("@{") || trimmed.contains("//") {
        return Err(
            "Invalid worktree base branch: contains forbidden Git ref sequence ('..', '@{', or '//')."
                .to_string(),
        );
    }
    for ch in trimmed.chars() {
        if ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '\\' | '~' | '^' | ':' | '?' | '*' | '[')
        {
            return Err(
                "Invalid worktree base branch: contains whitespace, control characters, or forbidden Git ref characters."
                    .to_string(),
            );
        }
    }
    for segment in trimmed.split('/') {
        if segment.is_empty()
            || segment.starts_with('.')
            || segment.ends_with('.')
            || segment.ends_with(".lock")
        {
            return Err(
                "Invalid worktree base branch: path segment cannot be empty, start/end with '.', or end with '.lock'."
                    .to_string(),
            );
        }
    }
    Ok(Some(trimmed.to_string()))
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub working_dir: String,
    pub default_agent_connection_id: Option<String>,
    pub default_config_options: String,
    pub permission_policy: String,
    pub secrets_access_mode: Option<String>,
    pub memory_provider: Option<String>,
    pub memory_bank_id: Option<String>,
    pub enabled_mcp_server_ids: String,
    pub default_use_worktree: Option<bool>,
    #[serde(default, rename = "worktreeBaseBranch", alias = "worktree_base_branch")]
    pub worktree_base_branch: Option<String>,
    pub lifecycle_status: String,
    pub pinned: bool,
    pub group_name: Option<String>,
    pub sort_order: i64,
    pub accent_color: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Skill {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

pub const REMOTE_SYNC_MODE_EXISTING_PATH: &str = "existing_path";
pub const REMOTE_SYNC_MODE_GIT_BUNDLE: &str = "git_bundle";
pub const REMOTE_SYNC_MODE_NONE: &str = "none";

pub fn normalize_remote_sync_mode(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    match raw.to_ascii_lowercase().as_str() {
        "existing_path" | "existing-path" => Ok(Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string())),
        "git_bundle" | "git-bundle" => Ok(Some(REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())),
        "none" => Ok(Some(REMOTE_SYNC_MODE_NONE.to_string())),
        other => Err(format!(
            "Invalid remote_sync_mode '{}'. Expected 'existing_path', 'git_bundle', or 'none'.",
            other
        )),
    }
}

pub const SESSION_KIND_STANDARD: &str = "standard";
pub const SESSION_KIND_CAPTAIN: &str = "captain";
pub const SESSION_KIND_PLANNING: &str = "planning";
pub const SESSION_KIND_HELPER: &str = "helper";

pub const WORKSTREAM_STATUS_READY: &str = "ready";
pub const WORKSTREAM_STATUS_MERGED: &str = "merged";
pub const WORKSTREAM_STATUS_FAILED: &str = "failed";

pub const CAPTAIN_DELEGATION_STATUS_ACTIVE: &str = "active";
pub const CAPTAIN_DELEGATION_STATUS_COMPLETED: &str = "completed";
pub const CAPTAIN_DELEGATION_STATUS_FAILED: &str = "failed";
pub const CAPTAIN_DELEGATION_STATUS_SUPERSEDED: &str = "superseded";

pub const CAPTAIN_WAKEUP_STATUS_PENDING: &str = "pending";
pub const CAPTAIN_WAKEUP_STATUS_FIRED: &str = "fired";
pub const CAPTAIN_WAKEUP_STATUS_CANCELLED: &str = "cancelled";

pub const CAPTAIN_WAKEUP_WAKE_ON_EXIT_0: &str = "exit_0";
pub const CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO: &str = "exit_nonzero";
pub const CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED: &str = "output_changed";
pub const CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED: &str = "child_state_changed";

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CaptainDelegation {
    pub id: String,
    pub workspace_captain_session_id: String,
    pub project_captain_session_id: String,
    pub project_id: String,
    pub title: Option<String>,
    pub goal: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CaptainWakeup {
    pub id: String,
    pub session_id: String,
    pub dedupe_key: Option<String>,
    pub reason: String,
    pub fire_at: DateTime<Utc>,
    pub interval_seconds: Option<i64>,
    pub max_fires: Option<i64>,
    pub fire_count: i64,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_fired_at: Option<DateTime<Utc>>,
    pub check_command: Option<String>,
    pub check_cwd: Option<String>,
    pub wake_on: Option<String>,
    pub last_check_output_hash: Option<String>,
    pub check_count: i64,
    pub max_checks: Option<i64>,
    pub check_timeout_seconds: Option<i64>,
    pub last_check_exit_code: Option<i32>,
    pub last_check_stderr: Option<String>,
    #[serde(default)]
    pub stale_after_seconds: Option<i64>,
    #[serde(default)]
    pub cooldown_seconds: Option<i64>,
    #[serde(default, skip)]
    pub heartbeat_snapshot: Option<String>,
    #[serde(default, skip)]
    pub heartbeat_notified_key: Option<String>,
    #[serde(default)]
    pub heartbeat_notified_at: Option<DateTime<Utc>>,
}

pub fn normalize_workstream_status(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    match raw.to_ascii_lowercase().as_str() {
        "ready" => Ok(Some(WORKSTREAM_STATUS_READY.to_string())),
        "merged" => Ok(Some(WORKSTREAM_STATUS_MERGED.to_string())),
        "failed" => Ok(Some(WORKSTREAM_STATUS_FAILED.to_string())),
        other => Err(format!(
            "Invalid workstream_status '{}'. Expected 'ready', 'merged', or 'failed'.",
            other
        )),
    }
}

pub fn default_session_kind() -> String {
    SESSION_KIND_STANDARD.to_string()
}

pub fn normalize_session_kind(value: Option<&str>) -> Result<String, String> {
    let Some(raw) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(SESSION_KIND_STANDARD.to_string());
    };
    match raw.to_ascii_lowercase().as_str() {
        "standard" => Ok(SESSION_KIND_STANDARD.to_string()),
        "captain" => Ok(SESSION_KIND_CAPTAIN.to_string()),
        "planning" => Ok(SESSION_KIND_PLANNING.to_string()),
        "helper" => Ok(SESSION_KIND_HELPER.to_string()),
        other => Err(format!(
            "Invalid session_kind '{}'. Expected 'standard', 'captain', 'planning', or 'helper'.",
            other
        )),
    }
}

pub const MESSAGE_VISIBILITY_VISIBLE: &str = "visible";
pub const MESSAGE_VISIBILITY_INTERNAL: &str = "internal";

pub fn default_message_visibility() -> String {
    MESSAGE_VISIBILITY_VISIBLE.to_string()
}

/// Reason codes explaining why automatic model fallback did not run on a failed turn.
/// Keep in sync with `FALLBACK_SKIP_REASONS` in `src/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FallbackSkipReason {
    AutoFallbackDisabled,
    SessionFallbackDisabled,
    NoChainForAgent,
    TriggerDisabled,
    FailureNotClassified,
    RemoteWorkerSession,
    HandoffFailed,
    CandidatesExhausted,
    InitialConnectFailed,
}

impl FallbackSkipReason {
    pub const ALL: [FallbackSkipReason; 9] = [
        Self::AutoFallbackDisabled,
        Self::SessionFallbackDisabled,
        Self::NoChainForAgent,
        Self::TriggerDisabled,
        Self::FailureNotClassified,
        Self::RemoteWorkerSession,
        Self::HandoffFailed,
        Self::CandidatesExhausted,
        Self::InitialConnectFailed,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoFallbackDisabled => "auto_fallback_disabled",
            Self::SessionFallbackDisabled => "session_fallback_disabled",
            Self::NoChainForAgent => "no_chain_for_agent",
            Self::TriggerDisabled => "trigger_disabled",
            Self::FailureNotClassified => "failure_not_classified",
            Self::RemoteWorkerSession => "remote_worker_session",
            Self::HandoffFailed => "handoff_failed",
            Self::CandidatesExhausted => "candidates_exhausted",
            Self::InitialConnectFailed => "initial_connect_failed",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        let code = code.trim();
        Self::ALL.into_iter().find(|reason| reason.as_str() == code)
    }
}

impl std::fmt::Display for FallbackSkipReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Session {
    pub id: String,
    pub project_id: Option<String>,
    pub title: String,
    pub agent_connection_id: Option<String>,
    pub acp_session_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub parent_session_id: Option<String>,
    pub enabled_mcp_server_ids: Option<String>,
    pub pending_context_mode: Option<String>,
    pub pending_context_payload: Option<String>,
    pub worker_node_id: Option<String>,
    pub remote_session_id: Option<String>,
    pub remote_working_dir: Option<String>,
    pub remote_sync_mode: Option<String>,
    pub remote_agent_connection_id: Option<String>,
    #[serde(default)]
    pub snoozed_until: Option<DateTime<Utc>>,
    #[serde(default)]
    pub origin_connector_id: Option<String>,
    #[serde(default)]
    pub origin_platform: Option<String>,
    #[serde(default = "default_session_kind")]
    pub session_kind: String,
    #[serde(default)]
    pub workstream_status: Option<String>,
    #[serde(default)]
    pub workstream_dismissed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    #[sqlx(default)]
    pub workstream_auto_merge_suppressed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub completion_state: Option<String>,
    #[serde(default)]
    pub completion_error: Option<String>,
    #[serde(default)]
    pub failure_category: Option<String>,
    #[sqlx(default)]
    #[serde(default)]
    pub active_turn_started_at: Option<DateTime<Utc>>,
    #[sqlx(default)]
    #[serde(default)]
    pub interrupted_turn_count: i64,
    #[sqlx(default)]
    #[serde(default)]
    pub last_interrupted_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub resolved_model: Option<String>,
    #[serde(default)]
    pub resolved_mode: Option<String>,
    #[serde(default)]
    pub resolved_thought_level: Option<String>,
    #[serde(default)]
    pub resolved_effort_level: Option<String>,
    #[serde(default)]
    pub resolved_context_mode: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub fallback_used: bool,
    #[serde(default)]
    pub fallback_reason: Option<String>,
    #[serde(default)]
    pub original_model: Option<String>,
    #[serde(default)]
    #[sqlx(default)]
    pub original_agent_connection_id: Option<String>,
    #[serde(default)]
    pub fallback_disabled: bool,
    #[serde(default)]
    pub fallback_models_override: Option<String>,
    #[serde(default)]
    #[sqlx(default)]
    pub fallback_skipped_reason: Option<String>,
    #[serde(default)]
    #[sqlx(default)]
    pub fallback_skipped_detail: Option<String>,
    #[serde(default, skip_serializing)]
    pub config_overrides: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextTransferMode {
    Recent,
    Full,
    Compacted,
    Fresh,
}

impl ContextTransferMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            ContextTransferMode::Recent => "recent",
            ContextTransferMode::Full => "full",
            ContextTransferMode::Compacted => "compacted",
            ContextTransferMode::Fresh => "fresh",
        }
    }

    pub fn from_str_opt(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "recent" => Some(ContextTransferMode::Recent),
            "full" => Some(ContextTransferMode::Full),
            "compacted" => Some(ContextTransferMode::Compacted),
            "fresh" => Some(ContextTransferMode::Fresh),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffDividerPayload {
    pub handoff_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_model: Option<String>,
    pub mode: ContextTransferMode,
    pub message_count: usize,
    pub estimated_tokens: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub config: String,
    pub enabled_by_default: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub attachments: String,
    #[serde(default = "default_message_visibility")]
    pub visibility: String,
    #[serde(default)]
    pub metadata_json: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Paginated item returned by `list_captain_internal_messages`.
/// Keeps `content` bounded to a preview cap while preserving a pre-extracted
/// `summary` so the UI never needs to parse truncated JSON payloads on mount.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainInternalMessageItem {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub attachments: String,
    pub visibility: String,
    pub metadata_json: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub content_truncated: bool,
    pub content_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainInternalMessagesPage {
    pub items: Vec<CaptainInternalMessageItem>,
    pub has_more: bool,
    pub total_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, PartialEq, Eq)]
pub struct AgentConnection {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub config: String,
    pub is_default: bool,
    pub default_config_options: String,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    #[sqlx(default)]
    pub agent_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PermissionRule {
    pub id: String,
    pub scope: String,
    pub project_id: Option<String>,
    pub tool_name: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PairedDevice {
    pub id: String,
    pub device_id: String,
    pub device_name: String,
    #[serde(default)]
    pub scopes: String,
    pub created_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct SecretMetadata {
    pub id: String,
    pub name: String,
    pub description: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub used_by: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretStoreInfo {
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SecretsAccessConfig {
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ChatMacro {
    pub id: String,
    pub trigger: String,
    pub description: String,
    pub template: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PrFilterState {
    pub queue: String,
    pub state_filter: String,
    pub project_filter: String,
    pub provider_filter: String,
    pub ci_filter: String,
    pub review_filter: String,
    pub author_filter: String,
    pub label_filter: String,
    pub search: String,
    pub sort_mode: String,
    pub group_mode: String,
    pub density: String,
}

impl Default for PrFilterState {
    fn default() -> Self {
        Self {
            queue: "all".to_string(),
            state_filter: "open".to_string(),
            project_filter: "all".to_string(),
            provider_filter: "all".to_string(),
            ci_filter: "all".to_string(),
            review_filter: "all".to_string(),
            author_filter: "all".to_string(),
            label_filter: "all".to_string(),
            search: String::new(),
            sort_mode: "triage".to_string(),
            group_mode: "triage".to_string(),
            density: "comfortable".to_string(),
        }
    }
}

impl PrFilterState {
    pub fn sanitized(self) -> Self {
        let queue = match self.queue.trim() {
            "all" | "needs_action" | "to_review" | "my_prs" | "ready_to_merge" | "merged" => {
                self.queue.trim().to_string()
            }
            _ => "all".to_string(),
        };
        let state_filter = match self.state_filter.trim() {
            "open" | "merged" | "closed" | "all" => self.state_filter.trim().to_string(),
            _ => "open".to_string(),
        };
        let project_filter = {
            let trimmed = self.project_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let provider_filter = match self.provider_filter.trim() {
            "all" | "github" | "azure_devops" => self.provider_filter.trim().to_string(),
            _ => "all".to_string(),
        };
        let ci_filter = match self.ci_filter.trim() {
            "all" | "failing" | "pending" | "passing" => self.ci_filter.trim().to_string(),
            _ => "all".to_string(),
        };
        let review_filter = match self.review_filter.trim() {
            "all" | "approved" | "changes_requested" | "pending" => {
                self.review_filter.trim().to_string()
            }
            _ => "all".to_string(),
        };
        let author_filter = {
            let trimmed = self.author_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let label_filter = {
            let trimmed = self.label_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let sort_mode = match self.sort_mode.trim() {
            "triage" | "updated" | "newest" | "oldest" | "smallest_diff" | "most_discussed" => {
                self.sort_mode.trim().to_string()
            }
            _ => "triage".to_string(),
        };
        let group_mode = match self.group_mode.trim() {
            "triage" | "flat" | "project" | "author" | "provider" => {
                self.group_mode.trim().to_string()
            }
            _ => "triage".to_string(),
        };
        let density = match self.density.trim() {
            "comfortable" | "compact" => self.density.trim().to_string(),
            _ => "comfortable".to_string(),
        };

        Self {
            queue,
            state_filter,
            project_filter,
            provider_filter,
            ci_filter,
            review_filter,
            author_filter,
            label_filter,
            search: self.search,
            sort_mode,
            group_mode,
            density,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrFilterPreset {
    pub id: String,
    pub name: String,
    pub filters: PrFilterState,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrViewState {
    pub scope_key: String,
    pub filters: PrFilterState,
    pub active_preset_id: Option<String>,
    pub updated_at: DateTime<Utc>,
}

fn default_issue_queue() -> String {
    "all_open".to_string()
}

fn default_issue_all() -> String {
    "all".to_string()
}

fn default_issue_state_filter() -> String {
    "open".to_string()
}

fn default_issue_sort_mode() -> String {
    "triage".to_string()
}

fn default_issue_group_mode() -> String {
    "triage".to_string()
}

fn default_issue_density() -> String {
    "comfortable".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IssueFilterState {
    /// "all_open" | "assigned_to_me" | "unassigned" | "in_progress" | "closed" | "all"
    #[serde(default = "default_issue_queue")]
    pub queue: String,
    /// "open" | "in_progress" | "closed" | "all"
    #[serde(default = "default_issue_state_filter")]
    pub state_filter: String,
    #[serde(default = "default_issue_all")]
    pub project_filter: String,
    /// "all" | "github" | "azure_devops" | "gitlab"
    #[serde(default = "default_issue_all")]
    pub provider_filter: String,
    #[serde(default = "default_issue_all")]
    pub assignee_filter: String,
    #[serde(default = "default_issue_all")]
    pub author_filter: String,
    #[serde(default = "default_issue_all")]
    pub label_filter: String,
    #[serde(default = "default_issue_all")]
    pub type_filter: String,
    #[serde(default)]
    pub search: String,
    /// "triage" | "updated" | "newest" | "oldest" | "most_discussed"
    #[serde(default = "default_issue_sort_mode")]
    pub sort_mode: String,
    /// "triage" | "flat" | "project" | "state" | "assignee" | "provider" | "type"
    #[serde(default = "default_issue_group_mode")]
    pub group_mode: String,
    /// "comfortable" | "compact"
    #[serde(default = "default_issue_density")]
    pub density: String,
}

impl Default for IssueFilterState {
    fn default() -> Self {
        Self {
            queue: default_issue_queue(),
            state_filter: default_issue_state_filter(),
            project_filter: "all".to_string(),
            provider_filter: "all".to_string(),
            assignee_filter: "all".to_string(),
            author_filter: "all".to_string(),
            label_filter: "all".to_string(),
            type_filter: "all".to_string(),
            search: String::new(),
            sort_mode: default_issue_sort_mode(),
            group_mode: default_issue_group_mode(),
            density: default_issue_density(),
        }
    }
}

impl IssueFilterState {
    pub fn sanitized(self) -> Self {
        let queue = match self.queue.trim() {
            "all" | "all_open" | "assigned_to_me" | "unassigned" | "in_progress" | "closed" => {
                self.queue.trim().to_string()
            }
            _ => "all_open".to_string(),
        };
        let state_filter = match self.state_filter.trim() {
            "open" | "in_progress" | "closed" | "all" => self.state_filter.trim().to_string(),
            _ => "open".to_string(),
        };
        let project_filter = {
            let trimmed = self.project_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let provider_filter = match self.provider_filter.trim() {
            "all" | "github" | "azure_devops" | "gitlab" => {
                self.provider_filter.trim().to_string()
            }
            _ => "all".to_string(),
        };
        let assignee_filter = {
            let trimmed = self.assignee_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let author_filter = {
            let trimmed = self.author_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let label_filter = {
            let trimmed = self.label_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let type_filter = {
            let trimmed = self.type_filter.trim();
            if trimmed.is_empty() {
                "all".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let sort_mode = match self.sort_mode.trim() {
            "triage" | "updated" | "newest" | "oldest" | "most_discussed" => {
                self.sort_mode.trim().to_string()
            }
            _ => "triage".to_string(),
        };
        let group_mode = match self.group_mode.trim() {
            "triage" | "flat" | "project" | "state" | "assignee" | "provider" | "type" => {
                self.group_mode.trim().to_string()
            }
            _ => "triage".to_string(),
        };
        let density = match self.density.trim() {
            "comfortable" | "compact" => self.density.trim().to_string(),
            _ => "comfortable".to_string(),
        };

        Self {
            queue,
            state_filter,
            project_filter,
            provider_filter,
            assignee_filter,
            author_filter,
            label_filter,
            type_filter,
            search: self.search,
            sort_mode,
            group_mode,
            density,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IssueFilterPreset {
    pub id: String,
    pub name: String,
    pub filters: IssueFilterState,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IssueViewState {
    pub scope_key: String,
    pub filters: IssueFilterState,
    pub active_preset_id: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionResult {
    pub session: Session,
    pub copied_message_count: usize,
    pub used_native_fork: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    pub session_title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub message_id: Option<String>,
    pub message_role: Option<String>,
    pub snippet: String,
    pub match_kind: String,
    pub rank: f64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: String,
    pub name: String,
    pub color: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTagAssignment {
    pub session_id: String,
    pub tag_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthStatus {
    pub mcp_server_id: String,
    /// `"not_connected"`, `"connected"`, `"expired"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub has_refresh_token: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthStartResult {
    pub flow_id: String,
    pub mcp_server_id: String,
    pub authorization_url: String,
    pub redirect_uri: String,
    pub uses_local_loopback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthStateEvent {
    pub flow_id: String,
    pub mcp_server_id: String,
    /// `"starting"`, `"waiting"`, `"exchanging"`, `"connected"`, `"failed"`, `"cancelled"`, `"disconnected"`
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
}
