use std::collections::HashMap;
use std::process::Command;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as, query_scalar};
use tokio::task::AbortHandle;
use uuid::Uuid;

use crate::automations::{EXECUTION_MODE_PROMPT, EXECUTION_MODE_TEAMWORK};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::Project;
use crate::service::{self, AcpSessionManager, HeadlessPermissionPolicy};
use crate::teamwork::{self, StartTeamworkRunInput};
use crate::worker::delegate::{delegate_remote_task, DelegateRemoteTaskInput};

pub const TASK_STATUS_QUEUED: &str = "queued";
pub const TASK_STATUS_RUNNING: &str = "running";
pub const TASK_STATUS_NEEDS_REVIEW: &str = "needs_review";
pub const TASK_STATUS_DONE: &str = "done";
pub const TASK_STATUS_FAILED: &str = "failed";
pub const TASK_STATUS_CANCELLED: &str = "cancelled";
pub const TASK_QUEUE_GLOBAL_PAUSED_SETTING: &str = "task_queue_global_paused";

pub async fn is_global_task_queue_paused(db: &Db) -> bool {
    service::get_app_setting(db, TASK_QUEUE_GLOBAL_PAUSED_SETTING)
        .await
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
        .unwrap_or(false)
}

pub async fn set_global_task_queue_paused(db: &Db, paused: bool) -> Result<bool, String> {
    service::set_app_setting(
        db,
        TASK_QUEUE_GLOBAL_PAUSED_SETTING,
        if paused { "true" } else { "false" },
    )
    .await?;
    Ok(paused)
}

const QUEUE_POLL_INTERVAL_SECS: u64 = 5;
const TASK_EXECUTION_TIMEOUT_SECS: u64 = 3600;

fn cancel_registry() -> &'static StdMutex<HashMap<String, AbortHandle>> {
    static REGISTRY: OnceLock<StdMutex<HashMap<String, AbortHandle>>> = OnceLock::new();
    REGISTRY.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn register_task_handle(task_id: &str, handle: AbortHandle) {
    if let Ok(mut guard) = cancel_registry().lock() {
        guard.insert(task_id.to_string(), handle);
    }
}

fn unregister_task_handle(task_id: &str) {
    if let Ok(mut guard) = cancel_registry().lock() {
        guard.remove(task_id);
    }
}

pub(crate) fn abort_running_task_handle(task_id: &str) -> bool {
    if let Ok(mut guard) = cancel_registry().lock() {
        if let Some(handle) = guard.remove(task_id) {
            handle.abort();
            return true;
        }
    }
    false
}

fn git_cmd(dir: &str) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

