use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as, query_scalar};

use crate::db::Db;
use crate::events::EventSink;
use crate::models::{Project, Session, PROJECT_LIFECYCLE_ARCHIVED, PROJECT_LIFECYCLE_PAUSED};
use crate::notifications::{
    dismiss_notification, emit_inbox_updated, get_notification, is_session_currently_snoozed,
    Notification, EVENT_NOTIFICATION_UPDATED, NOTIFICATION_URGENCY_ACTION_NEEDED,
};
use crate::service::{self, AcpSessionManager};
use crate::task_queue::{
    is_global_task_queue_paused, set_global_task_queue_paused as set_global_paused_setting,
    ProjectTaskQueueConfig, QueuedTask, TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_QUEUED,
    TASK_STATUS_RUNNING,
};

pub const EVENT_PROJECT_ACTIVITY_UPDATED: &str = "project:activity_updated";
pub const EVENT_TASK_QUEUE_GLOBAL_STATE_UPDATED: &str = "task-queue-global-state-updated";
pub const EVENT_CAPTAIN_CARD_ACTED: &str = "captain-card-acted";

pub use crate::teamwork::{
    WorkflowGateActionOption, WorkflowGateArtifactPreview, WorkflowGateAvailableActions,
    WorkflowGatePayload as WorkflowApprovalGateActionPayload, WorkflowGateSummaryPill,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ActedCaptainCardRecord {
    pub session_id: String,
    pub message_id: String,
    pub acted_at: i64,
    pub selected_label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectHealthState {
    NeedsYou,
    Busy,
    QueuedPaused,
    Idle,
    Paused,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionNeededKind {
    PendingPermission,
    WorkflowApprovalGate,
    PendingQuestion,
    TeamworkBlocked,
    TaskNeedsReview,
    AgentNotification,
}

impl ActionNeededKind {
    fn sort_priority(self) -> u8 {
        match self {
            ActionNeededKind::PendingPermission => 0,
            ActionNeededKind::WorkflowApprovalGate => 1,
            ActionNeededKind::PendingQuestion => 2,
            ActionNeededKind::TeamworkBlocked => 3,
            ActionNeededKind::AgentNotification => 4,
            ActionNeededKind::TaskNeedsReview => 5,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionNeededItem {
    pub id: String,
    pub kind: ActionNeededKind,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_accent_color: Option<String>,
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    pub created_at: DateTime<Utc>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozedSessionBrief {
    pub session_id: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub title: String,
    pub snoozed_until: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxSummary {
    pub action_needed_count: usize,
    pub unread_notifications_count: usize,
    pub total_badge_count: usize,
    pub snoozed_sessions_count: usize,
    pub action_needed: Vec<ActionNeededItem>,
    pub snoozed_sessions: Vec<SnoozedSessionBrief>,
    #[serde(default)]
    pub dismissed_action_item_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerQuestionResult {
    pub session_id: String,
    pub message_id: String,
    pub answered: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyNotificationResult {
    pub notification: Notification,
    pub session_id: String,
    pub message_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionBrief {
    pub session_id: String,
    pub title: String,
    pub is_teamwork: bool,
    pub has_pending_permission: bool,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub teamwork_run_id: Option<String>,
    #[serde(default)]
    pub teamwork_run_status: Option<String>,
    #[serde(default)]
    pub teamwork_task_key: Option<String>,
    #[serde(default)]
    pub teamwork_role: Option<String>,
    #[serde(default)]
    pub teamwork_task_status: Option<String>,
    #[serde(default)]
    pub is_queued: bool,
    #[serde(default)]
    pub queue_item_id: Option<String>,
    #[serde(default)]
    pub queue_position: Option<usize>,
    #[serde(default)]
    pub queue_reason: Option<String>,
    #[serde(default)]
    pub queue_reason_detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBrief {
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub session_id: Option<String>,
    pub worktree_branch: Option<String>,
    pub pr_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermissionBrief {
    pub request_id: String,
    pub session_id: String,
    pub project_id: Option<String>,
    pub tool_name: String,
    pub event_payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyWorkstreamBrief {
    pub session_id: String,
    pub parent_session_id: String,
    pub title: String,
    pub worktree_branch: Option<String>,
    pub worktree_path: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectActivitySummary {
    pub project_id: String,
    pub lifecycle_status: String,
    pub pinned: bool,
    pub group_name: Option<String>,
    pub sort_order: i64,
    pub accent_color: Option<String>,
    pub running_sessions_count: usize,
    #[serde(default)]
    pub queued_workstreams_count: usize,
    pub running_tasks_count: usize,
    pub queued_tasks_count: usize,
    pub needs_review_tasks_count: usize,
    pub pending_permissions_count: usize,
    #[serde(default)]
    pub workflow_gates_count: usize,
    pub pending_questions_count: usize,
    pub blocked_teamwork_count: usize,
    pub action_notifications_count: usize,
    pub needs_attention_count: usize,
    pub ready_workstreams_count: usize,
    pub last_activity_at: DateTime<Utc>,
    pub auto_start: bool,
    pub max_concurrency: i64,
    pub health_state: ProjectHealthState,
    pub active_sessions: Vec<ActiveSessionBrief>,
    pub running_tasks: Vec<TaskBrief>,
    pub needs_review_tasks: Vec<TaskBrief>,
    pub pending_permissions: Vec<PendingPermissionBrief>,
    pub ready_workstreams: Vec<ReadyWorkstreamBrief>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossProjectQueuedTask {
    #[serde(flatten)]
    pub task: QueuedTask,
    pub project_name: String,
    pub project_lifecycle_status: String,
    pub project_accent_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTaskQueueState {
    pub global_paused: bool,
}

pub fn derive_project_health_state(
    lifecycle_status: &str,
    needs_attention_count: usize,
    running_sessions_count: usize,
    running_tasks_count: usize,
    queued_tasks_count: usize,
    auto_start: bool,
    global_queue_paused: bool,
) -> ProjectHealthState {
    if lifecycle_status == PROJECT_LIFECYCLE_ARCHIVED {
        return ProjectHealthState::Archived;
    }
    if lifecycle_status == PROJECT_LIFECYCLE_PAUSED {
        return ProjectHealthState::Paused;
    }
    if needs_attention_count > 0 {
        return ProjectHealthState::NeedsYou;
    }
    if running_sessions_count > 0 || running_tasks_count > 0 {
        return ProjectHealthState::Busy;
    }
    if queued_tasks_count > 0 && (!auto_start || global_queue_paused) {
        return ProjectHealthState::QueuedPaused;
    }
    ProjectHealthState::Idle
}

#[derive(Debug, sqlx::FromRow)]
struct PendingQuestionRow {
    message_id: String,
    session_id: String,
    content: String,
    created_at: DateTime<Utc>,
}

#[derive(Debug, sqlx::FromRow)]
struct BlockedTeamworkRow {
    task_id: String,
    run_id: String,
    task_key: String,
    title: String,
    assigned_role: String,
    task_status: String,
    node_kind: String,
    node_config_json: Option<String>,
    outputs_json: Option<String>,
    retry_count: i64,
    max_retries: i64,
    worktree_merged: bool,
    worker_session_id: Option<String>,
    worktree_merge_error: Option<String>,
    result_summary: Option<String>,
    rework_feedback: Option<String>,
    task_updated_at: DateTime<Utc>,
    run_session_id: String,
    run_status: String,
    run_error: Option<String>,
}

/// Decides whether a blocked/failed Teamwork task row should surface in Inbox / Needs
/// Attention. While a run is still active (`planning` / `running` / `synthesizing`),
/// only fatal step failures (failed check with `onFail.action=fail`, loop exhausted
/// under `onExhausted: fail`) and exhausted retry budgets surface immediately; retryable
/// worker failures under budget are auto-retried and stay hidden until the run settles.
fn blocked_teamwork_row_is_actionable(row: &BlockedTeamworkRow) -> bool {
    let has_merge_error = !row.worktree_merged
        && row
            .worktree_merge_error
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
    if has_merge_error {
        return true;
    }
    let run_active = matches!(
        row.run_status.as_str(),
        "planning" | "running" | "synthesizing"
    );
    match row.task_status.as_str() {
        "blocked" => true,
        "failed" => {
            if !run_active {
                return true;
            }
            (row.max_retries >= 0 && row.retry_count >= row.max_retries)
                || crate::teamwork::engine::check_failed_by_on_fail_fail_policy(
                    &row.task_status,
                    &row.node_kind,
                    row.node_config_json.as_deref(),
                )
                || crate::teamwork::engine::loop_failed_by_exhausted_fail_policy_fields(
                    &row.task_status,
                    &row.node_kind,
                    row.node_config_json.as_deref(),
                    row.outputs_json.as_deref(),
                )
        }
        "needs_rework" => !run_active,
        _ => false,
    }
}

#[derive(Debug, sqlx::FromRow)]
struct FailedTeamworkRunRow {
    run_id: String,
    session_id: String,
    goal_prompt: String,
    status: String,
    error: Option<String>,
    updated_at: DateTime<Utc>,
}

#[derive(Debug, sqlx::FromRow)]
struct ActiveTeamworkRunRow {
    run_id: String,
    session_id: String,
    status: String,
}

#[derive(Debug, sqlx::FromRow)]
struct TeamworkWorkerSessionRow {
    worker_session_id: String,
    run_id: String,
    run_session_id: String,
    run_status: String,
    task_key: String,
    assigned_role: String,
    task_status: String,
}

fn has_recorded_question_answer(output: Option<&str>) -> bool {
    let Some(raw) = output else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Match structured answer lines like "A1: ..." (mirrors QuestionChoiceCard.tsx)
    for line in trimmed.lines() {
        let l = line.trim_start();
        if let Some(rest) = l.strip_prefix('A') {
            let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
            if digits > 0 && rest.as_bytes().get(digits) == Some(&b':') {
                return true;
            }
        }
    }
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
        if map.contains_key("answers") || map.contains_key("answer") || map.contains_key("selected") {
            return true;
        }
    }
    false
}

fn has_renderable_questions(val: &Value) -> bool {
    if let Some(arr) = val.get("questions").and_then(Value::as_array) {
        let has_valid = arr.iter().any(|item| {
            item.get("question")
                .or_else(|| item.get("header"))
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
        });
        if has_valid {
            return true;
        }
    }
    val.get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
}

pub(crate) fn parse_ask_question_payload(content: &str) -> Option<Value> {
    let parsed = serde_json::from_str::<Value>(content).ok()?;
    let name = parsed
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let title = parsed
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let is_ask = name.eq_ignore_ascii_case("ask_question")
        || (name.is_empty()
            && (title.eq_ignore_ascii_case("ask_question")
                || title.eq_ignore_ascii_case("run ask_question")));
    if !is_ask {
        return None;
    }
    let status = parsed
        .get("status")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        status.as_str(),
        "completed" | "failed" | "cancelled" | "canceled" | "error" | "killed" | "stopped"
    ) {
        return None;
    }
    if has_recorded_question_answer(parsed.get("output").and_then(Value::as_str)) {
        return None;
    }
    for key in ["command", "rawInput", "args"] {
        let candidate = if let Some(raw_str) = parsed.get(key).and_then(Value::as_str) {
            serde_json::from_str::<Value>(raw_str).ok()
        } else if parsed.get(key).is_some_and(Value::is_object) {
            parsed.get(key).cloned()
        } else {
            None
        };
        if let Some(val) = candidate {
            if has_renderable_questions(&val) {
                return Some(val);
            }
        }
    }
    if has_renderable_questions(&parsed) {
        return Some(parsed);
    }
    None
}

fn extract_question_headline(questions_val: &Value) -> String {
    if let Some(first_q) = questions_val
        .get("questions")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
    {
        if let Some(q_text) = first_q
            .get("question")
            .or_else(|| first_q.get("header"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return q_text.to_string();
        }
    }
    if let Some(q_text) = questions_val
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return q_text.to_string();
    }
    "Agent asked a question".to_string()
}

/// Collects all live Action Needed items + snoozed sessions + badge counts across the workspace.
pub async fn get_inbox_summary(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<InboxSummary, String> {
    let now = Utc::now();

    let projects = query_as::<_, Project>("SELECT * FROM projects")
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
    let project_map: HashMap<String, Project> =
        projects.into_iter().map(|p| (p.id.clone(), p)).collect();
    let archived_project_ids: HashSet<String> = project_map
        .values()
        .filter(|p| {
            p.lifecycle_status == PROJECT_LIFECYCLE_ARCHIVED
                || p.lifecycle_status == PROJECT_LIFECYCLE_PAUSED
        })
        .map(|p| p.id.clone())
        .collect();

    let session_rows: Vec<(String, Option<String>, String, Option<DateTime<Utc>>)> =
        query_as("SELECT id, project_id, title, snoozed_until FROM sessions")
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;

    let mut session_map: HashMap<String, (Option<String>, String, Option<DateTime<Utc>>)> =
        HashMap::with_capacity(session_rows.len());
    let mut snoozed_session_ids: HashSet<String> = HashSet::new();
    let mut snoozed_sessions: Vec<SnoozedSessionBrief> = Vec::new();

    for (sid, pid, title, snoozed_until) in session_rows {
        let is_archived = pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id));
        if is_session_currently_snoozed(snoozed_until, now) {
            snoozed_session_ids.insert(sid.clone());
            if !is_archived {
                if let Some(until) = snoozed_until {
                    let project_name = pid
                        .as_deref()
                        .and_then(|id| project_map.get(id))
                        .map(|p| p.name.clone());
                    snoozed_sessions.push(SnoozedSessionBrief {
                        session_id: sid.clone(),
                        project_id: pid.clone(),
                        project_name,
                        title: title.clone(),
                        snoozed_until: until,
                    });
                }
            }
        }
        session_map.insert(sid, (pid, title, snoozed_until));
    }
    snoozed_sessions.sort_by_key(|s| s.snoozed_until);

    let mut items: Vec<ActionNeededItem> = Vec::new();

    // 1. Pending tool permissions (never hidden by snooze; archived projects excluded)
    let pending_perms_snapshot: Vec<(PendingPermissionBrief, DateTime<Utc>)> = {
        let guard = acp_manager.pending_permissions.lock().await;
        guard
            .iter()
            .map(|(req_id, p)| {
                (
                    PendingPermissionBrief {
                        request_id: req_id.clone(),
                        session_id: p.session_id.clone(),
                        project_id: p.project_id.clone(),
                        tool_name: p.tool_name.clone(),
                        event_payload: p.event_payload.clone(),
                    },
                    p.created_at,
                )
            })
            .collect()
    };

    for (perm, perm_created_at) in pending_perms_snapshot {
        let parent_sid = perm
            .event_payload
            .get("parentSessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let nav_session_id = parent_sid.clone().unwrap_or_else(|| perm.session_id.clone());
        let resolved_pid = perm
            .project_id
            .clone()
            .or_else(|| {
                session_map
                    .get(&perm.session_id)
                    .and_then(|(pid, _, _)| pid.clone())
            })
            .or_else(|| {
                parent_sid
                    .as_deref()
                    .and_then(|psid| session_map.get(psid))
                    .and_then(|(pid, _, _)| pid.clone())
            });
        if resolved_pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let proj = resolved_pid.as_deref().and_then(|id| project_map.get(id));
        let session_title = session_map
            .get(&nav_session_id)
            .or_else(|| session_map.get(&perm.session_id))
            .map(|(_, t, _)| t.clone());
        let title = perm
            .event_payload
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Allow {}", perm.tool_name));

        items.push(ActionNeededItem {
            id: format!("perm:{}", perm.request_id),
            kind: ActionNeededKind::PendingPermission,
            project_id: resolved_pid,
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: if nav_session_id.is_empty() {
                None
            } else {
                Some(nav_session_id)
            },
            session_title,
            title,
            subtitle: Some(perm.tool_name.clone()),
            created_at: perm_created_at,
            payload: json!({
                "requestId": perm.request_id,
                "sessionId": perm.session_id,
                "parentSessionId": parent_sid,
                "toolName": perm.tool_name,
                "eventPayload": perm.event_payload,
            }),
        });
    }

    // 1b. Durable Workflow Human Approval Gates (`node_kind IN ('human_gate', 'loop', 'check') AND status = 'awaiting_gate'`)
    let awaiting_gate_tasks = query_as::<_, crate::teamwork::TeamworkTask>(
        "SELECT t.*
         FROM teamwork_tasks t
         INNER JOIN teamwork_runs r ON r.id = t.run_id
         WHERE t.node_kind IN ('human_gate', 'loop', 'check')
           AND t.status = 'awaiting_gate'
           AND r.status NOT IN ('completed', 'cancelled', 'failed')
         ORDER BY t.updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    for gate_task in awaiting_gate_tasks {
        let Ok(run) = crate::teamwork::get_teamwork_run(db, &gate_task.run_id).await else {
            continue;
        };
        if snoozed_session_ids.contains(&run.session_id) {
            continue;
        }
        let (pid, session_title) = session_map
            .get(&run.session_id)
            .map(|(p, t, _)| (p.clone(), Some(t.clone())))
            .unwrap_or((None, None));
        if pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let proj = pid.as_deref().and_then(|id| project_map.get(id));

        let mut gate_payload: WorkflowApprovalGateActionPayload = gate_task
            .gate_payload_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<WorkflowApprovalGateActionPayload>(raw).ok())
            .unwrap_or_else(|| {
                let working_dir = proj
                    .map(|p| p.working_dir.as_str())
                    .filter(|s| !s.trim().is_empty());
                crate::teamwork::engine::build_workflow_gate_payload_fallback(
                    &run,
                    &gate_task,
                    std::slice::from_ref(&gate_task),
                    working_dir,
                )
            });
        if gate_payload.session_id.is_none() {
            gate_payload.session_id = Some(run.session_id.clone());
        }

        let subtitle = gate_payload
            .summary
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                gate_payload
                    .stage_name
                    .clone()
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| {
                gate_payload
                    .workflow_name
                    .clone()
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| Some("Waiting for your approval".to_string()));

        let created_at = gate_payload.created_at;
        let item_title = if gate_payload.title.trim().is_empty() {
            gate_task.title.clone()
        } else {
            gate_payload.title.clone()
        };
        let payload_val = serde_json::to_value(&gate_payload).unwrap_or_else(|_| json!({}));

        items.push(ActionNeededItem {
            id: format!("workflow_gate:{}", gate_task.id),
            kind: ActionNeededKind::WorkflowApprovalGate,
            project_id: pid,
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: Some(run.session_id.clone()),
            session_title,
            title: item_title,
            subtitle,
            created_at,
            payload: payload_val,
        });
    }

    // 2. Pending QuestionChoiceCard prompts (maintained incrementally via triggers in pending_session_questions)
    // Ignore stale pre-run questions on sessions that currently have an actively running Teamwork run.
    let active_tw_run_started_by_session: HashMap<String, DateTime<Utc>> = {
        let rows: Vec<(String, DateTime<Utc>)> = query_as(
            "SELECT session_id, MAX(created_at)
             FROM teamwork_runs
             WHERE status IN ('planning', 'running', 'synthesizing')
             GROUP BY session_id",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        rows.into_iter().collect()
    };

    // Planning sessions are isolated from Captain workstreams and their
    // structured questions are answered in the planning drawer, not Unified
    // Inbox; omit them so inbox items and project needs_attention_count stay
    // consistent with the sessions surface.
    let question_rows = query_as::<_, PendingQuestionRow>(
        "SELECT p.message_id, p.session_id, p.content, p.created_at
         FROM pending_session_questions p
         INNER JOIN sessions s ON s.id = p.session_id
         WHERE LOWER(COALESCE(s.session_kind, 'standard')) != 'planning'
         ORDER BY julianday(p.created_at) DESC, p.message_rowid DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut seen_question_sessions: HashSet<String> = HashSet::new();
    for row in question_rows {
        if !seen_question_sessions.insert(row.session_id.clone()) {
            continue;
        }
        if snoozed_session_ids.contains(&row.session_id) {
            continue;
        }
        if active_tw_run_started_by_session
            .get(&row.session_id)
            .is_some_and(|run_created_at| row.created_at <= *run_created_at)
        {
            continue;
        }
        let Some(questions_val) = parse_ask_question_payload(&row.content) else {
            continue;
        };
        let (pid, session_title) = session_map
            .get(&row.session_id)
            .map(|(p, t, _)| (p.clone(), Some(t.clone())))
            .unwrap_or((None, None));
        if pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let proj = pid.as_deref().and_then(|id| project_map.get(id));
        let headline = extract_question_headline(&questions_val);

        items.push(ActionNeededItem {
            id: format!("question:{}:{}", row.session_id, row.message_id),
            kind: ActionNeededKind::PendingQuestion,
            project_id: pid,
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: Some(row.session_id.clone()),
            session_title,
            title: headline,
            subtitle: Some("Waiting for your answer".to_string()),
            created_at: row.created_at,
            payload: json!({
                "sessionId": row.session_id,
                "messageId": row.message_id,
                "questions": questions_val,
            }),
        });
    }

    // 3. Blocked / failed Teamwork tasks & failed runs (excluding completed/cancelled runs, snoozed sessions, archived projects)
    let blocked_tw_rows = query_as::<_, BlockedTeamworkRow>(
        "SELECT
            t.id AS task_id,
            t.run_id AS run_id,
            t.task_key AS task_key,
            t.title AS title,
            t.assigned_role AS assigned_role,
            t.status AS task_status,
            t.node_kind AS node_kind,
            t.node_config_json AS node_config_json,
            t.outputs_json AS outputs_json,
            t.retry_count AS retry_count,
            t.max_retries AS max_retries,
            t.worktree_merged AS worktree_merged,
            t.worker_session_id AS worker_session_id,
            t.worktree_merge_error AS worktree_merge_error,
            t.result_summary AS result_summary,
            t.rework_feedback AS rework_feedback,
            t.updated_at AS task_updated_at,
            r.session_id AS run_session_id,
            r.status AS run_status,
            r.error AS run_error
         FROM teamwork_tasks t
         INNER JOIN teamwork_runs r ON r.id = t.run_id
         WHERE r.status NOT IN ('completed', 'cancelled')
           AND (
               t.status IN ('blocked', 'failed', 'needs_rework')
               OR (
                   t.worktree_merged = 0
                   AND t.worktree_merge_error IS NOT NULL
                   AND TRIM(t.worktree_merge_error) != ''
               )
           )
         ORDER BY t.updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut runs_with_blocked_tasks: HashSet<String> = HashSet::new();
    for row in blocked_tw_rows {
        if !blocked_teamwork_row_is_actionable(&row) {
            continue;
        }
        runs_with_blocked_tasks.insert(row.run_id.clone());
        if snoozed_session_ids.contains(&row.run_session_id) {
            continue;
        }
        let (pid, session_title) = session_map
            .get(&row.run_session_id)
            .map(|(p, t, _)| (p.clone(), Some(t.clone())))
            .unwrap_or((None, None));
        if pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let proj = pid.as_deref().and_then(|id| project_map.get(id));
        let subtitle = row
            .worktree_merge_error
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| row.rework_feedback.clone().filter(|s| !s.trim().is_empty()))
            .or_else(|| row.result_summary.clone().filter(|s| !s.trim().is_empty()))
            .or_else(|| row.run_error.clone().filter(|s| !s.trim().is_empty()))
            .or_else(|| Some(format!("Task {} ({})", row.task_key, row.task_status)));
        let can_resume = matches!(row.run_status.as_str(), "paused" | "failed");

        items.push(ActionNeededItem {
            id: format!("teamwork:{}", row.task_id),
            kind: ActionNeededKind::TeamworkBlocked,
            project_id: pid,
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: Some(row.run_session_id.clone()),
            session_title,
            title: format!("[{}] {}", row.task_key, row.title),
            subtitle,
            created_at: row.task_updated_at,
            payload: json!({
                "runId": row.run_id,
                "taskId": row.task_id,
                "taskKey": row.task_key,
                "role": row.assigned_role,
                "taskStatus": row.task_status,
                "runStatus": row.run_status,
                "sessionId": row.run_session_id,
                "workerSessionId": row.worker_session_id,
                "worktreeMergeError": row.worktree_merge_error,
                "resultSummary": row.result_summary,
                "reworkFeedback": row.rework_feedback,
                "runError": row.run_error,
                "canRetry": true,
                "canResume": can_resume,
            }),
        });
    }

    // 3b. Failed teamwork runs that have no failed/blocked task (e.g. planner failure or dependency deadlock)
    let failed_tw_runs = query_as::<_, FailedTeamworkRunRow>(
        "SELECT
            id AS run_id,
            session_id,
            goal_prompt,
            status,
            error,
            updated_at
         FROM teamwork_runs
         WHERE status = 'failed'
         ORDER BY updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    for run in failed_tw_runs {
        if runs_with_blocked_tasks.contains(&run.run_id) {
            continue;
        }
        if snoozed_session_ids.contains(&run.session_id) {
            continue;
        }
        let (pid, session_title) = session_map
            .get(&run.session_id)
            .map(|(p, t, _)| (p.clone(), Some(t.clone())))
            .unwrap_or((None, None));
        if pid
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let proj = pid.as_deref().and_then(|id| project_map.get(id));
        let goal_trimmed = run.goal_prompt.trim();
        let title = if goal_trimmed.is_empty() {
            "Teamwork run failed".to_string()
        } else {
            let short: String = goal_trimmed.chars().take(80).collect();
            if goal_trimmed.chars().count() > 80 {
                format!("Teamwork failed: {}…", short.trim_end())
            } else {
                format!("Teamwork failed: {}", short)
            }
        };
        let subtitle = run
            .error
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some("Teamwork run failed without runnable tasks".to_string()));

        items.push(ActionNeededItem {
            id: format!("teamwork:run:{}", run.run_id),
            kind: ActionNeededKind::TeamworkBlocked,
            project_id: pid,
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: Some(run.session_id.clone()),
            session_title,
            title,
            subtitle,
            created_at: run.updated_at,
            payload: json!({
                "runId": run.run_id,
                "taskId": Value::Null,
                "taskKey": Value::Null,
                "role": "planner",
                "taskStatus": "failed",
                "runStatus": run.status,
                "sessionId": run.session_id,
                "workerSessionId": Value::Null,
                "worktreeMergeError": Value::Null,
                "resultSummary": Value::Null,
                "reworkFeedback": Value::Null,
                "runError": run.error,
                "canRetry": false,
                "canResume": true,
            }),
        });
    }

    // 4. TaskQueue needs_review items (exclude tasks linked to non-terminal teamwork runs)
    let review_tasks = query_as::<_, QueuedTask>(
        "SELECT qt.* FROM queued_tasks qt
         WHERE qt.status = ?
           AND (
               qt.teamwork_run_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM teamwork_runs tr
                   WHERE tr.id = qt.teamwork_run_id
                     AND tr.status NOT IN ('completed', 'failed', 'cancelled')
               )
           )
         ORDER BY qt.priority DESC, qt.updated_at DESC",
    )
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    for task in review_tasks {
        if archived_project_ids.contains(&task.project_id) {
            continue;
        }
        if let Some(ref sid) = task.session_id {
            if snoozed_session_ids.contains(sid) {
                continue;
            }
        }
        let proj = project_map.get(&task.project_id);
        let session_title = task
            .session_id
            .as_deref()
            .and_then(|sid| session_map.get(sid))
            .map(|(_, t, _)| t.clone());
        let subtitle = task
            .worktree_branch
            .as_ref()
            .map(|b| format!("Ready for review on {}", b))
            .or_else(|| Some("Ready for review".to_string()));

        items.push(ActionNeededItem {
            id: format!("task_review:{}", task.id),
            kind: ActionNeededKind::TaskNeedsReview,
            project_id: Some(task.project_id.clone()),
            project_name: proj.map(|p| p.name.clone()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            session_id: task.session_id.clone(),
            session_title,
            title: task.title.clone(),
            subtitle,
            created_at: task.updated_at,
            payload: json!({
                "taskId": task.id,
                "title": task.title,
                "status": task.status,
                "sessionId": task.session_id,
                "worktreeBranch": task.worktree_branch,
                "prUrl": task.pr_url,
                "diffSummaryJson": task.diff_summary_json,
                "summary": task.result_summary,
            }),
        });
    }

    // 5. Unresolved notify_user (action_needed) pings + unread notification counts
    let acted_captain_card_keys: HashSet<(String, String)> = {
        let rows: Vec<(String, String)> =
            query_as("SELECT session_id, message_id FROM captain_acted_cards")
                .fetch_all(db)
                .await
                .map_err(|e| e.to_string())?;
        rows.into_iter().collect()
    };

    let active_notifications = query_as::<_, Notification>(
        "SELECT * FROM notifications
         WHERE dismissed_at IS NULL
         ORDER BY created_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut unread_notifications_count: usize = 0;
    let mut unread_non_action_notifications_count: usize = 0;

    for notif in active_notifications {
        if notif
            .project_id
            .as_deref()
            .is_some_and(|id| archived_project_ids.contains(id))
        {
            continue;
        }
        let is_snoozed = notif
            .session_id
            .as_deref()
            .map(|sid| snoozed_session_ids.contains(sid))
            .unwrap_or(false);
        if is_snoozed {
            continue;
        }
        if let Some((cap_sid, msg_id)) = extract_captain_card_key_from_notification(&notif) {
            if acted_captain_card_keys.contains(&(cap_sid, msg_id)) {
                continue;
            }
        }

        let is_unread = notif.read_at.is_none();
        let is_action_needed = notif.urgency == NOTIFICATION_URGENCY_ACTION_NEEDED;

        if is_unread {
            unread_notifications_count += 1;
            if !is_action_needed {
                unread_non_action_notifications_count += 1;
            }
        }

        if is_action_needed {
            let proj = notif
                .project_id
                .as_deref()
                .and_then(|id| project_map.get(id));
            let session_title = notif
                .session_id
                .as_deref()
                .and_then(|sid| session_map.get(sid))
                .map(|(_, t, _)| t.clone());

            items.push(ActionNeededItem {
                id: format!("notif:{}", notif.id),
                kind: ActionNeededKind::AgentNotification,
                project_id: notif.project_id.clone(),
                project_name: proj.map(|p| p.name.clone()),
                project_accent_color: proj.and_then(|p| p.accent_color.clone()),
                session_id: notif.session_id.clone(),
                session_title,
                title: notif.title.clone(),
                subtitle: if notif.body.is_empty() {
                    None
                } else {
                    Some(notif.body.clone())
                },
                created_at: notif.created_at,
                payload: json!({
                    "notificationId": notif.id,
                    "kind": notif.kind,
                    "urgency": notif.urgency,
                    "title": notif.title,
                    "body": notif.body,
                    "actionPayloadJson": notif.action_payload_json,
                    "readAt": notif.read_at,
                }),
            });
        }
    }

    let dismissed_action_item_ids = list_dismissed_inbox_action_items(db).await?;
    if !dismissed_action_item_ids.is_empty() {
        let dismissed_set: HashSet<&str> = dismissed_action_item_ids
            .iter()
            .map(String::as_str)
            .collect();
        items.retain(|item| !dismissed_set.contains(item.id.as_str()));
    }

    items.sort_by(|a, b| {
        a.kind
            .sort_priority()
            .cmp(&b.kind.sort_priority())
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });

    let action_needed_count = items.len();
    let total_badge_count = action_needed_count + unread_non_action_notifications_count;
    let snoozed_sessions_count = snoozed_sessions.len();

    Ok(InboxSummary {
        action_needed_count,
        unread_notifications_count,
        total_badge_count,
        snoozed_sessions_count,
        action_needed: items,
        snoozed_sessions,
        dismissed_action_item_ids,
    })
}

pub async fn list_dismissed_inbox_action_items(db: &Db) -> Result<Vec<String>, String> {
    query_scalar::<_, String>(
        "SELECT item_id FROM dismissed_inbox_action_items ORDER BY dismissed_at ASC, item_id ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn dismiss_inbox_action_item(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    item_id: &str,
) -> Result<Vec<String>, String> {
    let trimmed = item_id.trim();
    if trimmed.is_empty() {
        return Err("Action item ID cannot be empty".to_string());
    }

    query(
        "INSERT INTO dismissed_inbox_action_items (item_id, dismissed_at)
         VALUES (?, CURRENT_TIMESTAMP)
         ON CONFLICT(item_id) DO UPDATE SET dismissed_at = CURRENT_TIMESTAMP",
    )
    .bind(trimmed)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    // Keep underlying notifications row consistent when dismissing a "notif:<id>" action item.
    if let Some(notif_id) = trimmed
        .strip_prefix("notif:")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = dismiss_notification(db, None, sink, notif_id).await;
    }

    emit_inbox_updated(sink, "action_item_dismissed", None, None);
    if let Some(acp) = acp_manager {
        emit_all_projects_activity_updated(db, acp, sink).await;
    }

    list_dismissed_inbox_action_items(db).await
}

async fn restore_notification_for_dismissed_action_item(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    notif_id: &str,
) {
    let Ok(res) = query("UPDATE notifications SET dismissed_at = NULL WHERE id = ?")
        .bind(notif_id)
        .execute(db)
        .await
    else {
        return;
    };
    if res.rows_affected() == 0 {
        return;
    }
    if let Ok(notif) = get_notification(db, notif_id).await {
        if let Some((session_id, message_id)) = extract_captain_card_key_from_notification(&notif) {
            let _ = query(
                "DELETE FROM captain_acted_cards WHERE session_id = ? AND message_id = ?",
            )
            .bind(&session_id)
            .bind(&message_id)
            .execute(db)
            .await;
        }
        if let Some(s) = sink {
            if let Ok(payload) = serde_json::to_value(&notif) {
                s.emit(EVENT_NOTIFICATION_UPDATED, payload);
            }
        }
    }
}

pub async fn restore_inbox_action_item(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    item_id: &str,
) -> Result<Vec<String>, String> {
    let trimmed = item_id.trim();
    if trimmed.is_empty() {
        return Err("Action item ID cannot be empty".to_string());
    }

    let res = query("DELETE FROM dismissed_inbox_action_items WHERE item_id = ?")
        .bind(trimmed)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if res.rows_affected() > 0 {
        if let Some(notif_id) = trimmed
            .strip_prefix("notif:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            restore_notification_for_dismissed_action_item(db, sink, notif_id).await;
        }
        emit_inbox_updated(sink, "action_item_restored", None, None);
        if let Some(acp) = acp_manager {
            emit_all_projects_activity_updated(db, acp, sink).await;
        }
    }

    list_dismissed_inbox_action_items(db).await
}

pub async fn clear_dismissed_inbox_action_items(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<u64, String> {
    let dismissed_notif_items: Vec<String> = query_scalar(
        "SELECT item_id FROM dismissed_inbox_action_items WHERE item_id LIKE 'notif:%'",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let res = query("DELETE FROM dismissed_inbox_action_items")
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let cleared = res.rows_affected();
    if cleared > 0 {
        for item_id in dismissed_notif_items {
            if let Some(notif_id) = item_id
                .strip_prefix("notif:")
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                restore_notification_for_dismissed_action_item(db, sink, notif_id).await;
            }
        }
        emit_inbox_updated(sink, "action_items_dismissals_cleared", None, None);
        if let Some(acp) = acp_manager {
            emit_all_projects_activity_updated(db, acp, sink).await;
        }
    }

    Ok(cleared)
}

pub(crate) fn extract_captain_card_key_from_notification(
    notif: &Notification,
) -> Option<(String, String)> {
    let raw = notif.action_payload_json.as_deref()?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let msg_id = parsed
        .get("messageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let session_id = parsed
        .get("captainSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            notif
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })?;
    Some((session_id, msg_id))
}

pub(crate) async fn record_acted_captain_card_from_notification(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    notif: &Notification,
) {
    let Some((session_id, message_id)) = extract_captain_card_key_from_notification(notif) else {
        return;
    };
    let acted_at = notif
        .dismissed_at
        .or(notif.read_at)
        .unwrap_or_else(Utc::now)
        .timestamp_millis();

    let upsert = query(
        "INSERT INTO captain_acted_cards (session_id, message_id, acted_at, selected_label)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(session_id, message_id) DO UPDATE SET
             acted_at = MAX(captain_acted_cards.acted_at, excluded.acted_at)",
    )
    .bind(&session_id)
    .bind(&message_id)
    .bind(acted_at)
    .execute(db)
    .await;

    if upsert.is_err() {
        return;
    }

    if let Some(s) = sink {
        if let Ok(Some(record)) = query_as::<_, ActedCaptainCardRecord>(
            "SELECT session_id, message_id, acted_at, selected_label
             FROM captain_acted_cards
             WHERE session_id = ? AND message_id = ?",
        )
        .bind(&session_id)
        .bind(&message_id)
        .fetch_optional(db)
        .await
        {
            if let Ok(payload) = serde_json::to_value(&record) {
                s.emit(EVENT_CAPTAIN_CARD_ACTED, payload);
            }
        }
    }
}

pub async fn list_acted_captain_cards(
    db: &Db,
    session_id: Option<&str>,
) -> Result<Vec<ActedCaptainCardRecord>, String> {
    let trimmed_session = session_id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(sid) = trimmed_session {
        query_as::<_, ActedCaptainCardRecord>(
            "SELECT session_id, message_id, acted_at, selected_label
             FROM captain_acted_cards
             WHERE session_id = ?
             ORDER BY acted_at DESC, message_id ASC
             LIMIT 1000",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    } else {
        query_as::<_, ActedCaptainCardRecord>(
            "SELECT session_id, message_id, acted_at, selected_label
             FROM captain_acted_cards
             ORDER BY acted_at DESC, message_id ASC
             LIMIT 2000",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
    }
}

pub async fn mark_captain_card_acted(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    message_id: &str,
    selected_label: Option<&str>,
) -> Result<ActedCaptainCardRecord, String> {
    let trimmed_sid = session_id.trim();
    if trimmed_sid.is_empty() {
        return Err("Session ID cannot be empty".to_string());
    }
    let trimmed_mid = message_id.trim();
    if trimmed_mid.is_empty() {
        return Err("Message ID cannot be empty".to_string());
    }
    let trimmed_label = selected_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let now_ms = Utc::now().timestamp_millis();

    query(
        "INSERT INTO captain_acted_cards (session_id, message_id, acted_at, selected_label)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, message_id) DO UPDATE SET
             acted_at = MAX(captain_acted_cards.acted_at, excluded.acted_at),
             selected_label = COALESCE(excluded.selected_label, captain_acted_cards.selected_label)",
    )
    .bind(trimmed_sid)
    .bind(trimmed_mid)
    .bind(now_ms)
    .bind(&trimmed_label)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let record = query_as::<_, ActedCaptainCardRecord>(
        "SELECT session_id, message_id, acted_at, selected_label
         FROM captain_acted_cards
         WHERE session_id = ? AND message_id = ?",
    )
    .bind(trimmed_sid)
    .bind(trimmed_mid)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;

    // Best-effort dismiss any open notification linked to this Captain card message.
    let linked_notif_ids: Vec<String> = query_scalar(
        "SELECT id FROM notifications
         WHERE dismissed_at IS NULL
           AND action_payload_json IS NOT NULL
           AND json_valid(action_payload_json)
           AND TRIM(json_extract(action_payload_json, '$.messageId')) = ?
           AND COALESCE(
               NULLIF(TRIM(json_extract(action_payload_json, '$.captainSessionId')), ''),
               session_id
           ) = ?",
    )
    .bind(trimmed_mid)
    .bind(trimmed_sid)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    for notif_id in linked_notif_ids {
        let _ = dismiss_notification(db, None, sink, &notif_id).await;
    }

    if let Some(s) = sink {
        if let Ok(payload) = serde_json::to_value(&record) {
            s.emit(EVENT_CAPTAIN_CARD_ACTED, payload);
        }
    }

    let project_id: Option<String> =
        query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
            .bind(trimmed_sid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .flatten();

    emit_inbox_updated(
        sink,
        "captain_card_acted",
        project_id.as_deref(),
        Some(trimmed_sid),
    );
    if let (Some(acp), Some(pid)) = (acp_manager, project_id.as_deref()) {
        emit_project_activity_updated(db, acp, sink, pid).await;
    }

    Ok(record)
}

pub async fn list_action_needed_items(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<&str>,
) -> Result<Vec<ActionNeededItem>, String> {
    let mut items = get_inbox_summary(db, acp_manager).await?.action_needed;
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        items.retain(|item| item.project_id.as_deref() == Some(pid));
    }
    Ok(items)
}

fn pick_option_id_from_payload(event_payload: &Value, allow: bool) -> Option<String> {
    let options = event_payload.get("options")?.as_array()?;
    let preferred_kinds: &[&str] = if allow {
        &["allow_once", "allow_always"]
    } else {
        &["reject_once", "reject_always"]
    };
    for kind in preferred_kinds {
        if let Some(opt_id) = options.iter().find_map(|o| {
            let k = o.get("kind").and_then(Value::as_str).unwrap_or_default();
            if k == *kind {
                o.get("optionId")
                    .or_else(|| o.get("option_id"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            } else {
                None
            }
        }) {
            return Some(opt_id);
        }
    }
    // Fallback by optionId substring match
    options.iter().find_map(|o| {
        let id = o
            .get("optionId")
            .or_else(|| o.get("option_id"))
            .and_then(Value::as_str)?;
        let lower = id.to_ascii_lowercase();
        let is_deny = lower.contains("deny") || lower.contains("reject");
        if (allow && !is_deny) || (!allow && is_deny) {
            Some(id.to_string())
        } else {
            None
        }
    })
}

/// Resolves `(project_id, session_id)` for a pending permission, falling back
/// from `pending.project_id` to the session's or parent session's `project_id`.
pub async fn resolve_pending_permission_context(
    db: &Db,
    acp_manager: &AcpSessionManager,
    request_id: &str,
) -> Option<(Option<String>, String)> {
    let (direct_pid, session_id, parent_sid) = {
        let guard = acp_manager.pending_permissions.lock().await;
        let pending = guard.get(request_id)?;
        let parent_sid = pending
            .event_payload
            .get("parentSessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        (
            pending.project_id.clone(),
            pending.session_id.clone(),
            parent_sid,
        )
    };

    if direct_pid.is_some() {
        return Some((direct_pid, session_id));
    }

    if !session_id.is_empty() {
        if let Ok(Some(Some(pid))) =
            query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
                .bind(&session_id)
                .fetch_optional(db)
                .await
        {
            return Some((Some(pid), session_id));
        }
    }

    if let Some(ref psid) = parent_sid {
        if let Ok(Some(Some(pid))) =
            query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
                .bind(psid)
                .fetch_optional(db)
                .await
        {
            return Some((Some(pid), session_id));
        }
    }

    Some((None, session_id))
}

/// Inline permission resolution convenience RPC for Action Needed / Needs You cards.
/// `decision`: `"allow_once" | "allow_session" | "allow_session_all" | "deny"`
pub async fn resolve_permission_action(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    request_id: &str,
    decision: &str,
) -> Result<(), String> {
    let normalized = decision.trim().to_ascii_lowercase();
    let (is_allow, scope): (bool, Option<String>) = match normalized.as_str() {
        "allow_once" | "allow-once" | "allow" => (true, None),
        "allow_session" | "allow-session" | "session_tool" => {
            (true, Some("session_tool".to_string()))
        }
        "allow_session_all" | "session_all" => (true, Some("session_all".to_string())),
        "deny" | "reject" | "cancel" => (false, None),
        other => {
            return Err(format!(
                "Invalid permission decision '{}'. Expected 'allow_once', 'allow_session', 'allow_session_all', or 'deny'.",
                other
            ))
        }
    };

    let option_id = {
        let guard = acp_manager.pending_permissions.lock().await;
        let pending = guard
            .get(request_id)
            .ok_or_else(|| format!("Pending permission '{}' not found", request_id))?;
        pick_option_id_from_payload(&pending.event_payload, is_allow)
            .or_else(|| if is_allow { Some("allow".to_string()) } else { None })
    };
    let (project_id, session_id) = resolve_pending_permission_context(db, acp_manager, request_id)
        .await
        .unwrap_or((None, String::new()));

    service::respond_permission(db, acp_manager, request_id.to_string(), option_id, scope.clone()).await?;

    if let Some(s) = sink {
        s.emit(
            crate::connectors::manager::ACP_PERMISSION_RESOLVED_EVENT,
            serde_json::json!({
                "requestId": request_id,
                "sessionId": if session_id.is_empty() { None } else { Some(session_id.as_str()) },
                "isAllow": is_allow,
                "scope": scope,
                "decision": normalized,
            }),
        );
    }

    emit_inbox_updated(
        sink,
        "permission_resolved",
        project_id.as_deref(),
        if session_id.is_empty() {
            None
        } else {
            Some(session_id.as_str())
        },
    );
    if let Some(ref pid) = project_id {
        emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }

    Ok(())
}

/// Inline answer RPC for pending `QuestionChoiceCard` (`ask_question`) prompts.
pub async fn answer_session_question(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    session_id: &str,
    answer: &str,
) -> Result<AnswerQuestionResult, String> {
    let trimmed = answer.trim();
    if trimmed.is_empty() {
        return Err("Answer cannot be empty".to_string());
    }

    let session = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Session '{}' not found", session_id))?;

    // Clear snooze if the user is actively answering the session (without bumping updated_at; create_message updates it).
    if session.snoozed_until.is_some() {
        let _ = query("UPDATE sessions SET snoozed_until = NULL WHERE id = ?")
            .bind(session_id)
            .execute(db)
            .await;
    }

    let msg = service::create_message(
        db,
        session_id.to_string(),
        "user".to_string(),
        trimmed.to_string(),
        None,
    )
    .await?;

    emit_inbox_updated(
        sink.as_ref(),
        "question_answered",
        session.project_id.as_deref(),
        Some(session_id),
    );
    if let Some(ref pid) = session.project_id {
        emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid).await;
    }

    let db_clone = db.clone();
    let acp_clone = Arc::clone(acp_manager);
    let sink_clone = sink;
    let sid_clone = session_id.to_string();
    let answer_clone = trimmed.to_string();
    tokio::spawn(async move {
        let _ = service::send_prompt(sink_clone, &db_clone, &acp_clone, sid_clone, answer_clone, None).await;
    });

    Ok(AnswerQuestionResult {
        session_id: session_id.to_string(),
        message_id: msg.id,
        answered: true,
    })
}

/// Inline reply RPC for `notify_user(action_needed)` notifications: sends the reply
/// to the notification's session and marks the notification dismissed/resolved.
pub async fn reply_to_notification(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    notification_id: &str,
    message: &str,
) -> Result<ReplyNotificationResult, String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("Reply message cannot be empty".to_string());
    }

    let notif = get_notification(db, notification_id).await?;
    let session_id = notif
        .session_id
        .clone()
        .ok_or_else(|| "Notification is not linked to a session".to_string())?;

    // Clear snooze if the user is actively replying to a notification on a snoozed session.
    let _ = query("UPDATE sessions SET snoozed_until = NULL WHERE id = ? AND snoozed_until IS NOT NULL")
        .bind(&session_id)
        .execute(db)
        .await;

    let msg = service::create_message(
        db,
        session_id.clone(),
        "user".to_string(),
        trimmed.to_string(),
        None,
    )
    .await?;

    let updated_notif =
        dismiss_notification(db, Some(acp_manager.as_ref()), sink.as_ref(), notification_id).await?;

    let db_clone = db.clone();
    let acp_clone = Arc::clone(acp_manager);
    let sink_clone = sink;
    let sid_clone = session_id.clone();
    let reply_clone = trimmed.to_string();
    tokio::spawn(async move {
        let _ = service::send_prompt(sink_clone, &db_clone, &acp_clone, sid_clone, reply_clone, None).await;
    });

    Ok(ReplyNotificationResult {
        notification: updated_notif,
        session_id,
        message_id: msg.id,
    })
}

async fn compute_rollup_for_projects(
    db: &Db,
    acp_manager: &AcpSessionManager,
    projects: Vec<Project>,
) -> Result<Vec<ProjectActivitySummary>, String> {
    if projects.is_empty() {
        return Ok(Vec::new());
    }

    let global_queue_paused = is_global_task_queue_paused(db).await;
    let inbox = get_inbox_summary(db, acp_manager).await?;

    let mut workflow_gates_by_proj: HashMap<String, usize> = HashMap::new();
    let mut questions_by_proj: HashMap<String, usize> = HashMap::new();
    let mut blocked_tw_by_proj: HashMap<String, usize> = HashMap::new();
    let mut action_notifs_by_proj: HashMap<String, usize> = HashMap::new();
    let snoozed_session_ids: HashSet<String> = inbox
        .snoozed_sessions
        .iter()
        .map(|s| s.session_id.clone())
        .collect();
    let dismissed_action_item_ids: HashSet<&str> = inbox
        .dismissed_action_item_ids
        .iter()
        .map(String::as_str)
        .collect();

    for item in &inbox.action_needed {
        if let Some(ref pid) = item.project_id {
            match item.kind {
                ActionNeededKind::WorkflowApprovalGate => {
                    *workflow_gates_by_proj.entry(pid.clone()).or_insert(0) += 1;
                }
                ActionNeededKind::PendingQuestion => {
                    *questions_by_proj.entry(pid.clone()).or_insert(0) += 1;
                }
                ActionNeededKind::TeamworkBlocked => {
                    *blocked_tw_by_proj.entry(pid.clone()).or_insert(0) += 1;
                }
                ActionNeededKind::AgentNotification => {
                    *action_notifs_by_proj.entry(pid.clone()).or_insert(0) += 1;
                }
                ActionNeededKind::PendingPermission | ActionNeededKind::TaskNeedsReview => {}
            }
        }
    }

    // 1. Load queue configs per project
    let configs = query_as::<_, ProjectTaskQueueConfig>(
        "SELECT * FROM project_task_queue_configs",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    let config_map: HashMap<String, ProjectTaskQueueConfig> = configs
        .into_iter()
        .map(|c| (c.project_id.clone(), c))
        .collect();

    // 2. Load active/queued/needs_review tasks + latest task updated_at per project
    let non_terminal_teamwork_run_ids: HashSet<String> = query_scalar(
        "SELECT id FROM teamwork_runs WHERE status NOT IN ('completed', 'failed', 'cancelled')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?
    .into_iter()
    .collect();

    let open_tasks = query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks
         WHERE status IN (?, ?, ?)
         ORDER BY priority DESC, position ASC, created_at ASC",
    )
    .bind(TASK_STATUS_RUNNING)
    .bind(TASK_STATUS_NEEDS_REVIEW)
    .bind(TASK_STATUS_QUEUED)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut running_tasks_by_proj: HashMap<String, Vec<TaskBrief>> = HashMap::new();
    let mut needs_review_tasks_by_proj: HashMap<String, Vec<TaskBrief>> = HashMap::new();
    let mut queued_count_by_proj: HashMap<String, usize> = HashMap::new();
    let mut latest_activity_by_proj: HashMap<String, DateTime<Utc>> = HashMap::new();

    for task in open_tasks {
        latest_activity_by_proj
            .entry(task.project_id.clone())
            .and_modify(|dt| {
                if task.updated_at > *dt {
                    *dt = task.updated_at;
                }
            })
            .or_insert(task.updated_at);

        match task.status.as_str() {
            TASK_STATUS_RUNNING => {
                running_tasks_by_proj
                    .entry(task.project_id.clone())
                    .or_default()
                    .push(TaskBrief {
                        task_id: task.id,
                        title: task.title,
                        status: task.status,
                        session_id: task.session_id,
                        worktree_branch: task.worktree_branch,
                        pr_url: task.pr_url,
                    });
            }
            TASK_STATUS_NEEDS_REVIEW => {
                let is_snoozed = task
                    .session_id
                    .as_deref()
                    .map(|sid| snoozed_session_ids.contains(sid))
                    .unwrap_or(false);
                let has_active_teamwork_run = task
                    .teamwork_run_id
                    .as_deref()
                    .is_some_and(|rid| non_terminal_teamwork_run_ids.contains(rid));
                let is_dismissed = dismissed_action_item_ids
                    .contains(format!("task_review:{}", task.id).as_str());
                if !is_snoozed && !has_active_teamwork_run && !is_dismissed {
                    needs_review_tasks_by_proj
                        .entry(task.project_id.clone())
                        .or_default()
                        .push(TaskBrief {
                            task_id: task.id,
                            title: task.title,
                            status: task.status,
                            session_id: task.session_id,
                            worktree_branch: task.worktree_branch,
                            pr_url: task.pr_url,
                        });
                }
            }
            TASK_STATUS_QUEUED => {
                *queued_count_by_proj.entry(task.project_id).or_insert(0) += 1;
            }
            _ => {}
        }
    }

    // 3. Load latest task & session timestamps per project for last_activity_at
    let task_max_times: Vec<(String, DateTime<Utc>)> = query_as(
        "SELECT project_id, MAX(updated_at) FROM queued_tasks GROUP BY project_id",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    for (pid, dt) in task_max_times {
        latest_activity_by_proj
            .entry(pid)
            .and_modify(|cur| {
                if dt > *cur {
                    *cur = dt;
                }
            })
            .or_insert(dt);
    }

    let session_max_times: Vec<(String, DateTime<Utc>)> = query_as(
        "SELECT project_id, MAX(updated_at) FROM sessions WHERE project_id IS NOT NULL GROUP BY project_id",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    for (pid, dt) in session_max_times {
        latest_activity_by_proj
            .entry(pid)
            .and_modify(|cur| {
                if dt > *cur {
                    *cur = dt;
                }
            })
            .or_insert(dt);
    }

    // 4. Collect live active sessions (prompt turns + actively running teamwork runs & subtasks) & pending permissions
    let prompt_session_ids: HashSet<String> = acp_manager
        .active_turns
        .lock()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();

    let active_tw_run_rows = query_as::<_, ActiveTeamworkRunRow>(
        "SELECT id AS run_id, session_id, status
         FROM teamwork_runs
         WHERE status IN ('planning', 'running', 'synthesizing')
         ORDER BY updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut active_teamwork_runs_by_session: HashMap<String, (String, String)> = HashMap::new();
    let mut teamwork_parent_session_ids: HashSet<String> = HashSet::new();
    for row in active_tw_run_rows {
        teamwork_parent_session_ids.insert(row.session_id.clone());
        active_teamwork_runs_by_session
            .entry(row.session_id)
            .or_insert((row.run_id, row.status));
    }

    let tw_worker_rows = query_as::<_, TeamworkWorkerSessionRow>(
        "SELECT
            t.worker_session_id AS worker_session_id,
            t.run_id AS run_id,
            r.session_id AS run_session_id,
            r.status AS run_status,
            t.task_key AS task_key,
            t.assigned_role AS assigned_role,
            t.status AS task_status
         FROM teamwork_tasks t
         INNER JOIN teamwork_runs r ON r.id = t.run_id
         WHERE t.worker_session_id IS NOT NULL
           AND TRIM(t.worker_session_id) != ''
         ORDER BY t.updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut active_teamwork_worker_session_ids: HashSet<String> = HashSet::new();
    let mut teamwork_worker_meta: HashMap<String, TeamworkWorkerSessionRow> = HashMap::new();
    for row in tw_worker_rows {
        let is_active_run = matches!(
            row.run_status.as_str(),
            "planning" | "running" | "synthesizing"
        );
        if is_active_run && row.task_status == "in_progress" {
            active_teamwork_worker_session_ids.insert(row.worker_session_id.clone());
            teamwork_parent_session_ids.insert(row.run_session_id.clone());
            active_teamwork_runs_by_session
                .entry(row.run_session_id.clone())
                .or_insert((row.run_id.clone(), row.run_status.clone()));
        }
        teamwork_worker_meta
            .entry(row.worker_session_id.clone())
            .or_insert(row);
    }

    let pending_perms_snapshot: Vec<PendingPermissionBrief> = {
        let guard = acp_manager.pending_permissions.lock().await;
        guard
            .iter()
            .map(|(req_id, p)| PendingPermissionBrief {
                request_id: req_id.clone(),
                session_id: p.session_id.clone(),
                project_id: p.project_id.clone(),
                tool_name: p.tool_name.clone(),
                event_payload: p.event_payload.clone(),
            })
            .collect()
    };

    // Map session_id -> (project_id, title, parent_session_id) for all relevant sessions
    let mut relevant_session_ids: HashSet<String> = HashSet::new();
    relevant_session_ids.extend(prompt_session_ids.iter().cloned());
    relevant_session_ids.extend(teamwork_parent_session_ids.iter().cloned());
    relevant_session_ids.extend(active_teamwork_worker_session_ids.iter().cloned());
    for sid in &prompt_session_ids {
        if let Some(worker) = teamwork_worker_meta.get(sid) {
            relevant_session_ids.insert(worker.run_session_id.clone());
        }
    }
    for p in &pending_perms_snapshot {
        if !p.session_id.is_empty() {
            relevant_session_ids.insert(p.session_id.clone());
        }
        if let Some(parent_id) = p
            .event_payload
            .get("parentSessionId")
            .and_then(|v| v.as_str())
        {
            if !parent_id.is_empty() {
                relevant_session_ids.insert(parent_id.to_string());
            }
        }
    }

    let mut session_meta: HashMap<String, (Option<String>, String, Option<String>, String)> =
        HashMap::new();
    if !relevant_session_ids.is_empty() {
        let rows: Vec<(String, Option<String>, String, Option<String>, String)> =
            query_as("SELECT id, project_id, title, parent_session_id, session_kind FROM sessions")
                .fetch_all(db)
                .await
                .map_err(|e| e.to_string())?;
        // Include parent sessions referenced by relevant child sessions so project_id fallbacks resolve.
        let mut parent_ids_needed: HashSet<String> = HashSet::new();
        for (sid, _, _, parent_sid, _) in &rows {
            if relevant_session_ids.contains(sid) {
                if let Some(psid) = parent_sid.as_deref().filter(|s| !s.trim().is_empty()) {
                    parent_ids_needed.insert(psid.to_string());
                }
            }
        }
        for (sid, pid, title, parent_sid, session_kind) in rows {
            if relevant_session_ids.contains(&sid) || parent_ids_needed.contains(&sid) {
                let normalized_parent = parent_sid.filter(|s| !s.trim().is_empty());
                session_meta.insert(sid, (pid, title, normalized_parent, session_kind));
            }
        }
    }

    let mut pending_perms_by_proj: HashMap<String, Vec<PendingPermissionBrief>> = HashMap::new();
    let mut perm_session_ids: HashSet<String> = HashSet::new();

    for mut perm in pending_perms_snapshot {
        if dismissed_action_item_ids.contains(format!("perm:{}", perm.request_id).as_str()) {
            continue;
        }
        if !perm.session_id.is_empty() {
            perm_session_ids.insert(perm.session_id.clone());
        }
        let payload_parent_id = perm
            .event_payload
            .get("parentSessionId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                session_meta
                    .get(&perm.session_id)
                    .and_then(|(_, _, parent_sid, _)| parent_sid.clone())
            });
        if let Some(ref parent_id) = payload_parent_id {
            perm_session_ids.insert(parent_id.clone());
        }

        let resolved_pid = perm
            .project_id
            .clone()
            .or_else(|| {
                session_meta
                    .get(&perm.session_id)
                    .and_then(|(pid, _, _, _)| pid.clone())
            })
            .or_else(|| {
                payload_parent_id
                    .as_deref()
                    .and_then(|parent_id| session_meta.get(parent_id))
                    .and_then(|(pid, _, _, _)| pid.clone())
            });

        if let Some(pid) = resolved_pid {
            perm.project_id = Some(pid.clone());
            pending_perms_by_proj.entry(pid).or_default().push(perm);
        }
    }

    let mut active_sessions_by_proj: HashMap<String, Vec<ActiveSessionBrief>> = HashMap::new();
    let mut combined_running_sessions: HashSet<String> = HashSet::new();
    combined_running_sessions.extend(prompt_session_ids.iter().cloned());
    combined_running_sessions.extend(teamwork_parent_session_ids.iter().cloned());
    combined_running_sessions.extend(active_teamwork_worker_session_ids.iter().cloned());

    for sid in combined_running_sessions {
        if let Some((pid_opt, title, db_parent_sid, session_kind)) = session_meta.get(&sid) {
            if session_kind.eq_ignore_ascii_case(crate::models::SESSION_KIND_PLANNING) {
                continue;
            }
            let worker_info = teamwork_worker_meta.get(&sid);
            let parent_run_info = active_teamwork_runs_by_session.get(&sid);
            let resolved_parent_sid = worker_info
                .map(|w| w.run_session_id.clone())
                .or_else(|| db_parent_sid.clone());
            let resolved_pid = pid_opt.clone().or_else(|| {
                resolved_parent_sid
                    .as_deref()
                    .and_then(|psid| session_meta.get(psid))
                    .and_then(|(ppid, _, _, _)| ppid.clone())
            });

            if let Some(pid) = resolved_pid {
                let is_teamwork = parent_run_info.is_some() || worker_info.is_some();
                let (teamwork_run_id, teamwork_run_status) = if let Some(w) = worker_info {
                    (Some(w.run_id.clone()), Some(w.run_status.clone()))
                } else if let Some((run_id, run_status)) = parent_run_info {
                    (Some(run_id.clone()), Some(run_status.clone()))
                } else {
                    (None, None)
                };

                active_sessions_by_proj
                    .entry(pid)
                    .or_default()
                    .push(ActiveSessionBrief {
                        session_id: sid.clone(),
                        title: title.clone(),
                        is_teamwork,
                        has_pending_permission: perm_session_ids.contains(&sid),
                        parent_session_id: resolved_parent_sid,
                        teamwork_run_id,
                        teamwork_run_status,
                        teamwork_task_key: worker_info.map(|w| w.task_key.clone()),
                        teamwork_role: worker_info.map(|w| w.assigned_role.clone()),
                        teamwork_task_status: worker_info.map(|w| w.task_status.clone()),
                        is_queued: false,
                        queue_item_id: None,
                        queue_position: None,
                        queue_reason: None,
                        queue_reason_detail: None,
                    });
            }
        }
    }

    // Include queued local workstreams per project so Mission Control surfaces them cleanly.
    for queued in acp_manager.workstream_governor.list_queued() {
        let resolved_pid = queued.project_id.clone().or_else(|| {
            queued
                .parent_session_id
                .as_deref()
                .and_then(|psid| session_meta.get(psid))
                .and_then(|(ppid, _, _, _)| ppid.clone())
        });
        if let Some(pid) = resolved_pid {
            let entry_list = active_sessions_by_proj.entry(pid).or_default();
            if !entry_list.iter().any(|s| s.session_id == queued.session_id) {
                entry_list.push(ActiveSessionBrief {
                    session_id: queued.session_id,
                    title: queued.title,
                    is_teamwork: queued.kind
                        == crate::workstream_governor::QueuedWorkstreamKind::Teamwork,
                    has_pending_permission: false,
                    parent_session_id: queued.parent_session_id,
                    teamwork_run_id: None,
                    teamwork_run_status: if queued.kind
                        == crate::workstream_governor::QueuedWorkstreamKind::Teamwork
                    {
                        Some("queued".to_string())
                    } else {
                        None
                    },
                    teamwork_task_key: None,
                    teamwork_role: None,
                    teamwork_task_status: None,
                    is_queued: true,
                    queue_item_id: Some(queued.id),
                    queue_position: Some(queued.position),
                    queue_reason: Some(queued.reason.as_str().to_string()),
                    queue_reason_detail: Some(queued.reason_detail),
                });
            }
        }
    }

    for list in active_sessions_by_proj.values_mut() {
        list.sort_by(|a, b| {
            a.is_queued
                .cmp(&b.is_queued)
                .then_with(|| a.queue_position.cmp(&b.queue_position))
                .then_with(|| a.parent_session_id.is_some().cmp(&b.parent_session_id.is_some()))
                .then_with(|| a.teamwork_task_key.cmp(&b.teamwork_task_key))
                .then_with(|| a.title.cmp(&b.title))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
    }

    // 4b. Collect non-dismissed Ready Captain workstreams per project
    let captain_children: Vec<Session> = query_as::<_, Session>(
        "SELECT s.* FROM sessions s
         INNER JOIN sessions p ON p.id = s.parent_session_id
         WHERE LOWER(p.session_kind) = ?
           AND LOWER(s.session_kind) != ?
           AND s.workstream_dismissed_at IS NULL
           AND s.project_id IS NOT NULL
         ORDER BY s.updated_at DESC",
    )
    .bind(crate::models::SESSION_KIND_CAPTAIN)
    .bind(crate::models::SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut ready_workstreams_by_proj: HashMap<String, Vec<ReadyWorkstreamBrief>> = HashMap::new();
    if !captain_children.is_empty() {
        let child_meta: HashMap<String, (String, DateTime<Utc>)> = captain_children
            .iter()
            .filter_map(|c| {
                let parent_id = c
                    .parent_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                Some((c.id.clone(), (parent_id, c.updated_at)))
            })
            .collect();

        let derived =
            crate::captain::derive_workstreams_for_sessions(db, acp_manager, captain_children)
                .await?;
        for ws in derived {
            if ws.state != crate::captain::CaptainWorkstreamState::Ready || ws.dismissed_at.is_some()
            {
                continue;
            }
            let Some(pid) = ws.project_id.clone() else {
                continue;
            };
            let Some((parent_session_id, updated_at)) = child_meta.get(&ws.session_id) else {
                continue;
            };
            ready_workstreams_by_proj
                .entry(pid)
                .or_default()
                .push(ReadyWorkstreamBrief {
                    session_id: ws.session_id,
                    parent_session_id: parent_session_id.clone(),
                    title: ws.title,
                    worktree_branch: ws.worktree_branch,
                    worktree_path: ws.worktree_path,
                    updated_at: *updated_at,
                });
        }
        for list in ready_workstreams_by_proj.values_mut() {
            list.sort_by(|a, b| {
                b.updated_at
                    .cmp(&a.updated_at)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }
    }

    // 5. Assemble per-project summaries
    let mut summaries = Vec::with_capacity(projects.len());
    for proj in projects {
        let cfg = config_map.get(&proj.id);
        let auto_start = cfg.map(|c| c.auto_start).unwrap_or(false);
        let max_concurrency = cfg.map(|c| c.max_concurrency).unwrap_or(1);

        let is_archived = proj.lifecycle_status == PROJECT_LIFECYCLE_ARCHIVED;
        let is_suppressed = is_archived || proj.lifecycle_status == PROJECT_LIFECYCLE_PAUSED;
        let active_sessions = if is_archived {
            Vec::new()
        } else {
            active_sessions_by_proj.remove(&proj.id).unwrap_or_default()
        };
        let running_tasks = if is_archived {
            Vec::new()
        } else {
            running_tasks_by_proj.remove(&proj.id).unwrap_or_default()
        };
        let needs_review_tasks = if is_suppressed {
            Vec::new()
        } else {
            needs_review_tasks_by_proj
                .remove(&proj.id)
                .unwrap_or_default()
        };
        let pending_permissions = if is_suppressed {
            Vec::new()
        } else {
            pending_perms_by_proj.remove(&proj.id).unwrap_or_default()
        };
        let ready_workstreams = if is_suppressed {
            Vec::new()
        } else {
            ready_workstreams_by_proj.remove(&proj.id).unwrap_or_default()
        };
        let ready_workstreams_count = ready_workstreams.len();

        let running_sessions_count = active_sessions.iter().filter(|s| !s.is_queued).count();
        let queued_workstreams_count = active_sessions.iter().filter(|s| s.is_queued).count();
        let running_tasks_count = running_tasks.len();
        let queued_tasks_count = if is_archived {
            0
        } else {
            queued_count_by_proj.get(&proj.id).copied().unwrap_or(0)
        };
        let needs_review_tasks_count = needs_review_tasks.len();
        let pending_permissions_count = pending_permissions.len();
        let workflow_gates_count = if is_suppressed {
            0
        } else {
            workflow_gates_by_proj.get(&proj.id).copied().unwrap_or(0)
        };
        let pending_questions_count = if is_suppressed {
            0
        } else {
            questions_by_proj.get(&proj.id).copied().unwrap_or(0)
        };
        let blocked_teamwork_count = if is_suppressed {
            0
        } else {
            blocked_tw_by_proj.get(&proj.id).copied().unwrap_or(0)
        };
        let action_notifications_count = if is_suppressed {
            0
        } else {
            action_notifs_by_proj.get(&proj.id).copied().unwrap_or(0)
        };
        let needs_attention_count = pending_permissions_count
            + workflow_gates_count
            + pending_questions_count
            + blocked_teamwork_count
            + needs_review_tasks_count
            + action_notifications_count;

        let last_activity_at = latest_activity_by_proj
            .get(&proj.id)
            .copied()
            .map(|dt| if dt > proj.updated_at { dt } else { proj.updated_at })
            .unwrap_or(proj.updated_at);

        let health_state = derive_project_health_state(
            &proj.lifecycle_status,
            needs_attention_count,
            running_sessions_count,
            running_tasks_count,
            queued_tasks_count,
            auto_start,
            global_queue_paused,
        );

        summaries.push(ProjectActivitySummary {
            project_id: proj.id,
            lifecycle_status: proj.lifecycle_status,
            pinned: proj.pinned,
            group_name: proj.group_name,
            sort_order: proj.sort_order,
            accent_color: proj.accent_color,
            running_sessions_count,
            queued_workstreams_count,
            running_tasks_count,
            queued_tasks_count,
            needs_review_tasks_count,
            pending_permissions_count,
            workflow_gates_count,
            pending_questions_count,
            blocked_teamwork_count,
            action_notifications_count,
            needs_attention_count,
            ready_workstreams_count,
            last_activity_at,
            auto_start,
            max_concurrency,
            health_state,
            active_sessions,
            running_tasks,
            needs_review_tasks,
            pending_permissions,
            ready_workstreams,
        });
    }

    Ok(summaries)
}

pub async fn get_project_activity_rollup(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<Vec<ProjectActivitySummary>, String> {
    let projects = query_as::<_, Project>(
        "SELECT * FROM projects ORDER BY pinned DESC, sort_order ASC, updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    compute_rollup_for_projects(db, acp_manager, projects).await
}

pub async fn get_project_activity_summary(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: &str,
) -> Result<ProjectActivitySummary, String> {
    let project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Project '{}' not found", project_id))?;

    let mut summaries = compute_rollup_for_projects(db, acp_manager, vec![project]).await?;
    summaries
        .pop()
        .ok_or_else(|| format!("Project '{}' not found", project_id))
}

pub async fn emit_project_activity_updated(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: &str,
) {
    let Some(s) = sink else {
        return;
    };
    if let Ok(summary) = get_project_activity_summary(db, acp_manager, project_id).await {
        if let Ok(payload) = serde_json::to_value(&summary) {
            s.emit(EVENT_PROJECT_ACTIVITY_UPDATED, payload);
        }
    }
}

pub async fn emit_all_projects_activity_updated(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
) {
    let Some(s) = sink else {
        return;
    };
    if let Ok(summaries) = get_project_activity_rollup(db, acp_manager).await {
        for summary in summaries {
            if let Ok(payload) = serde_json::to_value(&summary) {
                s.emit(EVENT_PROJECT_ACTIVITY_UPDATED, payload);
            }
        }
    }
}

/// Cross-project task queue listing enriched with project metadata.
pub async fn list_all_queued_tasks(
    db: &Db,
    statuses: Option<Vec<String>>,
    project_id: Option<String>,
) -> Result<Vec<CrossProjectQueuedTask>, String> {
    let projects = query_as::<_, Project>("SELECT * FROM projects")
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
    let project_map: HashMap<String, Project> =
        projects.into_iter().map(|p| (p.id.clone(), p)).collect();

    let tasks = if let Some(ref pid) = project_id {
        query_as::<_, QueuedTask>(
            "SELECT * FROM queued_tasks
             WHERE project_id = ?
             ORDER BY
               CASE status
                 WHEN 'needs_review' THEN 0
                 WHEN 'running' THEN 1
                 WHEN 'queued' THEN 2
                 WHEN 'failed' THEN 3
                 WHEN 'done' THEN 4
                 ELSE 5
               END ASC,
               priority DESC,
               position ASC,
               created_at DESC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query_as::<_, QueuedTask>(
            "SELECT * FROM queued_tasks
             ORDER BY
               CASE status
                 WHEN 'needs_review' THEN 0
                 WHEN 'running' THEN 1
                 WHEN 'queued' THEN 2
                 WHEN 'failed' THEN 3
                 WHEN 'done' THEN 4
                 ELSE 5
               END ASC,
               priority DESC,
               position ASC,
               created_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    };

    let status_filter: Option<HashSet<String>> = statuses.and_then(|list| {
        let cleaned: HashSet<String> = list
            .into_iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    });

    let mut out = Vec::new();
    for task in tasks {
        if let Some(ref filter) = status_filter {
            if !filter.contains(&task.status.to_ascii_lowercase()) {
                continue;
            }
        }
        let proj = project_map.get(&task.project_id);
        if project_id.is_none()
            && proj.is_some_and(|p| p.lifecycle_status == PROJECT_LIFECYCLE_ARCHIVED)
        {
            continue;
        }
        out.push(CrossProjectQueuedTask {
            project_name: proj
                .map(|p| p.name.clone())
                .unwrap_or_else(|| "Unknown Project".to_string()),
            project_lifecycle_status: proj
                .map(|p| p.lifecycle_status.clone())
                .unwrap_or_else(|| "active".to_string()),
            project_accent_color: proj.and_then(|p| p.accent_color.clone()),
            task,
        });
    }

    Ok(out)
}

pub async fn get_global_task_queue_state(db: &Db) -> GlobalTaskQueueState {
    GlobalTaskQueueState {
        global_paused: is_global_task_queue_paused(db).await,
    }
}

pub async fn set_global_task_queue_paused(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    paused: bool,
) -> Result<GlobalTaskQueueState, String> {
    let global_paused = set_global_paused_setting(db, paused).await?;
    let state = GlobalTaskQueueState { global_paused };
    if let Some(s) = sink {
        s.emit(
            EVENT_TASK_QUEUE_GLOBAL_STATE_UPDATED,
            json!({ "globalPaused": global_paused }),
        );
    }
    emit_all_projects_activity_updated(db, acp_manager, sink).await;
    Ok(state)
}

pub async fn pause_all_task_queues(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<GlobalTaskQueueState, String> {
    set_global_task_queue_paused(db, acp_manager, sink, true).await
}

pub async fn resume_all_task_queues(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<GlobalTaskQueueState, String> {
    set_global_task_queue_paused(db, acp_manager, sink, false).await
}