// ---------------------------------------------------------------------------
// Models & Inputs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTaskQueueConfig {
    pub project_id: String,
    pub max_concurrency: i64,
    pub auto_start: bool,
    pub default_agent_connection_id: Option<String>,
    pub default_team_preset_id: Option<String>,
    pub default_target_node_id: Option<String>,
    pub default_use_worktree: bool,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectTaskQueueConfigInput {
    pub max_concurrency: Option<i64>,
    pub auto_start: Option<bool>,
    pub default_agent_connection_id: Option<Option<String>>,
    pub default_team_preset_id: Option<Option<String>>,
    pub default_target_node_id: Option<Option<String>>,
    pub default_use_worktree: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTask {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub prompt: String,
    pub status: String,
    pub priority: i64,
    pub position: i64,
    pub execution_mode: String,
    pub agent_connection_id: Option<String>,
    pub config_options_json: String,
    pub team_preset_id: Option<String>,
    pub target_node_id: Option<String>,
    pub use_worktree: bool,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub worktree_base_commit: Option<String>,
    pub session_id: Option<String>,
    pub teamwork_run_id: Option<String>,
    pub remote_task_id: Option<String>,
    pub source_provider: Option<String>,
    pub source_issue_key: Option<String>,
    pub source_issue_url: Option<String>,
    pub source_issue_title: Option<String>,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub attempt_count: i64,
    pub max_retries: i64,
    pub result_summary: Option<String>,
    pub error: Option<String>,
    pub diff_summary_json: Option<String>,
    pub pr_url: Option<String>,
    #[serde(default)]
    pub origin_connector_id: Option<String>,
    #[serde(default)]
    pub origin_platform: Option<String>,
    /// True only for agent/MCP-authored prompts (app_enqueue_task).
    #[serde(default)]
    pub render_markdown: bool,
    pub started_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

fn default_execution_mode() -> String {
    EXECUTION_MODE_PROMPT.to_string()
}

fn default_empty_json() -> String {
    "{}".to_string()
}

fn default_max_retries() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateQueuedTaskInput {
    pub project_id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub prompt: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_execution_mode")]
    pub execution_mode: String,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default = "default_empty_json")]
    pub config_options_json: String,
    #[serde(default)]
    pub team_preset_id: Option<String>,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub use_worktree: Option<bool>,
    #[serde(default = "default_max_retries")]
    pub max_retries: i64,
    #[serde(default)]
    pub source_provider: Option<String>,
    #[serde(default)]
    pub source_issue_key: Option<String>,
    #[serde(default)]
    pub source_issue_url: Option<String>,
    #[serde(default)]
    pub source_issue_title: Option<String>,
    #[serde(default)]
    pub origin_connector_id: Option<String>,
    #[serde(default)]
    pub origin_platform: Option<String>,
    /// Set true only by agent/MCP callers (app_enqueue_task). Human UI/task
    /// automation callers leave this false so their prompts stay plain.
    #[serde(default)]
    pub render_markdown: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateQueuedTaskInput {
    pub title: Option<String>,
    pub description: Option<String>,
    pub prompt: Option<String>,
    pub priority: Option<i64>,
    pub execution_mode: Option<String>,
    pub agent_connection_id: Option<Option<String>>,
    pub config_options_json: Option<String>,
    pub team_preset_id: Option<Option<String>>,
    pub target_node_id: Option<Option<String>>,
    pub use_worktree: Option<bool>,
    pub max_retries: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateQueuedTaskFromIssueInput {
    pub project_id: String,
    pub issue_key: String,
    #[serde(default)]
    pub execution_mode: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub team_preset_id: Option<String>,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub use_worktree: Option<bool>,
    #[serde(default)]
    pub priority: Option<i64>,
    #[serde(default)]
    pub extra_instructions: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiffSummary {
    pub files_changed: usize,
    pub insertions: usize,
    pub deletions: usize,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiffFile {
    pub path: String,
    pub status: String,
    pub insertions: usize,
    pub deletions: usize,
    pub patch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiffDetail {
    pub task_id: String,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub summary: TaskDiffSummary,
    pub files: Vec<TaskDiffFile>,
}

fn normalize_optional_str(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn normalize_execution_mode(mode: &str) -> Result<String, String> {
    match mode.trim() {
        "" | EXECUTION_MODE_PROMPT => Ok(EXECUTION_MODE_PROMPT.to_string()),
        EXECUTION_MODE_TEAMWORK => Ok(EXECUTION_MODE_TEAMWORK.to_string()),
        other => Err(format!(
            "Invalid executionMode '{}'. Expected 'prompt' or 'teamwork'.",
            other
        )),
    }
}

fn emit_task_updated(sink: Option<&Arc<dyn EventSink>>, task: &QueuedTask) {
    if let Some(s) = sink {
        s.emit(
            "task-queue-updated",
            json!({
                "projectId": task.project_id,
                "taskId": task.id,
                "status": task.status,
                "sessionId": task.session_id,
                "worktreeBranch": task.worktree_branch,
                "prUrl": task.pr_url,
            }),
        );
    }
    if matches!(
        task.status.as_str(),
        TASK_STATUS_NEEDS_REVIEW | TASK_STATUS_DONE | TASK_STATUS_CANCELLED | TASK_STATUS_FAILED
    ) {
        crate::notifications::emit_inbox_updated(
            sink,
            "task_queue_updated",
            Some(&task.project_id),
            task.session_id.as_deref(),
        );
    }
}

fn truncate_summary(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", truncated.trim_end())
}

// ---------------------------------------------------------------------------
// Project Queue Config & Task CRUD
// ---------------------------------------------------------------------------

pub async fn get_project_task_queue_config(
    db: &Db,
    project_id: &str,
) -> Result<ProjectTaskQueueConfig, String> {
    let existing = query_as::<_, ProjectTaskQueueConfig>(
        "SELECT * FROM project_task_queue_configs WHERE project_id = ?",
    )
    .bind(project_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Some(cfg) = existing {
        return Ok(cfg);
    }

    Ok(ProjectTaskQueueConfig {
        project_id: project_id.to_string(),
        max_concurrency: 1,
        auto_start: true,
        default_agent_connection_id: None,
        default_team_preset_id: None,
        default_target_node_id: None,
        default_use_worktree: true,
        updated_at: Utc::now(),
    })
}

pub async fn update_project_task_queue_config(
    db: &Db,
    project_id: &str,
    input: UpdateProjectTaskQueueConfigInput,
) -> Result<ProjectTaskQueueConfig, String> {
    let cur = get_project_task_queue_config(db, project_id).await?;
    let max_concurrency = input
        .max_concurrency
        .unwrap_or(cur.max_concurrency)
        .clamp(1, 8);
    let auto_start = input.auto_start.unwrap_or(cur.auto_start);
    let default_agent_connection_id = match input.default_agent_connection_id {
        Some(opt) => normalize_optional_str(opt),
        None => cur.default_agent_connection_id,
    };
    let default_team_preset_id = match input.default_team_preset_id {
        Some(opt) => normalize_optional_str(opt),
        None => cur.default_team_preset_id,
    };
    let default_target_node_id = match input.default_target_node_id {
        Some(opt) => normalize_optional_str(opt),
        None => cur.default_target_node_id,
    };
    let default_use_worktree = input
        .default_use_worktree
        .unwrap_or(cur.default_use_worktree);
    let now = Utc::now();

    query(
        "INSERT INTO project_task_queue_configs (
            project_id, max_concurrency, auto_start,
            default_agent_connection_id, default_team_preset_id,
            default_target_node_id, default_use_worktree, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
            max_concurrency = excluded.max_concurrency,
            auto_start = excluded.auto_start,
            default_agent_connection_id = excluded.default_agent_connection_id,
            default_team_preset_id = excluded.default_team_preset_id,
            default_target_node_id = excluded.default_target_node_id,
            default_use_worktree = excluded.default_use_worktree,
            updated_at = excluded.updated_at",
    )
    .bind(project_id)
    .bind(max_concurrency)
    .bind(auto_start)
    .bind(&default_agent_connection_id)
    .bind(&default_team_preset_id)
    .bind(&default_target_node_id)
    .bind(default_use_worktree)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_project_task_queue_config(db, project_id).await
}

pub async fn list_queued_tasks(db: &Db, project_id: &str) -> Result<Vec<QueuedTask>, String> {
    query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks
         WHERE project_id = ?
         ORDER BY priority DESC, position ASC, created_at DESC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_queued_task(db: &Db, id: &str) -> Result<QueuedTask, String> {
    query_as::<_, QueuedTask>("SELECT * FROM queued_tasks WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Queued task '{}' not found", id))
}

pub async fn create_queued_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    input: CreateQueuedTaskInput,
) -> Result<QueuedTask, String> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err("Task title cannot be empty".to_string());
    }
    let prompt = input.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("Task prompt cannot be empty".to_string());
    }
    let execution_mode = normalize_execution_mode(&input.execution_mode)?;
    let cfg = get_project_task_queue_config(db, &input.project_id).await?;

    let agent_connection_id = normalize_optional_str(input.agent_connection_id)
        .or(cfg.default_agent_connection_id);
    let team_preset_id =
        normalize_optional_str(input.team_preset_id).or(cfg.default_team_preset_id);
    let target_node_id =
        normalize_optional_str(input.target_node_id).or(cfg.default_target_node_id);
    let use_worktree = input.use_worktree.unwrap_or(cfg.default_use_worktree);
    let max_retries = input.max_retries.clamp(0, 10);

    let next_pos: i64 = query_scalar::<_, Option<i64>>(
        "SELECT MAX(position) FROM queued_tasks WHERE project_id = ?",
    )
    .bind(&input.project_id)
    .fetch_one(db)
    .await
    .unwrap_or(None)
    .unwrap_or(-1)
        + 1;

    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO queued_tasks (
            id, project_id, title, description, prompt, status, priority, position,
            execution_mode, agent_connection_id, config_options_json, team_preset_id,
            target_node_id, use_worktree,
            source_provider, source_issue_key, source_issue_url, source_issue_title,
            origin_connector_id, origin_platform, render_markdown,
            attempt_count, max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&input.project_id)
    .bind(&title)
    .bind(input.description.trim())
    .bind(&prompt)
    .bind(TASK_STATUS_QUEUED)
    .bind(input.priority)
    .bind(next_pos)
    .bind(&execution_mode)
    .bind(&agent_connection_id)
    .bind(if input.config_options_json.trim().is_empty() {
        "{}"
    } else {
        input.config_options_json.trim()
    })
    .bind(&team_preset_id)
    .bind(&target_node_id)
    .bind(use_worktree)
    .bind(normalize_optional_str(input.source_provider))
    .bind(normalize_optional_str(input.source_issue_key))
    .bind(normalize_optional_str(input.source_issue_url))
    .bind(normalize_optional_str(input.source_issue_title))
    .bind(normalize_optional_str(input.origin_connector_id))
    .bind(normalize_optional_str(input.origin_platform))
    .bind(input.render_markdown)
    .bind(max_retries)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let created = get_queued_task(db, &id).await?;
    emit_task_updated(sink, &created);
    Ok(created)
}

pub fn issue_task_workspace_instruction(use_worktree: bool) -> &'static str {
    if use_worktree {
        "\nWork cleanly in this isolated branch/worktree, add or update tests, and summarize your changes."
    } else {
        "\nWork cleanly on the current branch, add or update tests, and summarize your changes."
    }
}

pub async fn create_queued_task_from_issue(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    input: CreateQueuedTaskFromIssueInput,
) -> Result<QueuedTask, String> {
    let detail = acp_manager
        .source_control
        .get_issue(
            db,
            &acp_manager.secret_store,
            &input.project_id,
            &input.issue_key,
        )
        .await
        .map_err(|e| e.message)?;

    let summary = &detail.summary;
    let provider_str = summary.provider.as_str();
    let mut prompt = format!(
        "Implement issue {} ({})\nTitle: {}\nURL: {}\n",
        summary.display_key, provider_str, summary.title, summary.url
    );
    if !detail.body.trim().is_empty() {
        prompt.push_str("\nIssue Description:\n");
        prompt.push_str(detail.body.trim());
        prompt.push('\n');
    }
    if let Some(extra) = input.extra_instructions.as_deref().map(str::trim) {
        if !extra.is_empty() {
            prompt.push_str("\nAdditional Instructions:\n");
            prompt.push_str(extra);
            prompt.push('\n');
        }
    }
    let effective_use_worktree = match input.use_worktree {
        Some(v) => v,
        None => get_project_task_queue_config(db, &input.project_id)
            .await
            .map(|c| c.default_use_worktree)
            .unwrap_or(true),
    };
    prompt.push_str(issue_task_workspace_instruction(effective_use_worktree));

    let title = format!("{}: {}", summary.display_key, summary.title);
    create_queued_task(
        db,
        sink,
        CreateQueuedTaskInput {
            project_id: input.project_id,
            title,
            description: truncate_summary(&detail.body, 280),
            prompt,
            priority: input.priority.unwrap_or(0),
            execution_mode: input
                .execution_mode
                .unwrap_or_else(|| EXECUTION_MODE_PROMPT.to_string()),
            agent_connection_id: input.agent_connection_id,
            config_options_json: "{}".to_string(),
            team_preset_id: input.team_preset_id,
            target_node_id: input.target_node_id,
            use_worktree: input.use_worktree,
            max_retries: 1,
            source_provider: Some(provider_str.to_string()),
            source_issue_key: Some(summary.display_key.clone()),
            source_issue_url: Some(summary.url.clone()),
            source_issue_title: Some(summary.title.clone()),
            origin_connector_id: None,
            origin_platform: None,
            render_markdown: false,
        },
    )
    .await
}

pub async fn update_queued_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
    input: UpdateQueuedTaskInput,
) -> Result<QueuedTask, String> {
    let existing = get_queued_task(db, id).await?;
    if existing.status == TASK_STATUS_RUNNING {
        return Err("Cannot edit a task while it is running".to_string());
    }

    let title = match input.title {
        Some(t) => {
            let trimmed = t.trim().to_string();
            if trimmed.is_empty() {
                return Err("Task title cannot be empty".to_string());
            }
            trimmed
        }
        None => existing.title,
    };
    let description = input
        .description
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.description);
    let prompt_updated = input.prompt.is_some();
    let prompt = match input.prompt {
        Some(p) => {
            let trimmed = p.trim().to_string();
            if trimmed.is_empty() {
                return Err("Task prompt cannot be empty".to_string());
            }
            trimmed
        }
        None => existing.prompt,
    };
    let priority = input.priority.unwrap_or(existing.priority);
    let execution_mode = match input.execution_mode {
        Some(m) => normalize_execution_mode(&m)?,
        None => existing.execution_mode,
    };
    let agent_connection_id = match input.agent_connection_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.agent_connection_id,
    };
    let config_options_json = input
        .config_options_json
        .map(|s| {
            if s.trim().is_empty() {
                "{}".to_string()
            } else {
                s.trim().to_string()
            }
        })
        .unwrap_or(existing.config_options_json);
    let team_preset_id = match input.team_preset_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.team_preset_id,
    };
    let target_node_id = match input.target_node_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.target_node_id,
    };
    let use_worktree = input.use_worktree.unwrap_or(existing.use_worktree);
    let max_retries = input
        .max_retries
        .unwrap_or(existing.max_retries)
        .clamp(0, 10);
    // A human edit of the prompt replaces agent-authored content, so clear the
    // markdown flag unless the prompt was left untouched.
    let render_markdown = if prompt_updated {
        false
    } else {
        existing.render_markdown
    };
    let now = Utc::now();

    query(
        "UPDATE queued_tasks SET
            title = ?, description = ?, prompt = ?, priority = ?,
            execution_mode = ?, agent_connection_id = ?, config_options_json = ?,
            team_preset_id = ?, target_node_id = ?, use_worktree = ?,
            max_retries = ?, render_markdown = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&title)
    .bind(&description)
    .bind(&prompt)
    .bind(priority)
    .bind(&execution_mode)
    .bind(&agent_connection_id)
    .bind(&config_options_json)
    .bind(&team_preset_id)
    .bind(&target_node_id)
    .bind(use_worktree)
    .bind(max_retries)
    .bind(render_markdown)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = get_queued_task(db, id).await?;
    emit_task_updated(sink, &updated);
    Ok(updated)
}

pub async fn delete_queued_task(db: &Db, id: &str) -> Result<(), String> {
    delete_queued_task_with_events(db, None, id).await
}

pub async fn delete_queued_task_with_events(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<(), String> {
    let existing = get_queued_task(db, id).await?;
    let _ = abort_running_task_handle(id);

    if let Some(ref run_id) = existing.teamwork_run_id {
        if let Ok(tw_run) = teamwork::get_teamwork_run(db, run_id).await {
            if !teamwork::engine::is_terminal_run_status(&tw_run.status) {
                let _ = teamwork::engine::cancel_teamwork_run_db_only(db, sink, run_id).await;
            }
        }
    }

    if let Some(ref wt_path) = existing.worktree_path {
        if let Ok(project) = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(&existing.project_id)
            .fetch_one(db)
            .await
        {
            if !project.working_dir.trim().is_empty() {
                let repo = project.working_dir.clone();
                let wt = wt_path.clone();
                let br = existing.worktree_branch.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = crate::worktree::remove_worktree_and_prune(
                        &repo,
                        &wt,
                        br.as_deref(),
                        true,
                        true,
                    );
                })
                .await;
            }
        }
    }

    query("DELETE FROM queued_tasks WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(s) = sink {
        s.emit(
            "task-queue-updated",
            json!({
                "projectId": existing.project_id,
                "taskId": existing.id,
                "status": "deleted",
                "sessionId": existing.session_id,
                "worktreeBranch": existing.worktree_branch,
                "prUrl": existing.pr_url,
            }),
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Crash-Safe Claiming, Reconciliation, Retry & Cancel
// ---------------------------------------------------------------------------

/// Atomically claim the highest-priority `queued` task for `project_id` if
/// the project's currently `running` count is below `max_concurrency`.
pub async fn claim_next_queued_task(
    db: &Db,
    project_id: &str,
    claimer_id: &str,
    max_concurrency: i64,
) -> Result<Option<QueuedTask>, String> {
    let limit = max_concurrency.max(1);
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;

    let running_count: i64 = query_scalar(
        "SELECT COUNT(*) FROM queued_tasks WHERE project_id = ? AND status = ?",
    )
    .bind(project_id)
    .bind(TASK_STATUS_RUNNING)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    if running_count >= limit {
        tx.rollback().await.ok();
        return Ok(None);
    }

    let next_id: Option<String> = query_scalar(
        "SELECT id FROM queued_tasks
         WHERE project_id = ? AND status = ?
         ORDER BY priority DESC, position ASC, created_at ASC
         LIMIT 1",
    )
    .bind(project_id)
    .bind(TASK_STATUS_QUEUED)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    let Some(task_id) = next_id else {
        tx.rollback().await.ok();
        return Ok(None);
    };

    let now = Utc::now();
    let res = query(
        "UPDATE queued_tasks
         SET status = ?, claimed_by = ?, claimed_at = ?, started_at = ?,
             attempt_count = attempt_count + 1, error = NULL, teamwork_run_id = NULL,
             updated_at = ?
         WHERE id = ? AND status = ?",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(claimer_id)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .bind(&task_id)
    .bind(TASK_STATUS_QUEUED)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() != 1 {
        tx.rollback().await.ok();
        return Ok(None);
    }

    let claimed = query_as::<_, QueuedTask>("SELECT * FROM queued_tasks WHERE id = ?")
        .bind(&task_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(Some(claimed))
}

/// Reconcile tasks that were left in `running` state when the process crashed or restarted.
/// - Running tasks linked to an already-terminal teamwork run are synced to their final state
///   (`needs_review`, `failed`/`queued`, or `cancelled`).
/// - Running tasks linked to a non-terminal teamwork run are left in `running` state so
///   `reconcile_interrupted_teamwork_runs` can pause them for resume without duplicating runs.
/// - All other interrupted `running` tasks with remaining retries (`attempt_count <= max_retries`)
///   are returned to `queued`; exhausted tasks are marked `failed`.
pub async fn reconcile_interrupted_queued_tasks(db: &Db) -> Result<u64, String> {
    let tw_synced = reconcile_terminal_teamwork_queued_tasks(db, None).await?;
    let now = Utc::now();
    let requeued = query(
        "UPDATE queued_tasks
         SET status = ?, claimed_by = NULL, claimed_at = NULL,
             error = 'Re-queued after server restart', updated_at = ?
         WHERE status = ? AND attempt_count <= max_retries
           AND (
               teamwork_run_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM teamwork_runs tr
                   WHERE tr.id = queued_tasks.teamwork_run_id
                     AND tr.status NOT IN ('completed', 'failed', 'cancelled')
               )
           )",
    )
    .bind(TASK_STATUS_QUEUED)
    .bind(&now)
    .bind(TASK_STATUS_RUNNING)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?
    .rows_affected();

    let failed = query(
        "UPDATE queued_tasks
         SET status = ?, claimed_by = NULL,
             error = COALESCE(error, 'Interrupted by server restart'),
             completed_at = ?, updated_at = ?
         WHERE status = ?
           AND (
               teamwork_run_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM teamwork_runs tr
                   WHERE tr.id = queued_tasks.teamwork_run_id
                     AND tr.status NOT IN ('completed', 'failed', 'cancelled')
               )
           )",
    )
    .bind(TASK_STATUS_FAILED)
    .bind(&now)
    .bind(&now)
    .bind(TASK_STATUS_RUNNING)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?
    .rows_affected();

    Ok(tw_synced + requeued + failed)
}

pub async fn retry_queued_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<QueuedTask, String> {
    let existing = get_queued_task(db, id).await?;
    if existing.status == TASK_STATUS_RUNNING {
        return Err("Task is already running".to_string());
    }
    let now = Utc::now();
    query(
        "UPDATE queued_tasks
         SET status = ?, claimed_by = NULL, claimed_at = NULL,
             error = NULL, teamwork_run_id = NULL, completed_at = NULL, updated_at = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_QUEUED)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = get_queued_task(db, id).await?;
    emit_task_updated(sink, &updated);
    if matches!(
        existing.status.as_str(),
        TASK_STATUS_NEEDS_REVIEW | TASK_STATUS_FAILED
    ) {
        crate::notifications::emit_inbox_updated(
            sink,
            "task_queue_retried",
            Some(&updated.project_id),
            updated.session_id.as_deref(),
        );
    }
    Ok(updated)
}

pub async fn cancel_queued_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<QueuedTask, String> {
    cancel_queued_task_inner(db, None, sink, id).await
}

pub async fn cancel_queued_task_with_acp(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<QueuedTask, String> {
    cancel_queued_task_inner(db, Some(acp_manager), sink, id).await
}

async fn cancel_queued_task_inner(
    db: &Db,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
) -> Result<QueuedTask, String> {
    let existing = get_queued_task(db, id).await?;
    if matches!(existing.status.as_str(), TASK_STATUS_DONE | TASK_STATUS_CANCELLED) {
        return Ok(existing);
    }
    let _ = abort_running_task_handle(id);

    // Mark the queued task cancelled first so that cancelling the linked teamwork run
    // (which calls `sync_queued_task_for_teamwork_run`) sees it is no longer `running`
    // and cannot re-enter or emit duplicate transitions.
    let now = Utc::now();
    query(
        "UPDATE queued_tasks
         SET status = ?, claimed_by = NULL, error = COALESCE(error, 'Cancelled by user'),
             completed_at = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(TASK_STATUS_CANCELLED)
    .bind(&now)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Some(ref run_id) = existing.teamwork_run_id {
        if let Ok(tw_run) = teamwork::get_teamwork_run(db, run_id).await {
            if !teamwork::engine::is_terminal_run_status(&tw_run.status) {
                if let Some(acp) = acp_manager {
                    let _ = teamwork::engine::cancel_teamwork_run(
                        sink.cloned(),
                        db.clone(),
                        acp.clone(),
                        run_id.clone(),
                    )
                    .await;
                } else {
                    let _ = teamwork::engine::cancel_teamwork_run_db_only(db, sink, run_id).await;
                }
            }
        }
    }

    if let Some(ref wt_path) = existing.worktree_path {
        if let Ok(project) = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(&existing.project_id)
            .fetch_one(db)
            .await
        {
            if !project.working_dir.trim().is_empty() {
                let repo = project.working_dir.clone();
                let wt = wt_path.clone();
                let br = existing.worktree_branch.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    crate::worktree::cleanup_worktree_if_safe(
                        &repo,
                        &wt,
                        br.as_deref(),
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
                    let _ = query("UPDATE queued_tasks SET worktree_path = NULL WHERE id = ?")
                        .bind(id)
                        .execute(db)
                        .await;
                }
            }
        }
    }

    let updated = get_queued_task(db, id).await?;
    emit_task_updated(sink, &updated);
    if matches!(
        existing.status.as_str(),
        TASK_STATUS_NEEDS_REVIEW | TASK_STATUS_FAILED
    ) {
        crate::notifications::emit_inbox_updated(
            sink,
            "task_queue_retried",
            Some(&updated.project_id),
            updated.session_id.as_deref(),
        );
    }
    Ok(updated)
}

/// Cancel any `running` or `needs_review` queued tasks linked to deleted session IDs or
/// teamwork run IDs so deleting a session never leaves orphaned tasks stuck in Mission Control
/// or Unified Inbox.
pub async fn cancel_queued_tasks_for_deleted_sessions(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_ids: &[String],
    teamwork_run_ids: &[String],
) -> Result<Vec<QueuedTask>, String> {
    if session_ids.is_empty() && teamwork_run_ids.is_empty() {
        return Ok(Vec::new());
    }

    let candidate_tasks = query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks WHERE status IN (?, ?)",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut cancelled = Vec::new();
    let now = Utc::now();

    for task in candidate_tasks {
        let matches_session = task
            .session_id
            .as_ref()
            .is_some_and(|sid| session_ids.iter().any(|d| d == sid));
        let matches_run = task
            .teamwork_run_id
            .as_ref()
            .is_some_and(|rid| teamwork_run_ids.iter().any(|d| d == rid));
        if !matches_session && !matches_run {
            continue;
        }

        let _ = abort_running_task_handle(&task.id);

        let res = query(
            "UPDATE queued_tasks
             SET status = ?, claimed_by = NULL,
                 error = COALESCE(error, 'Linked session was deleted'),
                 completed_at = COALESCE(completed_at, ?), updated_at = ?
             WHERE id = ? AND status IN (?, ?)",
        )
        .bind(TASK_STATUS_CANCELLED)
        .bind(&now)
        .bind(&now)
        .bind(&task.id)
        .bind(TASK_STATUS_RUNNING)
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

        if res.rows_affected() > 0 {
            if let Ok(updated) = get_queued_task(db, &task.id).await {
                emit_task_updated(sink, &updated);
                cancelled.push(updated);
            }
        }
    }

    Ok(cancelled)
}

pub async fn link_queued_task_pr(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
    pr_url: &str,
    mark_done: bool,
) -> Result<QueuedTask, String> {
    let trimmed = pr_url.trim();
    if trimmed.is_empty() {
        return Err("PR URL cannot be empty".to_string());
    }
    let now = Utc::now();
    if mark_done {
        query(
            "UPDATE queued_tasks SET pr_url = ?, status = ?, completed_at = ?, updated_at = ? WHERE id = ?",
        )
        .bind(trimmed)
        .bind(TASK_STATUS_DONE)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    } else {
        query("UPDATE queued_tasks SET pr_url = ?, updated_at = ? WHERE id = ?")
            .bind(trimmed)
            .bind(&now)
            .bind(id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }
    let updated = get_queued_task(db, id).await?;
    emit_task_updated(sink, &updated);
    Ok(updated)
}

// ---------------------------------------------------------------------------
// Worktree Isolation, Diff Inspection & Approval / Merge
// ---------------------------------------------------------------------------

pub fn build_task_branch_name(task_id: &str, title: &str) -> String {
    let short_id: String = task_id.chars().take(8).collect();
    let slug: String = title
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .take(5)
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        format!("helix/task-{}", short_id)
    } else {
        format!("helix/task-{}-{}", short_id, slug)
    }
}

pub fn prepare_task_worktree(
    repo_dir: &str,
    task_id: &str,
    title: &str,
) -> Result<(String, String), String> {
    let branch = build_task_branch_name(task_id, title);
    service::create_git_worktree(repo_dir, &branch)
}

fn git_rev_parse_ref(dir: &str, reference: &str) -> Option<String> {
    let trimmed_dir = dir.trim();
    let trimmed_ref = reference.trim();
    if trimmed_dir.is_empty()
        || trimmed_ref.is_empty()
        || !std::path::Path::new(trimmed_dir).exists()
    {
        return None;
    }
    let out = git_cmd(trimmed_dir)
        .args(["rev-parse", "--verify", "--quiet", trimmed_ref])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

/// Automatically mark `needs_review` tasks as `done` (and safely clean up their worktree)
/// when their isolated worktree branch has commits that are already merged into the
/// project's target `HEAD` and the worktree has no uncommitted changes.
pub async fn reconcile_merged_needs_review_tasks(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    only_project_id: Option<&str>,
) -> Result<u64, String> {
    let candidates = if let Some(pid) = only_project_id {
        query_as::<_, QueuedTask>(
            "SELECT * FROM queued_tasks
             WHERE status = ? AND project_id = ?
               AND worktree_branch IS NOT NULL AND TRIM(worktree_branch) != ''",
        )
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query_as::<_, QueuedTask>(
            "SELECT * FROM queued_tasks
             WHERE status = ?
               AND worktree_branch IS NOT NULL AND TRIM(worktree_branch) != ''",
        )
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    };

    if candidates.is_empty() {
        return Ok(0);
    }

    let auto_cleanup_enabled = crate::ui_preferences::get_ui_settings(db)
        .await
        .auto_cleanup_merged_worktrees;

    let mut project_dirs: HashMap<String, String> = HashMap::new();
    let mut fetched_repos: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut reconciled_project_ids: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut reconciled = 0u64;

    for task in candidates {
        let Some(wt_branch) = task
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        else {
            continue;
        };

        let repo_dir = if let Some(cached) = project_dirs.get(&task.project_id) {
            cached.clone()
        } else {
            let dir = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
                .bind(&task.project_id)
                .fetch_optional(db)
                .await
                .ok()
                .flatten()
                .map(|p| p.working_dir)
                .unwrap_or_default();
            project_dirs.insert(task.project_id.clone(), dir.clone());
            dir
        };

        if repo_dir.trim().is_empty() || !std::path::Path::new(repo_dir.trim()).exists() {
            continue;
        }

        // Refresh remote default refs once per repository per reconciliation pass so
        // externally merged PRs (regular, squash, or rebase) on `origin/main` are detected
        // even before local `main` is pulled.
        if fetched_repos.insert(repo_dir.clone()) {
            let repo_fetch = repo_dir.clone();
            let _ = tokio::task::spawn_blocking(move || {
                crate::worktree::fetch_remote_default_refs(&repo_fetch);
            })
            .await;
        }

        let wt_path = task
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let base_commit = task
            .worktree_base_commit
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let had_recorded_changes = task
            .diff_summary_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<TaskDiffSummary>(raw).ok())
            .map(|summary| summary.files_changed > 0)
            .unwrap_or(false);

        let repo_c = repo_dir.clone();
        let wt_path_c = wt_path.clone();
        let branch_c = wt_branch.clone();
        let base_c = base_commit.clone();

        let (already_merged, worktree_cleaned) = tokio::task::spawn_blocking(move || {
            if let Some(ref wt) = wt_path_c {
                if !crate::worktree::is_worktree_clean(wt) {
                    return (false, false);
                }
            }

            let Some(branch_tip) = git_rev_parse_ref(&repo_c, &branch_c) else {
                return (false, false);
            };

            if !crate::worktree::is_branch_merged_into_target(&repo_c, &branch_c) {
                return (false, false);
            }

            // Guard against 0-commit branches: a freshly-created branch with no commits
            // is technically an ancestor of HEAD. Only auto-complete when we know the
            // branch actually had commits (moved past `worktree_base_commit`, or for
            // legacy tasks without `worktree_base_commit`, had recorded diff changes).
            let has_committed_work = match base_c.as_deref() {
                Some(base) => branch_tip != base,
                None => had_recorded_changes,
            };
            if !has_committed_work {
                return (false, false);
            }

            let cleaned = if auto_cleanup_enabled {
                if let Some(ref wt) = wt_path_c {
                    matches!(
                        crate::worktree::cleanup_worktree_if_safe(
                            &repo_c,
                            wt,
                            Some(&branch_c),
                            true,
                            true,
                        ),
                        Ok(
                            crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                                | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
                        )
                    )
                } else {
                    false
                }
            } else {
                false
            };

            (true, cleaned)
        })
        .await
        .unwrap_or((false, false));

        if !already_merged {
            continue;
        }

        let now = Utc::now();
        let res = if worktree_cleaned {
            query(
                "UPDATE queued_tasks
                 SET status = ?, worktree_path = NULL,
                     completed_at = COALESCE(completed_at, ?), updated_at = ?
                 WHERE id = ? AND status = ?",
            )
            .bind(TASK_STATUS_DONE)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(TASK_STATUS_NEEDS_REVIEW)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        } else {
            query(
                "UPDATE queued_tasks
                 SET status = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
                 WHERE id = ? AND status = ?",
            )
            .bind(TASK_STATUS_DONE)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(TASK_STATUS_NEEDS_REVIEW)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        };

        if res.rows_affected() > 0 {
            reconciled += 1;
            reconciled_project_ids.insert(task.project_id.clone());
            if let Ok(updated) = get_queued_task(db, &task.id).await {
                emit_task_updated(sink, &updated);
            }
        }
    }

    let _ = reconciled_project_ids;
    Ok(reconciled)
}

/// Reconcile `needs_review` queued tasks linked to a merged PR (by PR number in `pr_url`)
/// and run git branch merge reconciliation for the project (DB + task/inbox events).
pub async fn reconcile_tasks_for_merged_pr_db(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: &str,
    pr_number: u64,
) -> Result<u64, String> {
    let candidates = query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks WHERE project_id = ? AND status = ?",
    )
    .bind(project_id)
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let suffix = format!("/{}", pr_number);
    let mut reconciled = 0u64;
    let project_dir = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|p| p.working_dir)
        .unwrap_or_default();

    let auto_cleanup_enabled = crate::ui_preferences::get_ui_settings(db)
        .await
        .auto_cleanup_merged_worktrees;

    for task in candidates {
        let pr_matches = task.pr_url.as_deref().is_some_and(|raw| {
            let trimmed = raw.trim().trim_end_matches('/');
            trimmed.ends_with(&suffix)
        });
        if !pr_matches {
            continue;
        }

        let worktree_cleaned = if !auto_cleanup_enabled {
            false
        } else if let Some(ref wt_path) = task
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !project_dir.trim().is_empty() && std::path::Path::new(project_dir.trim()).exists() {
                let repo = project_dir.clone();
                let wt = (*wt_path).to_string();
                let br = task.worktree_branch.clone();
                tokio::task::spawn_blocking(move || {
                    matches!(
                        crate::worktree::cleanup_worktree_if_safe(
                            &repo,
                            &wt,
                            br.as_deref(),
                            false,
                            true,
                        ),
                        Ok(
                            crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                                | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
                        )
                    )
                })
                .await
                .unwrap_or(false)
            } else {
                false
            }
        } else {
            false
        };

        let now = Utc::now();
        let res = if worktree_cleaned {
            query(
                "UPDATE queued_tasks
                 SET status = ?, worktree_path = NULL,
                     completed_at = COALESCE(completed_at, ?), updated_at = ?
                 WHERE id = ? AND status = ?",
            )
            .bind(TASK_STATUS_DONE)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(TASK_STATUS_NEEDS_REVIEW)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        } else {
            query(
                "UPDATE queued_tasks
                 SET status = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
                 WHERE id = ? AND status = ?",
            )
            .bind(TASK_STATUS_DONE)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(TASK_STATUS_NEEDS_REVIEW)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        };
        if res.rows_affected() > 0 {
            reconciled += 1;
            if let Ok(updated) = get_queued_task(db, &task.id).await {
                emit_task_updated(sink, &updated);
            }
        }
    }

    let git_reconciled = reconcile_merged_needs_review_tasks(db, sink, Some(project_id))
        .await
        .unwrap_or(0);
    Ok(reconciled + git_reconciled)
}

/// Reconcile `needs_review` queued tasks linked to a merged PR (by PR number in `pr_url`)
/// and run git branch merge reconciliation for the project, emitting `project:activity_updated`
/// whenever any task transitions to `done`.
pub async fn reconcile_tasks_for_merged_pr(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: &str,
    pr_number: u64,
) -> Result<u64, String> {
    let total = reconcile_tasks_for_merged_pr_db(db, sink, project_id, pr_number).await?;
    if total > 0 {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, project_id).await;
    }
    Ok(total)
}

pub fn collect_worktree_diff(
    task_id: &str,
    dir: &str,
    branch: Option<String>,
) -> Result<TaskDiffDetail, String> {
    if dir.trim().is_empty() || !std::path::Path::new(dir).exists() {
        return Ok(TaskDiffDetail {
            task_id: task_id.to_string(),
            branch: branch.clone(),
            worktree_path: Some(dir.to_string()),
            summary: TaskDiffSummary {
                files_changed: 0,
                insertions: 0,
                deletions: 0,
                branch,
                worktree_path: Some(dir.to_string()),
            },
            files: Vec::new(),
        });
    }

    let status_out = git_cmd(dir)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("Failed to run git status: {}", e))?;
    let status_text = String::from_utf8_lossy(&status_out.stdout);

    let mut files: Vec<TaskDiffFile> = Vec::new();
    let mut total_ins = 0usize;
    let mut total_del = 0usize;

    // Parse numstat for tracked changes against HEAD
    let numstat_out = git_cmd(dir)
        .args(["diff", "--numstat", "HEAD"])
        .output()
        .ok();
    let mut stat_map: HashMap<String, (usize, usize)> = HashMap::new();
    if let Some(out) = numstat_out {
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 3 {
                let ins = parts[0].parse::<usize>().unwrap_or(0);
                let del = parts[1].parse::<usize>().unwrap_or(0);
                stat_map.insert(parts[2].to_string(), (ins, del));
            }
        }
    }

    for line in status_text.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].trim();
        let path = line[3..].trim().trim_matches('"').to_string();
        if path.is_empty() {
            continue;
        }
        let status_label = match code {
            "??" | "A" | "AM" => "added",
            "D" => "deleted",
            "R" => "renamed",
            _ => "modified",
        }
        .to_string();

        let (ins, del, patch) = if code == "??" {
            let full_path = std::path::Path::new(dir).join(&path);
            let content = std::fs::read_to_string(&full_path).unwrap_or_default();
            let line_count = content.lines().count();
            let mut synthetic = format!("--- /dev/null\n+++ b/{}\n@@ -0,0 +1,{} @@\n", path, line_count);
            for l in content.lines().take(400) {
                synthetic.push('+');
                synthetic.push_str(l);
                synthetic.push('\n');
            }
            (line_count, 0, synthetic)
        } else {
            let diff_out = git_cmd(dir)
                .args(["diff", "HEAD", "--", &path])
                .output()
                .ok();
            let patch_str = diff_out
                .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                .unwrap_or_default();
            let (i, d) = stat_map.get(&path).copied().unwrap_or((0, 0));
            (i, d, patch_str)
        };

        total_ins += ins;
        total_del += del;
        files.push(TaskDiffFile {
            path,
            status: status_label,
            insertions: ins,
            deletions: del,
            patch,
        });
    }

    // If working tree is clean, check if commits exist on the worktree branch ahead of base HEAD
    if files.is_empty() {
        if let Some(ref br) = branch {
            let log_diff = git_cmd(dir)
                .args(["diff", "--numstat", "HEAD~1..HEAD"])
                .output()
                .ok();
            if let Some(out) = log_diff {
                if out.status.success() {
                    for line in String::from_utf8_lossy(&out.stdout).lines() {
                        let parts: Vec<&str> = line.split('\t').collect();
                        if parts.len() >= 3 {
                            let ins = parts[0].parse::<usize>().unwrap_or(0);
                            let del = parts[1].parse::<usize>().unwrap_or(0);
                            let path = parts[2].to_string();
                            let patch_str = git_cmd(dir)
                                .args(["diff", "HEAD~1..HEAD", "--", &path])
                                .output()
                                .ok()
                                .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                                .unwrap_or_default();
                            total_ins += ins;
                            total_del += del;
                            files.push(TaskDiffFile {
                                path,
                                status: format!("committed ({})", br),
                                insertions: ins,
                                deletions: del,
                                patch: patch_str,
                            });
                        }
                    }
                }
            }
        }
    }

    let summary = TaskDiffSummary {
        files_changed: files.len(),
        insertions: total_ins,
        deletions: total_del,
        branch: branch.clone(),
        worktree_path: Some(dir.to_string()),
    };

    Ok(TaskDiffDetail {
        task_id: task_id.to_string(),
        branch,
        worktree_path: Some(dir.to_string()),
        summary,
        files,
    })
}

pub async fn get_queued_task_diff(db: &Db, task_id: &str) -> Result<TaskDiffDetail, String> {
    let task = get_queued_task(db, task_id).await?;
    let dir = if let Some(ref wt) = task.worktree_path {
        wt.clone()
    } else {
        let project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(&task.project_id)
            .fetch_one(db)
            .await
            .map_err(|e| e.to_string())?;
        project.working_dir
    };
    collect_worktree_diff(&task.id, &dir, task.worktree_branch)
}

pub async fn approve_queued_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: &str,
    merge_worktree: bool,
) -> Result<QueuedTask, String> {
    let task = get_queued_task(db, task_id).await?;

    if let Some(ref run_id) = task.teamwork_run_id {
        if let Ok(run) = teamwork::get_teamwork_run(db, run_id).await {
            if !teamwork::engine::is_terminal_run_status(&run.status) {
                return Err(format!(
                    "Cannot approve task while linked teamwork run {} is still {}",
                    run.id, run.status
                ));
            }
        }
    }

    if merge_worktree {
        if let (Some(wt_path), Some(wt_branch)) =
            (task.worktree_path.as_deref(), task.worktree_branch.as_deref())
        {
            let project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
                .bind(&task.project_id)
                .fetch_one(db)
                .await
                .map_err(|e| e.to_string())?;

            // Stage & commit uncommitted changes inside the worktree before merging,
            // if the worktree directory still exists on disk.
            if std::path::Path::new(wt_path).exists() {
                let status_out = git_cmd(wt_path)
                    .args(["status", "--porcelain"])
                    .output()
                    .map_err(|e| format!("Failed to check worktree status: {}", e))?;
                if !String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
                    let add_out = git_cmd(wt_path)
                        .args(["add", "-A"])
                        .output()
                        .map_err(|e| format!("Failed to stage worktree changes: {}", e))?;
                    if !add_out.status.success() {
                        return Err(format!(
                            "git add failed in worktree: {}",
                            String::from_utf8_lossy(&add_out.stderr)
                        ));
                    }
                    let short_id: String = task.id.chars().take(8).collect();
                    let commit_msg = format!("task({}): {}", short_id, task.title);
                    let commit_out = git_cmd(wt_path)
                        .args(["commit", "-m", &commit_msg])
                        .output()
                        .map_err(|e| format!("Failed to commit worktree changes: {}", e))?;
                    if !commit_out.status.success() {
                        return Err(format!(
                            "git commit failed in worktree: {}",
                            String::from_utf8_lossy(&commit_out.stderr)
                        ));
                    }
                }
            }

            // Merge the branch if it still exists and is not already merged into HEAD.
            // If the branch was already removed externally, prune worktree metadata and
            // allow approval to succeed cleanly rather than leaving the task stuck.
            let branch_exists = git_rev_parse_ref(&project.working_dir, wt_branch).is_some();
            if branch_exists
                && !crate::worktree::is_branch_merged_into_target(&project.working_dir, wt_branch)
            {
                let merge_out = git_cmd(&project.working_dir)
                    .args([
                        "merge",
                        "--no-ff",
                        wt_branch,
                        "-m",
                        &format!("Merge task: {}", task.title),
                    ])
                    .output()
                    .map_err(|e| format!("Failed to merge worktree branch: {}", e))?;
                if !merge_out.status.success() {
                    return Err(format!(
                        "git merge failed: {}",
                        String::from_utf8_lossy(&merge_out.stderr).trim()
                    ));
                }
            }

            let repo = project.working_dir.clone();
            let wt = wt_path.to_string();
            let br = wt_branch.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = crate::worktree::remove_worktree_and_prune(
                    &repo,
                    &wt,
                    Some(&br),
                    true,
                    true,
                );
            })
            .await;

            let _ = query("UPDATE queued_tasks SET worktree_path = NULL WHERE id = ?")
                .bind(task_id)
                .execute(db)
                .await;
        }
    } else if let Some(wt_path) = task
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(project) = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(&task.project_id)
            .fetch_one(db)
            .await
        {
            if !project.working_dir.trim().is_empty() {
                let repo = project.working_dir.clone();
                let wt = wt_path.to_string();
                let br = task.worktree_branch.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    crate::worktree::cleanup_worktree_if_safe(
                        &repo,
                        &wt,
                        br.as_deref(),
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
                    let _ = query("UPDATE queued_tasks SET worktree_path = NULL WHERE id = ?")
                        .bind(task_id)
                        .execute(db)
                        .await;
                }
            }
        }
    }

    let now = Utc::now();
    query(
        "UPDATE queued_tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(TASK_STATUS_DONE)
    .bind(&now)
    .bind(&now)
    .bind(task_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = get_queued_task(db, task_id).await?;
    emit_task_updated(sink, &updated);
    Ok(updated)
}

// ---------------------------------------------------------------------------
// Task Execution & Background Queue Runner
// ---------------------------------------------------------------------------

async fn insert_session_message(
    db: &Db,
    session_id: &str,
    role: &str,
    content: &str,
    render_markdown: bool,
) {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let metadata_json = if role == "user" {
        crate::service::agent_prompt_metadata_json(render_markdown)
    } else {
        None
    };
    let _ = query(
        "INSERT INTO messages (id, session_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(metadata_json)
    .bind(&now)
    .execute(db)
    .await;
}

async fn mark_task_needs_review(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: &str,
    summary: String,
    diff_summary_json: Option<String>,
) {
    let now = Utc::now();
    let _ = query(
        "UPDATE queued_tasks
         SET status = ?, result_summary = ?, diff_summary_json = COALESCE(?, diff_summary_json),
             error = NULL, claimed_by = NULL, completed_at = ?, updated_at = ?
         WHERE id = ? AND status = ?",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(&summary)
    .bind(&diff_summary_json)
    .bind(&now)
    .bind(&now)
    .bind(task_id)
    .bind(TASK_STATUS_RUNNING)
    .execute(db)
    .await;

    if let Ok(updated) = get_queued_task(db, task_id).await {
        emit_task_updated(sink, &updated);
    }
}

async fn mark_task_failed_or_retry(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: &str,
    err_msg: String,
) {
    let Ok(task) = get_queued_task(db, task_id).await else {
        return;
    };
    if task.status != TASK_STATUS_RUNNING {
        return;
    }
    let now = Utc::now();
    if task.attempt_count <= task.max_retries {
        let _ = query(
            "UPDATE queued_tasks
             SET status = ?, claimed_by = NULL, claimed_at = NULL,
                 error = ?, updated_at = ?
             WHERE id = ? AND status = ?",
        )
        .bind(TASK_STATUS_QUEUED)
        .bind(&err_msg)
        .bind(&now)
        .bind(task_id)
        .bind(TASK_STATUS_RUNNING)
        .execute(db)
        .await;
    } else {
        let _ = query(
            "UPDATE queued_tasks
             SET status = ?, claimed_by = NULL, error = ?, completed_at = ?, updated_at = ?
             WHERE id = ? AND status = ?",
        )
        .bind(TASK_STATUS_FAILED)
        .bind(&err_msg)
        .bind(&now)
        .bind(&now)
        .bind(task_id)
        .bind(TASK_STATUS_RUNNING)
        .execute(db)
        .await;
    }

    if let Ok(updated) = get_queued_task(db, task_id).await {
        emit_task_updated(sink, &updated);
    }
}

async fn build_teamwork_completion_summary(db: &Db, run: &teamwork::TeamworkRun) -> String {
    if let Ok(Some(content)) = query_scalar::<_, String>(
        "SELECT content FROM messages
         WHERE session_id = ? AND role = 'assistant'
         ORDER BY created_at DESC
         LIMIT 1",
    )
    .bind(&run.session_id)
    .fetch_optional(db)
    .await
    {
        if !content.trim().is_empty() {
            return truncate_summary(&content, 500);
        }
    }

    if let Ok(tasks) = teamwork::list_teamwork_tasks(db, &run.id).await {
        let summaries: Vec<String> = tasks
            .iter()
            .filter_map(|t| {
                t.result_summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("{}: {}", t.task_key, s))
            })
            .collect();
        if !summaries.is_empty() {
            return truncate_summary(&summaries.join("\n"), 500);
        }
    }

    format!("Teamwork run {} completed.", run.id)
}

/// Synchronize any `running` queued task linked to `run` once `run` reaches a terminal
/// state (`completed`, `failed`, or `cancelled`).
pub async fn sync_queued_task_for_teamwork_run(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &teamwork::TeamworkRun,
) -> Result<Option<QueuedTask>, String> {
    if !teamwork::engine::is_terminal_run_status(&run.status) {
        return Ok(None);
    }

    let linked_tasks = query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks WHERE teamwork_run_id = ? AND status = ?",
    )
    .bind(&run.id)
    .bind(TASK_STATUS_RUNNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    if linked_tasks.is_empty() {
        return Ok(None);
    }

    let mut last_updated: Option<QueuedTask> = None;

    for task in linked_tasks {
        unregister_task_handle(&task.id);

        match run.status.as_str() {
            "completed" => {
                let effective_dir = if let Some(wt) = task
                    .worktree_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    wt.to_string()
                } else {
                    query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
                        .bind(&task.project_id)
                        .fetch_optional(db)
                        .await
                        .ok()
                        .flatten()
                        .map(|p| p.working_dir)
                        .unwrap_or_default()
                };

                let task_id_c = task.id.clone();
                let dir_c = effective_dir.clone();
                let branch_c = task.worktree_branch.clone();
                let diff_json = tokio::task::spawn_blocking(move || {
                    collect_worktree_diff(&task_id_c, &dir_c, branch_c)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|d| serde_json::to_string(&d.summary).ok());

                let summary = build_teamwork_completion_summary(db, run).await;
                mark_task_needs_review(db, sink, &task.id, summary, diff_json).await;
            }
            "failed" => {
                let err_msg = run
                    .error
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("Teamwork run {} failed.", run.id));
                mark_task_failed_or_retry(db, sink, &task.id, err_msg).await;
            }
            "cancelled" => {
                let now = Utc::now();
                let err_msg = run
                    .error
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "Teamwork run cancelled".to_string());
                let _ = query(
                    "UPDATE queued_tasks
                     SET status = ?, claimed_by = NULL, error = COALESCE(error, ?),
                         completed_at = ?, updated_at = ?
                     WHERE id = ? AND status = ?",
                )
                .bind(TASK_STATUS_CANCELLED)
                .bind(&err_msg)
                .bind(&now)
                .bind(&now)
                .bind(&task.id)
                .bind(TASK_STATUS_RUNNING)
                .execute(db)
                .await;
                if let Ok(updated) = get_queued_task(db, &task.id).await {
                    emit_task_updated(sink, &updated);
                }
            }
            _ => {}
        }

        if let Ok(updated) = get_queued_task(db, &task.id).await {
            last_updated = Some(updated);
        }
    }

    Ok(last_updated)
}

/// Reconcile any `running` queued tasks whose linked teamwork run has already reached
/// a terminal state (`completed`, `failed`, `cancelled`).
pub async fn reconcile_terminal_teamwork_queued_tasks(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<u64, String> {
    let terminal_runs = query_as::<_, teamwork::TeamworkRun>(
        "SELECT DISTINCT tr.* FROM teamwork_runs tr
         INNER JOIN queued_tasks qt ON qt.teamwork_run_id = tr.id
         WHERE qt.status = ?
           AND tr.status IN ('completed', 'failed', 'cancelled')",
    )
    .bind(TASK_STATUS_RUNNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut synced = 0u64;
    for run in terminal_runs {
        if sync_queued_task_for_teamwork_run(db, sink, &run)
            .await?
            .is_some()
        {
            synced += 1;
        }
    }
    Ok(synced)
}

async fn execute_claimed_task(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    task: QueuedTask,
) {
    let project = match query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&task.project_id)
        .fetch_one(&db)
        .await
    {
        Ok(p) => p,
        Err(err) => {
            mark_task_failed_or_retry(
                &db,
                sink.as_ref(),
                &task.id,
                format!("Project not found: {}", err),
            )
            .await;
            unregister_task_handle(&task.id);
            return;
        }
    };

    let mut effective_dir = project.working_dir.clone();
    let mut wt_path_opt = task.worktree_path.clone();
    let mut wt_branch_opt = task.worktree_branch.clone();

    if task.use_worktree && task.target_node_id.is_none() && wt_path_opt.is_none() {
        match prepare_task_worktree(&project.working_dir, &task.id, &task.title) {
            Ok((wt_path, wt_branch)) => {
                let base_commit = git_rev_parse_ref(&wt_path, "HEAD");
                effective_dir = wt_path.clone();
                wt_path_opt = Some(wt_path.clone());
                wt_branch_opt = Some(wt_branch.clone());
                let _ = query(
                    "UPDATE queued_tasks SET worktree_path = ?, worktree_branch = ?, worktree_base_commit = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&wt_path)
                .bind(&wt_branch)
                .bind(&base_commit)
                .bind(Utc::now())
                .bind(&task.id)
                .execute(&db)
                .await;
            }
            Err(err) => {
                mark_task_failed_or_retry(
                    &db,
                    sink.as_ref(),
                    &task.id,
                    format!("Failed to create isolated git worktree: {}", err),
                )
                .await;
                unregister_task_handle(&task.id);
                return;
            }
        }
    } else if let Some(ref existing_wt) = wt_path_opt {
        effective_dir = existing_wt.clone();
    }

    let session_title = format!("[Task] {}", task.title);
    let session = match service::create_session(
        &db,
        Some(task.project_id.clone()),
        session_title,
        task.agent_connection_id.clone(),
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            mark_task_failed_or_retry(
                &db,
                sink.as_ref(),
                &task.id,
                format!("Failed to create task session: {}", err),
            )
            .await;
            unregister_task_handle(&task.id);
            return;
        }
    };

    if let (Some(wt_path), Some(wt_branch)) = (&wt_path_opt, &wt_branch_opt) {
        let _ = query("UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
            .bind(wt_path)
            .bind(wt_branch)
            .bind(&session.id)
            .execute(&db)
            .await;
    }

    let _ = query("UPDATE queued_tasks SET session_id = ?, updated_at = ? WHERE id = ?")
        .bind(&session.id)
        .bind(Utc::now())
        .bind(&task.id)
        .execute(&db)
        .await;
    if let Ok(updated_task) = get_queued_task(&db, &task.id).await {
        emit_task_updated(sink.as_ref(), &updated_task);
    }

    insert_session_message(&db, &session.id, "user", &task.prompt, task.render_markdown).await;
    let config_overrides: HashMap<String, String> =
        serde_json::from_str(&task.config_options_json).unwrap_or_default();

    // 1. Remote Worker dispatch
    if let Some(ref node_id) = task.target_node_id {
        let delegate_input = DelegateRemoteTaskInput {
            parent_session_id: session.id.clone(),
            target_node_id: node_id.clone(),
            prompt: task.prompt.clone(),
            title: Some(task.title.clone()),
            agent_connection_id: task.agent_connection_id.clone(),
            use_worktree: task.use_worktree,
            keep_alive: false,
            auto_approve: true,
            config_options: config_overrides,
            detach: false,
            propagate_skills: None,
            render_markdown: task.render_markdown,
        };
        match delegate_remote_task(sink.clone(), &db, &acp_manager, delegate_input).await {
            Ok(res) => {
                let _ = query("UPDATE queued_tasks SET remote_task_id = ? WHERE id = ?")
                    .bind(&res.remote_task_id)
                    .bind(&task.id)
                    .execute(&db)
                    .await;
                if !res.output.trim().is_empty() {
                    insert_session_message(&db, &session.id, "assistant", &res.output, false).await;
                }
                if res.status == "completed" {
                    mark_task_needs_review(
                        &db,
                        sink.as_ref(),
                        &task.id,
                        truncate_summary(&res.output, 500),
                        None,
                    )
                    .await;
                } else {
                    mark_task_failed_or_retry(
                        &db,
                        sink.as_ref(),
                        &task.id,
                        res.error
                            .unwrap_or_else(|| format!("Remote worker failed ({})", res.status)),
                    )
                    .await;
                }
            }
            Err(err) => {
                mark_task_failed_or_retry(&db, sink.as_ref(), &task.id, err).await;
            }
        }
        unregister_task_handle(&task.id);
        return;
    }

    // 2. Teamwork preset run
    if task.execution_mode == EXECUTION_MODE_TEAMWORK {
        let tw_input = StartTeamworkRunInput {
            session_id: session.id.clone(),
            goal_prompt: task.prompt.clone(),
            preset_id: task.team_preset_id.clone(),
            roles: None,
            max_parallel_workers: None,
            max_retries: None,
            auto_run_plan: Some(true),
            auto_approve_workers: Some(true),
            auto_merge_worktrees: None,
            auto_roles: task.team_preset_id.is_none(),
            inherited_config_options: if config_overrides.is_empty() {
                None
            } else {
                Some(config_overrides)
            },
            render_markdown: task.render_markdown,
        };
        match teamwork::engine::start_teamwork_run(
            sink.clone(),
            db.clone(),
            acp_manager.clone(),
            tw_input,
        )
        .await
        {
            Ok(tw_run) => {
                let _ = query("UPDATE queued_tasks SET teamwork_run_id = ?, updated_at = ? WHERE id = ?")
                    .bind(&tw_run.id)
                    .bind(Utc::now())
                    .bind(&task.id)
                    .execute(&db)
                    .await;
                let updated_task = get_queued_task(&db, &task.id).await.ok();
                if let Some(ref updated) = updated_task {
                    emit_task_updated(sink.as_ref(), updated);
                }
                let latest_run = teamwork::get_teamwork_run(&db, &tw_run.id)
                    .await
                    .unwrap_or(tw_run);
                if updated_task
                    .as_ref()
                    .map(|t| t.status == TASK_STATUS_CANCELLED)
                    .unwrap_or(false)
                {
                    // Guard: if the queued task was cancelled while `start_teamwork_run` was
                    // awaiting, cancel the newly-created non-terminal teamwork run to avoid orphans.
                    if !teamwork::engine::is_terminal_run_status(&latest_run.status) {
                        let _ = teamwork::engine::cancel_teamwork_run(
                            sink.clone(),
                            db.clone(),
                            acp_manager.clone(),
                            latest_run.id.clone(),
                        )
                        .await;
                    }
                } else if teamwork::engine::is_terminal_run_status(&latest_run.status) {
                    // Race guard: if the teamwork run already reached a terminal state before
                    // `teamwork_run_id` was persisted on the queued task, reconcile immediately.
                    let _ = sync_queued_task_for_teamwork_run(&db, sink.as_ref(), &latest_run).await;
                }
            }
            Err(err) => {
                mark_task_failed_or_retry(&db, sink.as_ref(), &task.id, err).await;
            }
        }
        unregister_task_handle(&task.id);
        return;
    }

    // 3. Direct headless ACP execution in isolated worktree
    let agent = match service::resolve_agent_by_id_or_name(
        &db,
        task.agent_connection_id
            .as_deref()
            .or(session.agent_connection_id.as_deref()),
    )
    .await
    {
        Ok(a) => a,
        Err(err) => {
            mark_task_failed_or_retry(&db, sink.as_ref(), &task.id, err).await;
            unregister_task_handle(&task.id);
            return;
        }
    };

    match service::run_headless_acp_prompt(
        &db,
        &acp_manager.secret_store,
        &agent,
        effective_dir.clone(),
        task.prompt.clone(),
        HeadlessPermissionPolicy::AllowAll,
        config_overrides,
        Duration::from_secs(TASK_EXECUTION_TIMEOUT_SECS),
        |_| {},
    )
    .await
    {
        Ok(res) => {
            if !res.output_text.trim().is_empty() {
                insert_session_message(&db, &session.id, "assistant", &res.output_text, false).await;
            }
            let diff_json = collect_worktree_diff(&task.id, &effective_dir, wt_branch_opt)
                .ok()
                .and_then(|d| serde_json::to_string(&d.summary).ok());
            mark_task_needs_review(
                &db,
                sink.as_ref(),
                &task.id,
                truncate_summary(&res.output_text, 500),
                diff_json,
            )
            .await;
        }
        Err(err) => {
            mark_task_failed_or_retry(&db, sink.as_ref(), &task.id, err).await;
        }
    }

    unregister_task_handle(&task.id);
}

/// Claim and spawn up to available concurrency slots for a specific project (or all projects with queued tasks).
/// Non-destructively skips projects where `lifecycle_status != 'active'` when auto-starting
/// (or running a global tick), and respects the global pause flag when `!ignore_auto_start`.
pub async fn process_task_queue_tick(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    only_project_id: Option<String>,
    ignore_auto_start: bool,
) -> Result<Vec<QueuedTask>, String> {
    let tw_reconciled = reconcile_terminal_teamwork_queued_tasks(&db, sink.as_ref())
        .await
        .unwrap_or(0);
    let merged_reconciled =
        reconcile_merged_needs_review_tasks(&db, sink.as_ref(), only_project_id.as_deref())
            .await
            .unwrap_or(0);
    if tw_reconciled > 0 || merged_reconciled > 0 {
        if let Some(ref pid) = only_project_id {
            crate::activity::emit_project_activity_updated(&db, &acp_manager, sink.as_ref(), pid)
                .await;
        } else {
            crate::activity::emit_all_projects_activity_updated(&db, &acp_manager, sink.as_ref())
                .await;
        }
    }

    if !ignore_auto_start && is_global_task_queue_paused(&db).await {
        return Ok(Vec::new());
    }

    let is_global_tick = only_project_id.is_none();
    let project_ids: Vec<String> = if let Some(pid) = only_project_id {
        vec![pid]
    } else {
        query_scalar::<_, String>(
            "SELECT DISTINCT project_id FROM queued_tasks WHERE status = ?",
        )
        .bind(TASK_STATUS_QUEUED)
        .fetch_all(&db)
        .await
        .map_err(|e| e.to_string())?
    };

    let claimer_id = format!("helix-queue-{}", std::process::id());
    let mut started = Vec::new();

    for pid in project_ids {
        if (!ignore_auto_start || is_global_tick) && !crate::db::is_project_active(&db, &pid).await? {
            continue;
        }
        let cfg = get_project_task_queue_config(&db, &pid).await?;
        if !ignore_auto_start && !cfg.auto_start {
            continue;
        }
        loop {
            match claim_next_queued_task(&db, &pid, &claimer_id, cfg.max_concurrency).await? {
                Some(task) => {
                    emit_task_updated(sink.as_ref(), &task);
                    crate::activity::emit_project_activity_updated(
                        &db,
                        &acp_manager,
                        sink.as_ref(),
                        &pid,
                    )
                    .await;
                    started.push(task.clone());
                    let task_id = task.id.clone();
                    let db_c = db.clone();
                    let acp_c = acp_manager.clone();
                    let sink_c = sink.clone();
                    let handle = tokio::spawn(async move {
                        let pid_c = task.project_id.clone();
                        execute_claimed_task(db_c.clone(), acp_c.clone(), sink_c.clone(), task)
                            .await;
                        crate::activity::emit_project_activity_updated(
                            &db_c,
                            &acp_c,
                            sink_c.as_ref(),
                            &pid_c,
                        )
                        .await;
                    });
                    register_task_handle(&task_id, handle.abort_handle());
                }
                None => break,
            }
        }
    }

    Ok(started)
}

/// Spawn the background unattended task queue runner (used in both `helix-server` and desktop `src-tauri`).
pub fn spawn_task_queue_runner(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) {
    tokio::spawn(async move {
        if let Err(err) = reconcile_interrupted_queued_tasks(&db).await {
            eprintln!(
                "[helix] Warning: failed to reconcile interrupted queued tasks: {}",
                err
            );
        }
        let mut interval = tokio::time::interval(Duration::from_secs(QUEUE_POLL_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            if let Err(err) = process_task_queue_tick(
                db.clone(),
                acp_manager.clone(),
                sink.clone(),
                None,
                false,
            )
            .await
            {
                eprintln!("[helix] Warning: task queue tick failed: {}", err);
            }
        }
    });
}
