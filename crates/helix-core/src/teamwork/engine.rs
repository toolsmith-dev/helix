use std::collections::{HashMap, HashSet};
use std::process::Command;
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{query, query_as};
use tokio::sync::watch;
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::models::Message;
use crate::service::{
    self, AcpSessionManager,
};

pub use super::executor::{
    bridge_peer_worker_event, build_peer_events_ws_url, cancel_worker_task, poll_container_health,
    resolve_effective_target_node_id, resolve_remote_agent_connection_id, select_worker_executor,
    select_worker_executor_for_task, EphemeralContainerExecutor, LocalWorkerExecutor,
    PeerStreamBridgeState, RemoteHelixWorkerExecutor, RemotePeerOverride,
    SshRemoteWorkerExecutor, WorkerExecContext, WorkerExecOutcome, WorkerExecutor,
};

use super::{
    add_teamwork_note, apply_auto_generated_roles, build_team_generator_prompt_with_current,
    default_team_roles, emit_run_updated, emit_stats_updated, emit_task_updated, get_team_preset,
    get_teamwork_run, get_teamwork_run_stats, get_teamwork_task, interpolate_workflow_text,
    list_teamwork_notes, list_teamwork_tasks, normalize_max_retries, parse_generated_team_preset,
    parse_json_plan_with_roles_fallback, preserve_existing_role_bindings, upsert_teamwork_tasks,
    validate_task_dag, validate_workflow_definition, workflow_node_depends_on,
    GenerateTeamPresetInput, GeneratedTeamPreset, StartTeamworkRunInput, TeamRoleConfig,
    TeamWorkflowDefinition, TeamWorkflowMode, TeamworkRun, TeamworkRunConfig,
    TeamworkSessionBinding, TeamworkTask, UpsertTeamworkTaskInput,
};

// ---------------------------------------------------------------------------
// Pure scheduling & rework helpers (unit-tested in teamwork_engine_tests.rs)
// ---------------------------------------------------------------------------

pub fn select_ready_tasks(tasks: &[TeamworkTask], max_parallel: usize) -> Vec<TeamworkTask> {
    let in_progress_count = tasks.iter().filter(|t| t.status == "in_progress").count();
    let slots = max_parallel.saturating_sub(in_progress_count);
    if slots == 0 {
        return Vec::new();
    }

    let status_by_key: HashMap<&str, &str> = tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t.status.as_str()))
        .collect();

    let mut ready = Vec::new();
    for task in tasks {
        if task.status != "pending" && task.status != "rework" {
            continue;
        }
        let deps: Vec<String> = serde_json::from_str(&task.depends_on_json).unwrap_or_default();
        let all_deps_done = deps.iter().all(|dep_key| {
            matches!(
                status_by_key.get(dep_key.as_str()).copied(),
                Some("completed") | Some("skipped")
            )
        });
        if all_deps_done {
            ready.push(task.clone());
            if ready.len() >= slots {
                break;
            }
        }
    }
    ready
}

fn find_default_rework_target<'a>(
    reporting_task: &TeamworkTask,
    all_tasks: &'a [TeamworkTask],
) -> Option<&'a TeamworkTask> {
    let deps: Vec<String> =
        serde_json::from_str(&reporting_task.depends_on_json).unwrap_or_default();
    for dep_key in &deps {
        if let Some(t) = all_tasks.iter().find(|t| &t.task_key == dep_key) {
            if t.assigned_role == "implementer" {
                return Some(t);
            }
        }
    }
    deps.first()
        .and_then(|dep_key| all_tasks.iter().find(|t| &t.task_key == dep_key))
}

fn collect_downstream_keys(start_key: &str, all_tasks: &[TeamworkTask]) -> HashSet<String> {
    let mut visited = HashSet::new();
    let mut queue = vec![start_key.to_string()];
    while let Some(cur) = queue.pop() {
        for t in all_tasks {
            let deps: Vec<String> = serde_json::from_str(&t.depends_on_json).unwrap_or_default();
            if deps.iter().any(|d| d == &cur) && visited.insert(t.task_key.clone()) {
                queue.push(t.task_key.clone());
            }
        }
    }
    visited
}

/// Applies automatic rework routing when a worker reports `needs_rework` or `failed`.
/// Returns `true` if rework was scheduled, or `false` if retries were exhausted (task marked `blocked`).
fn format_retry_cap(retry_count: i64, max_retries: i64) -> String {
    if max_retries < 0 {
        format!("{}/∞", retry_count)
    } else {
        format!("{}/{}", retry_count, max_retries)
    }
}

pub fn teamwork_run_artifacts_dir(run_id: &str) -> std::path::PathBuf {
    std::env::temp_dir().join("helix-teamwork").join(run_id)
}

pub async fn handle_worker_rework_or_failure(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    reporting_task_id: &str,
) -> Result<bool, String> {
    let reporting = get_teamwork_task(db, reporting_task_id).await?;
    let all_tasks = list_teamwork_tasks(db, &reporting.run_id).await?;
    let now = Utc::now();

    if reporting.status == "needs_rework" {
        let mut target_key: Option<String> = None;
        let mut feedback = reporting
            .result_summary
            .clone()
            .unwrap_or_else(|| "Rework requested".to_string());

        if let Some(ref raw) = reporting.rework_feedback {
            if let Ok(val) = serde_json::from_str::<Value>(raw) {
                if let Some(k) = val.get("targetTaskKey").and_then(|v| v.as_str()) {
                    if !k.trim().is_empty() {
                        target_key = Some(k.trim().to_string());
                    }
                }
                if let Some(f) = val.get("feedback").and_then(|v| v.as_str()) {
                    if !f.trim().is_empty() {
                        feedback = f.trim().to_string();
                    }
                }
            } else if !raw.trim().is_empty() {
                feedback = raw.clone();
            }
        }

        let configured_target_key = reporting
            .rework_target_task_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let target = configured_target_key
            .and_then(|k| all_tasks.iter().find(|t| t.task_key == k))
            .or_else(|| {
                target_key
                    .as_deref()
                    .and_then(|k| all_tasks.iter().find(|t| t.task_key == k))
            })
            .or_else(|| find_default_rework_target(&reporting, &all_tasks));

        if let Some(target_task) = target {
            let can_retry = target_task.max_retries < 0
                || target_task.retry_count < target_task.max_retries;
            if can_retry {
                // Ensure the reporting task depends on target_task so it cannot re-run in parallel
                // before target_task finishes its rework pass.
                if reporting.id != target_task.id {
                    let mut rep_deps: Vec<String> =
                        serde_json::from_str(&reporting.depends_on_json).unwrap_or_default();
                    if !rep_deps.iter().any(|d| d == &target_task.task_key) {
                        rep_deps.push(target_task.task_key.clone());
                        if let Ok(new_deps_json) = serde_json::to_string(&rep_deps) {
                            let _ = query(
                                "UPDATE teamwork_tasks SET depends_on_json = ?, updated_at = ? WHERE id = ?",
                            )
                            .bind(&new_deps_json)
                            .bind(&now)
                            .bind(&reporting.id)
                            .execute(db)
                            .await;
                        }
                    }
                }

                let already_active =
                    target_task.status == "in_progress" || target_task.status == "rework";
                let next_retry = if already_active {
                    target_task.retry_count
                } else {
                    target_task.retry_count + 1
                };

                if !already_active {
                    query(
                        "UPDATE teamwork_tasks SET status = 'rework', retry_count = ?, rework_feedback = ?, updated_at = ? WHERE id = ?",
                    )
                    .bind(next_retry)
                    .bind(&feedback)
                    .bind(&now)
                    .bind(&target_task.id)
                    .execute(db)
                    .await
                    .map_err(|e| e.to_string())?;

                    if let Ok(updated) = get_teamwork_task(db, &target_task.id).await {
                        emit_task_updated(sink, &updated);
                    }
                }

                // Reset downstream verification tasks (including reporting task) back to pending
                let downstream = collect_downstream_keys(&target_task.task_key, &all_tasks);
                for dt in &all_tasks {
                    if downstream.contains(&dt.task_key) || dt.id == reporting.id {
                        query(
                            "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&now)
                        .bind(&dt.id)
                        .execute(db)
                        .await
                        .map_err(|e| e.to_string())?;
                        if let Ok(updated) = get_teamwork_task(db, &dt.id).await {
                            emit_task_updated(sink, &updated);
                        }
                    }
                }

                let _ = add_teamwork_note(
                    db,
                    sink,
                    reporting.run_id.clone(),
                    Some(target_task.id.clone()),
                    reporting.assigned_role.clone(),
                    format!("{} ({})", reporting.assigned_role, reporting.task_key),
                    "rework_request".to_string(),
                    format!(
                        "Auto-routing {} back to {} (retry {}): {}",
                        reporting.task_key,
                        target_task.task_key,
                        format_retry_cap(next_retry, target_task.max_retries),
                        feedback
                    ),
                )
                .await;
                return Ok(true);
            } else {
                query("UPDATE teamwork_tasks SET status = 'blocked', updated_at = ? WHERE id = ?")
                    .bind(&now)
                    .bind(&reporting.id)
                    .execute(db)
                    .await
                    .map_err(|e| e.to_string())?;
                if let Ok(updated) = get_teamwork_task(db, &reporting.id).await {
                    emit_task_updated(sink, &updated);
                }
                let _ = add_teamwork_note(
                    db,
                    sink,
                    reporting.run_id.clone(),
                    Some(reporting.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!(
                        "Retry cap reached for {} ({}). Escalated to user (Retry / Reassign / Skip).",
                        target_task.task_key,
                        format_retry_cap(target_task.retry_count, target_task.max_retries)
                    ),
                )
                .await;
                return Ok(false);
            }
        }
    }

    // Worker failed directly
    if reporting.status == "failed" {
        let can_retry =
            reporting.max_retries < 0 || reporting.retry_count < reporting.max_retries;
        if can_retry {
            let next_retry = reporting.retry_count + 1;
            let feedback = reporting
                .rework_feedback
                .clone()
                .or_else(|| reporting.result_summary.clone())
                .unwrap_or_else(|| "Previous attempt failed".to_string());
            query(
                "UPDATE teamwork_tasks SET status = 'rework', retry_count = ?, rework_feedback = ?, updated_at = ? WHERE id = ?",
            )
            .bind(next_retry)
            .bind(&feedback)
            .bind(&now)
            .bind(&reporting.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
            if let Ok(updated) = get_teamwork_task(db, &reporting.id).await {
                emit_task_updated(sink, &updated);
            }
            let _ = add_teamwork_note(
                db,
                sink,
                reporting.run_id.clone(),
                Some(reporting.id.clone()),
                "system".to_string(),
                "Orchestrator".to_string(),
                "rework_request".to_string(),
                format!(
                    "Retrying {} (attempt {}): {}",
                    reporting.task_key,
                    format_retry_cap(next_retry, reporting.max_retries),
                    feedback
                ),
            )
            .await;
            return Ok(true);
        } else {
            query("UPDATE teamwork_tasks SET status = 'blocked', updated_at = ? WHERE id = ?")
                .bind(&now)
                .bind(&reporting.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            if let Ok(updated) = get_teamwork_task(db, &reporting.id).await {
                emit_task_updated(sink, &updated);
            }
            let _ = add_teamwork_note(
                db,
                sink,
                reporting.run_id.clone(),
                Some(reporting.id.clone()),
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Task {} blocked after {} retries. Use Retry, Reassign, or Skip.",
                    reporting.task_key, reporting.retry_count
                ),
            )
            .await;
            return Ok(false);
        }
    }

    Ok(false)
}

// ---------------------------------------------------------------------------
// Orchestration lifecycle & crash recovery
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamworkReconcileSummary {
    pub runs_reconciled: usize,
    pub tasks_reset: usize,
}

/// Reconciles teamwork runs left in active states (`planning`, `running`, `synthesizing`)
/// or with orphaned `in_progress` tasks after an abrupt app close or PC restart.
/// Never modifies `awaiting_approval`, `completed`, `cancelled`, or `failed` runs,
/// and never burns task `retry_count` when resetting orphaned `in_progress` tasks.
pub async fn reconcile_interrupted_teamwork_runs(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<TeamworkReconcileSummary, String> {
    let candidates: Vec<TeamworkRun> = query_as(
        "SELECT * FROM teamwork_runs WHERE status IN ('planning', 'running', 'synthesizing', 'paused') ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut summary = TeamworkReconcileSummary::default();
    let now = Utc::now();

    for run in candidates {
        let tasks = list_teamwork_tasks(db, &run.id).await?;
        let all_pending_before_reset =
            !tasks.is_empty() && tasks.iter().all(|t| t.status == "pending");

        let mut reset_keys: Vec<String> = Vec::new();
        for task in &tasks {
            if task.status == "in_progress" {
                query(
                    "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&task.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                if let Ok(updated_task) = get_teamwork_task(db, &task.id).await {
                    emit_task_updated(sink, &updated_task);
                }
                reset_keys.push(task.task_key.clone());
                summary.tasks_reset += 1;
            }
        }

        match run.status.as_str() {
            "paused" => {
                if !reset_keys.is_empty() {
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run.id.clone(),
                        None,
                        "system".to_string(),
                        "Orchestrator".to_string(),
                        "status".to_string(),
                        format!(
                            "App restarted. Reset orphaned in-progress tasks to pending: {}.",
                            reset_keys.join(", ")
                        ),
                    )
                    .await;
                }
            }
            "planning" => {
                if tasks.is_empty() {
                    let msg = "Interrupted while planning (app closed or restarted). Click Resume to retry planning.".to_string();
                    let _ = set_run_status(db, sink, &run.id, "paused", Some(msg.clone())).await?;
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run.id.clone(),
                        None,
                        "system".to_string(),
                        "Orchestrator".to_string(),
                        "status".to_string(),
                        msg,
                    )
                    .await;
                } else if all_pending_before_reset {
                    let _ =
                        set_run_status(db, sink, &run.id, "awaiting_approval", None).await?;
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run.id.clone(),
                        None,
                        "system".to_string(),
                        "Orchestrator".to_string(),
                        "status".to_string(),
                        "App restarted after plan was saved; ready to Approve & Run.".to_string(),
                    )
                    .await;
                } else {
                    let msg = "Interrupted while refining plan (app closed or restarted). Click Resume to continue.".to_string();
                    let _ = set_run_status(db, sink, &run.id, "paused", Some(msg.clone())).await?;
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run.id.clone(),
                        None,
                        "system".to_string(),
                        "Orchestrator".to_string(),
                        "status".to_string(),
                        msg,
                    )
                    .await;
                }
                summary.runs_reconciled += 1;
            }
            "running" => {
                let err_msg =
                    "Interrupted by app close or restart. Click Resume to continue.".to_string();
                let _ = set_run_status(db, sink, &run.id, "paused", Some(err_msg.clone())).await?;
                let note = if reset_keys.is_empty() {
                    err_msg
                } else {
                    format!(
                        "Interrupted by app close or restart. Reset in-progress tasks to pending: {}. Click Resume to continue.",
                        reset_keys.join(", ")
                    )
                };
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    None,
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    note,
                )
                .await;
                summary.runs_reconciled += 1;
            }
            "synthesizing" => {
                let msg = "Interrupted during final synthesis (app closed or restarted). Click Resume to finish.".to_string();
                let _ = set_run_status(db, sink, &run.id, "paused", Some(msg.clone())).await?;
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    None,
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    msg,
                )
                .await;
                summary.runs_reconciled += 1;
            }
            _ => {}
        }
    }

    Ok(summary)
}

async fn try_claim_active_run(
    acp_manager: &AcpSessionManager,
    run_id: &str,
) -> Option<(Arc<tokio::sync::Notify>, watch::Receiver<bool>)> {
    let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
    let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
    if notifiers.contains_key(run_id) || cancels.contains_key(run_id) {
        return None;
    }
    let run_notify = Arc::new(tokio::sync::Notify::new());
    let (cancel_tx, cancel_rx) = watch::channel(false);
    notifiers.insert(run_id.to_string(), run_notify.clone());
    cancels.insert(run_id.to_string(), cancel_tx);
    Some((run_notify, cancel_rx))
}

async fn release_active_run(
    acp_manager: &AcpSessionManager,
    run_id: &str,
    run_notify: &Arc<tokio::sync::Notify>,
) {
    let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
    let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
    let removed_own = if notifiers
        .get(run_id)
        .is_some_and(|existing| Arc::ptr_eq(existing, run_notify))
    {
        notifiers.remove(run_id);
        true
    } else {
        !notifiers.contains_key(run_id)
    };
    if removed_own {
        cancels.remove(run_id);
    }
}

fn tasks_to_upsert_inputs(tasks: &[TeamworkTask]) -> Vec<UpsertTeamworkTaskInput> {
    tasks
        .iter()
        .map(|t| UpsertTeamworkTaskInput {
            task_key: t.task_key.clone(),
            title: t.title.clone(),
            description: t.description.clone(),
            acceptance_criteria: t.acceptance_criteria.clone(),
            assigned_role: t.assigned_role.clone(),
            agent_connection_id: t.agent_connection_id.clone(),
            depends_on: serde_json::from_str(&t.depends_on_json).unwrap_or_default(),
            use_worktree: t.use_worktree,
            rework_target_task_key: t.rework_target_task_key.clone(),
        })
        .collect()
}

async fn set_run_status(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    status: &str,
    error: Option<String>,
) -> Result<TeamworkRun, String> {
    let now = Utc::now();
    query("UPDATE teamwork_runs SET status = ?, error = ?, updated_at = ? WHERE id = ?")
        .bind(status)
        .bind(&error)
        .bind(&now)
        .bind(run_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    let run = get_teamwork_run(db, run_id).await?;
    emit_run_updated(sink, &run);
    Ok(run)
}

async fn resolve_run_config(db: &Db, input: &StartTeamworkRunInput) -> Result<TeamworkRunConfig, String> {
    let session = service::get_session(db, input.session_id.clone()).await?;
    let preset = if input.auto_roles {
        None
    } else {
        match input.preset_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(pid) => get_team_preset(db, pid).await.ok(),
            None => None,
        }
    };

    let inherited_config_options = input
        .inherited_config_options
        .clone()
        .unwrap_or_default();

    let mut roles: Vec<TeamRoleConfig> = if input.auto_roles {
        vec![TeamRoleConfig {
            role: "planner".to_string(),
            label: "Planner".to_string(),
            agent_connection_id: session.agent_connection_id.clone(),
            config_options: HashMap::new(),
            instructions: "Design tailored worker roles for this goal and decompose the work into a minimal, clear DAG of tasks.".to_string(),
            enabled: true,
            target_node_id: None,
        }]
    } else if let Some(ref r) = input.roles {
        r.clone()
    } else if let Some(ref p) = preset {
        serde_json::from_str(&p.roles_json).unwrap_or_default()
    } else {
        Vec::new()
    };

    if roles.is_empty() {
        roles = default_team_roles(session.agent_connection_id.clone());
    }

    let workflow_mode = if input.auto_roles {
        TeamWorkflowMode::Dynamic
    } else {
        input
            .workflow_mode
            .or_else(|| {
                preset
                    .as_ref()
                    .map(|p| TeamWorkflowMode::from_str_lossy(&p.workflow_mode))
            })
            .unwrap_or(TeamWorkflowMode::Dynamic)
    };

    let workflow = if input.auto_roles {
        None
    } else if input.workflow.is_some() {
        input.workflow.clone()
    } else {
        preset
            .as_ref()
            .and_then(|p| p.workflow_json.as_deref())
            .and_then(|raw| serde_json::from_str::<TeamWorkflowDefinition>(raw).ok())
    };

    if matches!(
        workflow_mode,
        TeamWorkflowMode::Direct | TeamWorkflowMode::PlannerHydrated
    ) {
        let Some(ref wf) = workflow else {
            return Err(format!(
                "Workflow mode '{}' requires a workflow definition with at least one step.",
                workflow_mode.as_str()
            ));
        };
        validate_workflow_definition(wf, &roles)?;
    }

    Ok(TeamworkRunConfig {
        roles,
        max_parallel_workers: input
            .max_parallel_workers
            .or_else(|| preset.as_ref().map(|p| p.max_parallel_workers))
            .unwrap_or(3)
            .clamp(1, 8),
        max_retries: normalize_max_retries(
            input
                .max_retries
                .or_else(|| preset.as_ref().map(|p| p.max_retries))
                .unwrap_or(10),
        ),
        auto_run_plan: input
            .auto_run_plan
            .or_else(|| preset.as_ref().map(|p| p.auto_run_plan))
            .unwrap_or(false),
        auto_approve_workers: input
            .auto_approve_workers
            .or_else(|| preset.as_ref().map(|p| p.auto_approve_workers))
            .unwrap_or(true),
        auto_roles: input.auto_roles,
        inherited_config_options,
        workflow_mode,
        workflow,
    })
}

pub fn build_planner_prompt(goal: &str, cfg: &TeamworkRunConfig) -> String {
    if cfg.workflow_mode == TeamWorkflowMode::PlannerHydrated {
        if let Some(ref wf) = cfg.workflow {
            let allowed_keys: Vec<&str> = wf.nodes.iter().map(|n| n.node_key.trim()).collect();
            let steps_desc = wf
                .nodes
                .iter()
                .map(|n| {
                    let key = n.node_key.trim();
                    let deps = workflow_node_depends_on(wf, key);
                    let deps_str = if deps.is_empty() {
                        "[]".to_string()
                    } else {
                        format!(
                            "[{}]",
                            deps.iter()
                                .map(|d| format!("\"{}\"", d))
                                .collect::<Vec<_>>()
                                .join(", ")
                        )
                    };
                    let rework_str = n
                        .rework_target_node_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|rt| format!(", reworkTargetTaskKey: \"{}\"", rt))
                        .unwrap_or_default();
                    let template_instr = if n.instructions.trim().is_empty() {
                        "(hydrate for goal)".to_string()
                    } else {
                        n.instructions.trim().replace('\n', " ")
                    };
                    let template_criteria = if n.acceptance_criteria.trim().is_empty() {
                        "(hydrate for goal)".to_string()
                    } else {
                        n.acceptance_criteria.trim().replace('\n', " ")
                    };
                    format!(
                        "- `{key}` | role: `{role}` | dependsOn: {deps_str} | useWorktree: {wt}{rework_str}\n  - Template Title: {title}\n  - Template Instructions: {instr}\n  - Template Acceptance Criteria: {criteria}",
                        key = key,
                        role = n.role.trim(),
                        deps_str = deps_str,
                        wt = n.use_worktree,
                        rework_str = rework_str,
                        title = n.title.trim(),
                        instr = template_instr,
                        criteria = template_criteria,
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");

            return format!(
                r#"[Helix Agent Teamwork — Planning Phase (Workflow-Hydrated)]
You are the **Planner** hydrating a fixed multi-agent workflow DAG for a specific user goal.

Goal:
{goal}

Locked Workflow Topology (DO NOT add, remove, rename, or rewire nodes):
Required taskKeys: [{keys}]
{steps_desc}

Instructions:
1. You MUST emit **exactly** these taskKeys: [{keys}] — do NOT add extra tasks, omit any step, or change any `taskKey`, `assignedRole`, `dependsOn`, `useWorktree`, or `reworkTargetTaskKey`.
2. For each step, hydrate `title`, `description`, and `acceptanceCriteria` with concrete, goal-specific instructions, relevant files/modules, and clear verification criteria based on the user's goal and each step's template.
3. Call the `teamwork_upsert_tasks` MCP tool with the hydrated tasks (and optionally `teamwork_post_note` to share architectural context).
4. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` array of task objects in your reply with keys `taskKey`, `title`, `description`, `acceptanceCriteria`, `assignedRole`, `dependsOn`, `useWorktree`, `reworkTargetTaskKey`.
5. Stop after hydrating the plan — do NOT implement the tasks yourself."#,
                goal = goal,
                keys = allowed_keys.join(", "),
                steps_desc = steps_desc,
            );
        }
    }

    if cfg.auto_roles {
        return format!(
            r#"[Helix Agent Teamwork — Planning Phase (Auto Team)]
You are the **Planner** orchestrating a multi-agent team.

Goal:
{goal}

Mode: **Auto Team** — Design the best-suited team of worker roles for this specific goal (using the full conversation context above) AND break the goal into a task DAG in this single turn.

Instructions:
1. Design 2 to 5 tailored worker roles suited to the goal (e.g., `backend_engineer`, `frontend_engineer`, `qa_tester`, `reviewer` — or domain-specific roles). Each role should have:
   - `role`: lowercase `snake_case` identifier
   - `label`: short human-readable title
   - `instructions`: clear, actionable instructions for that role, including verification/rework expectations.
2. Break the goal into a minimal, clear DAG of tasks (`T1`, `T2`, ...) with concrete `acceptanceCriteria` and explicit `dependsOn` arrays.
3. Sequential phases (e.g., audit -> implement -> QA/verification) MUST declare `dependsOn` (e.g., `T2` depends on `["T1"]`, `T3` depends on `["T2"]`); only Stage 1 tasks that can truly run immediately in parallel should have `dependsOn: []`.
4. Assign each task's `assignedRole` to one of the worker `role` keys you designed.
5. Set `useWorktree: true` ONLY for parallel tasks that might edit overlapping files; leave `useWorktree: false` when tasks are sequential or read-only (like testing/reviewing).
6. Call the `teamwork_upsert_tasks` MCP tool passing BOTH `roles` (your designed worker roles) and `tasks` (and optionally `teamwork_post_note` to share context).
7. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` object in your reply with keys `roles` (array of `{{"role", "label", "instructions"}}`) and `tasks` (array of `{{"taskKey", "title", "description", "acceptanceCriteria", "assignedRole", "dependsOn", "useWorktree"}}`).
8. Stop after creating the roles and plan — do NOT implement the tasks yourself."#
        );
    }

    let roles_desc = cfg
        .roles
        .iter()
        .filter(|r| r.enabled && r.role != "planner")
        .map(|r| {
            let instr = if r.instructions.trim().is_empty() {
                String::new()
            } else {
                format!(" — {}", r.instructions.trim())
            };
            format!("- `{}` ({}){}", r.role, r.label, instr)
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        r#"[Helix Agent Teamwork — Planning Phase]
You are the **Planner** orchestrating a multi-agent team.

Goal:
{goal}

Available worker roles:
{roles_desc}

Instructions:
1. Break the goal into a minimal, clear DAG of tasks (`T1`, `T2`, ...) with concrete `acceptanceCriteria` and explicit `dependsOn` arrays.
2. Sequential phases (e.g., audit -> implement -> QA/verification) MUST declare `dependsOn` (e.g., `T2` depends on `["T1"]`, `T3` depends on `["T2"]`); only Stage 1 tasks that can truly run immediately in parallel should have `dependsOn: []`.
3. Assign each task to the best-suited `assignedRole` (e.g., `implementer`, `tester`, `reviewer`).
4. Set `useWorktree: true` ONLY for parallel tasks that might edit overlapping files; leave `useWorktree: false` when tasks are sequential or read-only (like testing/reviewing).
5. Call the `teamwork_upsert_tasks` MCP tool with your task list (and optionally `teamwork_post_note` to share context).
6. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` array of task objects in your reply with keys `taskKey`, `title`, `description`, `acceptanceCriteria`, `assignedRole`, `dependsOn`, `useWorktree`.
7. Stop after creating the plan — do NOT implement the tasks yourself."#
    )
}

async fn apply_role_agent_and_config(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    role_cfg: Option<&TeamRoleConfig>,
) {
    let Some(cfg) = role_cfg else {
        return;
    };
    if let Some(ref agent_id) = cfg.agent_connection_id {
        if !agent_id.trim().is_empty() {
            let _ = service::update_session_agent(
                db,
                acp_manager,
                session_id.to_string(),
                Some(agent_id.clone()),
            )
            .await;
        }
    }
    if !cfg.config_options.is_empty() {
        if service::connect_acp_session(sink.cloned(), db, acp_manager, session_id.to_string())
            .await
            .is_ok()
        {
            for (config_id, value) in &cfg.config_options {
                let _ = service::set_session_config_option(
                    sink.cloned(),
                    db,
                    acp_manager,
                    session_id.to_string(),
                    config_id.clone(),
                    value.clone(),
                )
                .await;
            }
        }
    }
}

pub async fn ensure_teamwork_mcp_attached(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &Arc<AcpSessionManager>,
) {
    let mut tmcp_guard = acp_manager.teamwork_mcp.lock().await;
    if tmcp_guard.is_none() {
        if let Ok(srv) = super::mcp::TeamworkMcpServer::start(db.clone()).await {
            *tmcp_guard = Some(srv);
        }
    }
    if let Some(ref srv) = *tmcp_guard {
        srv.set_event_sink(sink.cloned()).await;
        srv.set_acp_manager(acp_manager).await;
    }
}

pub async fn ensure_teamwork_mcp_attached_for_session(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
) {
    let has_binding = acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .contains_key(session_id);
    if has_binding {
        ensure_teamwork_mcp_attached(db, sink, acp_manager).await;
        return;
    }
    if let Ok(runs) = super::list_teamwork_runs_for_session(db, session_id.to_string()).await {
        if let Some(latest) = runs.first() {
            if matches!(
                latest.status.as_str(),
                "planning" | "awaiting_approval" | "running" | "paused" | "failed" | "synthesizing"
            ) {
                ensure_teamwork_mcp_attached(db, sink, acp_manager).await;
            }
        }
    }
}

pub async fn validate_teamwork_agents(
    db: &Db,
    session_id: &str,
    cfg: &TeamworkRunConfig,
) -> Result<(), String> {
    let session = service::get_session(db, session_id.to_string()).await?;
    let mut fallback_agent_id = session.agent_connection_id.clone();
    if fallback_agent_id.is_none() {
        if let Some(ref pid) = session.project_id {
            if let Ok(proj) = service::get_project(db, pid.clone()).await {
                fallback_agent_id = proj.default_agent_connection_id;
            }
        }
    }
    if fallback_agent_id.is_none() {
        if let Ok(all) = service::list_agent_connections(db).await {
            fallback_agent_id = all
                .iter()
                .find(|a| a.is_default)
                .or_else(|| all.first())
                .map(|a| a.id.clone());
        }
    }

    let mut checked = std::collections::HashSet::new();
    let mut candidate_agent_ids: Vec<Option<String>> = cfg
        .roles
        .iter()
        .map(|r| r.agent_connection_id.clone())
        .collect();
    if let Some(ref wf) = cfg.workflow {
        for node in &wf.nodes {
            if node.agent_connection_id.is_some() {
                candidate_agent_ids.push(node.agent_connection_id.clone());
            }
        }
    }
    for raw_agent_id in candidate_agent_ids {
        let resolved_id = raw_agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| fallback_agent_id.clone());
        if let Some(aid) = resolved_id {
            if checked.insert(aid.clone()) {
                if let Ok(agent) = service::get_agent_connection(db, aid).await {
                    if agent.transport == "hermes-gateway" {
                        return Err(format!(
                            "Agent '{}' uses Hermes Remote HTTP Gateway, which does not support Teamwork MCP tools. Select a local or SSH ACP agent instead.",
                            agent.name
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

/// Instantiates `teamwork_tasks` directly from `cfg.workflow` for `direct` workflow mode,
/// interpolating `{{goal}}` (or appending goal context), merging role defaults with per-step
/// overrides, and persisting `depends_on_json` and `rework_target_task_key`.
pub async fn instantiate_direct_workflow_tasks(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    goal: &str,
    cfg: &TeamworkRunConfig,
) -> Result<Vec<TeamworkTask>, String> {
    let wf = cfg
        .workflow
        .as_ref()
        .ok_or_else(|| "Direct workflow mode requires a workflow definition.".to_string())?;
    validate_workflow_definition(wf, &cfg.roles)?;

    let max_retries = normalize_max_retries(cfg.max_retries);
    let now = Utc::now();

    for (idx, node) in wf.nodes.iter().enumerate() {
        let key = node.node_key.trim().to_string();
        let role_key = node.role.trim().to_lowercase();
        let role_cfg = cfg
            .roles
            .iter()
            .find(|r| r.role.eq_ignore_ascii_case(&role_key));

        let raw_title = interpolate_workflow_text(&node.title, goal, false);
        let title = if raw_title.is_empty() {
            key.clone()
        } else {
            raw_title
        };
        let description = interpolate_workflow_text(&node.instructions, goal, true);
        let acceptance_criteria = interpolate_workflow_text(&node.acceptance_criteria, goal, false);

        let agent_connection_id = node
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
            });

        let mut merged_opts = role_cfg
            .map(|r| r.config_options.clone())
            .unwrap_or_default();
        for (k, v) in &node.config_options {
            if !v.trim().is_empty() {
                merged_opts.insert(k.clone(), v.clone());
            }
        }
        let config_options_json =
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

        let deps = workflow_node_depends_on(wf, &key);
        let deps_json = serde_json::to_string(&deps).map_err(|e| e.to_string())?;
        let rework_target = node
            .rework_target_node_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let id = Uuid::new_v4().to_string();
        query(
            "INSERT INTO teamwork_tasks (id, run_id, task_key, title, description, acceptance_criteria, assigned_role, agent_connection_id, config_options_json, depends_on_json, status, use_worktree, max_retries, position, target_node_id, rework_target_task_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(run_id)
        .bind(&key)
        .bind(&title)
        .bind(&description)
        .bind(&acceptance_criteria)
        .bind(&role_key)
        .bind(&agent_connection_id)
        .bind(&config_options_json)
        .bind(&deps_json)
        .bind(node.use_worktree)
        .bind(max_retries)
        .bind(idx as i64)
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

    list_teamwork_tasks(db, run_id).await
}

pub async fn start_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    input: StartTeamworkRunInput,
) -> Result<TeamworkRun, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
    let goal = input.goal_prompt.trim().to_string();
    if goal.is_empty() {
        return Err("Goal prompt cannot be empty".to_string());
    }
    let _ = service::get_session(&db, input.session_id.clone()).await?;
    let cfg = resolve_run_config(&db, &input).await?;
    validate_teamwork_agents(&db, &input.session_id, &cfg).await?;
    let cfg_json = serde_json::to_string(&cfg).map_err(|e| e.to_string())?;

    let initial_status = if cfg.workflow_mode == TeamWorkflowMode::Direct {
        if cfg.auto_run_plan {
            "running"
        } else {
            "awaiting_approval"
        }
    } else {
        "planning"
    };

    let run_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&input.session_id)
    .bind(&input.preset_id)
    .bind(&goal)
    .bind(initial_status)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .map_err(|e| e.to_string())?;

    if cfg.workflow_mode == TeamWorkflowMode::Direct {
        instantiate_direct_workflow_tasks(&db, sink.as_ref(), &run_id, &goal, &cfg).await?;
        let run = get_teamwork_run(&db, &run_id).await?;
        emit_run_updated(sink.as_ref(), &run);

        if cfg.auto_run_plan {
            let (run_notify, cancel_rx) = match try_claim_active_run(&acp_manager, &run_id).await {
                Some(handles) => handles,
                None => {
                    let (tx, rx) = watch::channel(false);
                    let notify = Arc::new(tokio::sync::Notify::new());
                    acp_manager
                        .teamwork_run_notifiers
                        .lock()
                        .await
                        .insert(run_id.clone(), notify.clone());
                    acp_manager
                        .teamwork_cancel_tokens
                        .lock()
                        .await
                        .insert(run_id.clone(), tx);
                    (notify, rx)
                }
            };
            let run_id_bg = run_id.clone();
            tokio::spawn(async move {
                execute_teamwork_dag_inner(sink, db, acp_manager, run_id_bg, run_notify, cancel_rx)
                    .await;
            });
        }
        return Ok(run);
    }

    let run = get_teamwork_run(&db, &run_id).await?;
    emit_run_updated(sink.as_ref(), &run);

    // Bind parent session as Planner and clear stale cached ACP client so helix-teamwork MCP attaches
    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .insert(
            input.session_id.clone(),
            TeamworkSessionBinding::Planner {
                run_id: run_id.clone(),
            },
        );
    if let Some(stale) = acp_manager.sessions.lock().await.remove(&input.session_id) {
        let _ = stale.client.close().await;
    }

    let run_id_bg = run_id.clone();
    let session_id_bg = input.session_id.clone();
    let (run_notify, cancel_rx) = match try_claim_active_run(&acp_manager, &run_id).await {
        Some(handles) => handles,
        None => {
            let (tx, rx) = watch::channel(false);
            let notify = Arc::new(tokio::sync::Notify::new());
            acp_manager
                .teamwork_run_notifiers
                .lock()
                .await
                .insert(run_id.clone(), notify.clone());
            acp_manager
                .teamwork_cancel_tokens
                .lock()
                .await
                .insert(run_id.clone(), tx);
            (notify, rx)
        }
    };
    tokio::spawn(async move {
        run_planner_phase(
            sink,
            db,
            acp_manager,
            run_id_bg,
            session_id_bg,
            goal,
            cfg,
            run_notify,
            cancel_rx,
        )
        .await;
    });

    Ok(run)
}

#[allow(clippy::too_many_arguments)]
async fn run_planner_phase(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    session_id: String,
    goal: String,
    cfg: TeamworkRunConfig,
    run_notify: Arc<tokio::sync::Notify>,
    cancel_rx: watch::Receiver<bool>,
) {
    let planner_role = cfg.roles.iter().find(|r| r.role == "planner");
    apply_role_agent_and_config(
        sink.as_ref(),
        &db,
        &acp_manager,
        &session_id,
        planner_role,
    )
    .await;

    let planner_prompt = build_planner_prompt(&goal, &cfg);
    if let Err(err) = service::send_prompt(
        sink.clone(),
        &db,
        &acp_manager,
        session_id.clone(),
        planner_prompt,
        None,
    )
    .await
    {
        let cancelled = *cancel_rx.borrow()
            || get_teamwork_run(&db, &run_id)
                .await
                .map(|r| r.status == "cancelled")
                .unwrap_or(false);
        if !cancelled {
            let _ = set_run_status(&db, sink.as_ref(), &run_id, "failed", Some(err)).await;
        }
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        return;
    }

    let cancelled = *cancel_rx.borrow()
        || get_teamwork_run(&db, &run_id)
            .await
            .map(|r| r.status == "cancelled")
            .unwrap_or(false);
    if cancelled {
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        return;
    }

    // Check if Planner populated tasks via MCP; if not, try JSON fallback
    let mut tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
    if tasks.is_empty() {
        if let Ok(msgs) = service::list_messages_for_session(&db, session_id.clone()).await {
            if let Some(last_assistant) = msgs.into_iter().rev().find(|m| m.role == "assistant") {
                if let Some((fallback_tasks, fallback_roles)) =
                    parse_json_plan_with_roles_fallback(&last_assistant.content)
                {
                    let task_roles: Vec<String> = fallback_tasks
                        .iter()
                        .map(|t| t.assigned_role.clone())
                        .collect();
                    let _ = apply_auto_generated_roles(
                        &db,
                        sink.as_ref(),
                        &run_id,
                        &fallback_roles,
                        &task_roles,
                    )
                    .await;
                    if let Ok(saved) = upsert_teamwork_tasks(
                        &db,
                        sink.as_ref(),
                        run_id.clone(),
                        fallback_tasks,
                    )
                    .await
                    {
                        tasks = saved;
                    }
                }
            }
        }
    } else if cfg.auto_roles {
        let task_roles: Vec<String> = tasks.iter().map(|t| t.assigned_role.clone()).collect();
        let _ =
            apply_auto_generated_roles(&db, sink.as_ref(), &run_id, &[], &task_roles).await;
    }

    if tasks.is_empty() {
        let _ = set_run_status(
            &db,
            sink.as_ref(),
            &run_id,
            "failed",
            Some("Planner did not produce any tasks on the teamwork board.".to_string()),
        )
        .await;
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        return;
    }

    if cfg.auto_run_plan {
        let _ = set_run_status(&db, sink.as_ref(), &run_id, "running", None).await;
        execute_teamwork_dag_inner(sink, db, acp_manager, run_id, run_notify, cancel_rx).await;
    } else {
        let _ = set_run_status(&db, sink.as_ref(), &run_id, "awaiting_approval", None).await;
        release_active_run(&acp_manager, &run_id, &run_notify).await;
    }
}

/// Resumes an interrupted, paused, failed, or awaiting-approval teamwork run.
/// Idempotent: if the run already has an active orchestration loop in memory,
/// returns the current run without spawning a duplicate loop.
pub async fn resume_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) -> Result<TeamworkRun, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
    let run = get_teamwork_run(&db, &run_id).await?;
    if run.status == "completed" || run.status == "cancelled" {
        return Err(format!(
            "Run cannot be resumed from status '{}'",
            run.status
        ));
    }

    // Fast idempotency check before any DB mutations
    let already_active = {
        let notifiers = acp_manager.teamwork_run_notifiers.lock().await;
        let cancels = acp_manager.teamwork_cancel_tokens.lock().await;
        notifiers.contains_key(&run_id) || cancels.contains_key(&run_id)
    };
    if already_active {
        return Ok(run);
    }

    let tasks = list_teamwork_tasks(&db, &run_id).await?;
    if tasks.is_empty() {
        let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
        validate_teamwork_agents(&db, &run.session_id, &cfg).await?;
    } else {
        let inputs = tasks_to_upsert_inputs(&tasks);
        validate_task_dag(&inputs)?;
    }

    // Atomically claim the active-run slot before mutating DB or spawning to prevent TOCTOU races
    let Some((run_notify, cancel_rx)) = try_claim_active_run(&acp_manager, &run_id).await else {
        return get_teamwork_run(&db, &run_id).await;
    };

    // Re-bind parent session as Planner so live orchestrator tools & hints work after restart
    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .insert(
            run.session_id.clone(),
            TeamworkSessionBinding::Planner {
                run_id: run.id.clone(),
            },
        );

    if tasks.is_empty() {
        // Branch A: Interrupted or failed during planning (no saved tasks yet)
        let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
        if let Some(stale) = acp_manager.sessions.lock().await.remove(&run.session_id) {
            let _ = stale.client.close().await;
        }
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run.id.clone(),
            None,
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            "Resumed teamwork planning.".to_string(),
        )
        .await;

        let updated = match set_run_status(&db, sink.as_ref(), &run_id, "planning", None).await {
            Ok(r) => r,
            Err(e) => {
                release_active_run(&acp_manager, &run_id, &run_notify).await;
                return Err(e);
            }
        };

        let run_id_bg = run.id.clone();
        let session_id_bg = run.session_id.clone();
        let goal_bg = run.goal_prompt.clone();
        tokio::spawn(async move {
            run_planner_phase(
                sink,
                db,
                acp_manager,
                run_id_bg,
                session_id_bg,
                goal_bg,
                cfg,
                run_notify,
                cancel_rx,
            )
            .await;
        });

        return Ok(updated);
    }

    // Branch B: Saved tasks exist (interrupted running, paused, failed, awaiting_approval, or synthesizing)
    let now = Utc::now();
    let mut needs_rework_ids: Vec<String> = Vec::new();
    let mut all_done = true;

    for task in &tasks {
        match task.status.as_str() {
            "in_progress" => {
                all_done = false;
                if let Err(e) = query(
                    "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&task.id)
                .execute(&db)
                .await
                {
                    release_active_run(&acp_manager, &run_id, &run_notify).await;
                    return Err(e.to_string());
                }
                if let Ok(updated_task) = get_teamwork_task(&db, &task.id).await {
                    emit_task_updated(sink.as_ref(), &updated_task);
                }
            }
            "failed" | "blocked" => {
                all_done = false;
                if let Err(e) = query(
                    "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, remote_task_id = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&task.id)
                .execute(&db)
                .await
                {
                    release_active_run(&acp_manager, &run_id, &run_notify).await;
                    return Err(e.to_string());
                }
                if let Ok(updated_task) = get_teamwork_task(&db, &task.id).await {
                    emit_task_updated(sink.as_ref(), &updated_task);
                }
            }
            "needs_rework" => {
                all_done = false;
                needs_rework_ids.push(task.id.clone());
            }
            "completed" | "skipped" => {}
            _ => {
                all_done = false;
            }
        }
    }

    for tid in needs_rework_ids {
        let _ = handle_worker_rework_or_failure(&db, sink.as_ref(), &tid).await;
    }

    if all_done {
        // Interrupted during synthesis: evict stale cached ACP client so the fresh MCP port attaches
        if let Some(stale) = acp_manager.sessions.lock().await.remove(&run.session_id) {
            let _ = stale.client.close().await;
        }
    }

    let _ = add_teamwork_note(
        &db,
        sink.as_ref(),
        run.id.clone(),
        None,
        "system".to_string(),
        "Orchestrator".to_string(),
        "status".to_string(),
        "Resumed teamwork run.".to_string(),
    )
    .await;

    let updated = match set_run_status(&db, sink.as_ref(), &run_id, "running", None).await {
        Ok(r) => r,
        Err(e) => {
            release_active_run(&acp_manager, &run_id, &run_notify).await;
            return Err(e);
        }
    };

    tokio::spawn(async move {
        execute_teamwork_dag_inner(sink, db, acp_manager, run_id, run_notify, cancel_rx).await;
    });

    Ok(updated)
}

pub async fn approve_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) -> Result<TeamworkRun, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
    let run = get_teamwork_run(&db, &run_id).await?;
    if run.status == "paused" {
        return resume_teamwork_run(sink, db, acp_manager, run_id).await;
    }
    if run.status != "awaiting_approval" {
        return Err(format!(
            "Run cannot be approved from status '{}'",
            run.status
        ));
    }

    let tasks = list_teamwork_tasks(&db, &run_id).await?;
    if tasks.is_empty() {
        return Err("Cannot approve a run with no tasks".to_string());
    }
    let inputs = tasks_to_upsert_inputs(&tasks);
    validate_task_dag(&inputs)?;

    let Some((run_notify, cancel_rx)) = try_claim_active_run(&acp_manager, &run_id).await else {
        return get_teamwork_run(&db, &run_id).await;
    };

    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .insert(
            run.session_id.clone(),
            TeamworkSessionBinding::Planner {
                run_id: run.id.clone(),
            },
        );

    let now = Utc::now();
    for task in &tasks {
        if task.status == "in_progress" {
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&task.id)
            .execute(&db)
            .await;
            if let Ok(updated_task) = get_teamwork_task(&db, &task.id).await {
                emit_task_updated(sink.as_ref(), &updated_task);
            }
        }
    }

    let updated = match set_run_status(&db, sink.as_ref(), &run_id, "running", None).await {
        Ok(r) => r,
        Err(e) => {
            release_active_run(&acp_manager, &run_id, &run_notify).await;
            return Err(e);
        }
    };
    tokio::spawn(async move {
        execute_teamwork_dag_inner(sink, db, acp_manager, run_id, run_notify, cancel_rx).await;
    });
    Ok(updated)
}

pub async fn refine_teamwork_plan(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    feedback: String,
) -> Result<TeamworkRun, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
    let feedback_trimmed = feedback.trim().to_string();
    if feedback_trimmed.is_empty() {
        return Err("Feedback cannot be empty".to_string());
    }

    let run = get_teamwork_run(&db, &run_id).await?;
    if run.status != "awaiting_approval" && run.status != "paused" {
        return Err(format!(
            "Plan cannot be refined from status '{}'",
            run.status
        ));
    }

    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
    let task_lines = tasks
        .iter()
        .map(|t| {
            let deps: Vec<String> = serde_json::from_str(&t.depends_on_json).unwrap_or_default();
            let dep_str = if deps.is_empty() {
                "none".to_string()
            } else {
                deps.join(", ")
            };
            format!(
                "- {} [{}] {} (dependsOn: {})",
                t.task_key, t.assigned_role, t.title, dep_str
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let roles_desc = cfg
        .roles
        .iter()
        .filter(|r| r.enabled && r.role != "planner")
        .map(|r| {
            let instr = if r.instructions.trim().is_empty() {
                String::new()
            } else {
                format!(" — {}", r.instructions.trim())
            };
            format!("- `{}` ({}){}", r.role, r.label, instr)
        })
        .collect::<Vec<_>>()
        .join("\n");

    let updated = set_run_status(&db, sink.as_ref(), &run_id, "planning", None).await?;

    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .insert(
            run.session_id.clone(),
            TeamworkSessionBinding::Planner {
                run_id: run_id.clone(),
            },
        );

    let session_id_bg = run.session_id.clone();
    let run_id_bg = run_id.clone();
    tokio::spawn(async move {
        let refine_prompt = format!(
            r#"[Helix Agent Teamwork — Plan Refinement]
The user reviewed the current task plan for goal: "{goal}" and requested the following changes:

User Feedback:
{feedback}

Current Tasks:
{tasks}

Available worker roles:
{roles}

Instructions:
1. Update the plan to address the user's feedback using `teamwork_upsert_tasks` (reuse existing `taskKey`s to update them, add new `taskKey`s if needed, and keep `dependsOn` acyclic).
2. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` array of task objects in your reply.
3. Stop after updating the plan — do NOT implement the tasks yourself."#,
            goal = run.goal_prompt,
            feedback = feedback_trimmed,
            tasks = if task_lines.is_empty() {
                "(none)".to_string()
            } else {
                task_lines
            },
            roles = roles_desc,
        );

        if let Err(err) = service::send_prompt(
            sink.clone(),
            &db,
            &acp_manager,
            session_id_bg.clone(),
            refine_prompt,
            None,
        )
        .await
        {
            let _ =
                set_run_status(&db, sink.as_ref(), &run_id_bg, "awaiting_approval", Some(err))
                    .await;
            return;
        }

        if let Ok(msgs) = service::list_messages_for_session(&db, session_id_bg).await {
            if let Some(last_assistant) =
                msgs.into_iter().rev().find(|m| m.role == "assistant")
            {
                if let Some((fallback_tasks, fallback_roles)) =
                    parse_json_plan_with_roles_fallback(&last_assistant.content)
                {
                    let task_roles: Vec<String> = fallback_tasks
                        .iter()
                        .map(|t| t.assigned_role.clone())
                        .collect();
                    let _ = apply_auto_generated_roles(
                        &db,
                        sink.as_ref(),
                        &run_id_bg,
                        &fallback_roles,
                        &task_roles,
                    )
                    .await;
                    let _ = upsert_teamwork_tasks(
                        &db,
                        sink.as_ref(),
                        run_id_bg.clone(),
                        fallback_tasks,
                    )
                    .await;
                }
            }
        }

        let _ =
            set_run_status(&db, sink.as_ref(), &run_id_bg, "awaiting_approval", None).await;
    });

    Ok(updated)
}

async fn run_single_worker_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: TeamworkRun,
    cfg: TeamworkRunConfig,
    task: TeamworkTask,
) -> String {
    let executor = select_worker_executor_for_task(&db, &task, &cfg).await;
    let outcome = executor
        .execute(WorkerExecContext {
            sink,
            db,
            acp_manager,
            run,
            cfg,
            task,
        })
        .await;
    outcome.task_id
}

pub(super) async fn mark_task_failed(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: &str,
    err: String,
) -> Result<(), String> {
    query(
        "UPDATE teamwork_tasks SET status = 'failed', result_summary = ?, rework_feedback = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&err)
    .bind(&err)
    .bind(&Utc::now())
    .bind(task_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    if let Ok(updated) = get_teamwork_task(db, task_id).await {
        emit_task_updated(sink, &updated);
    }
    Ok(())
}

pub(super) async fn build_worker_prompt(
    db: &Db,
    run: &TeamworkRun,
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
) -> String {
    let all_tasks = list_teamwork_tasks(db, &run.id).await.unwrap_or_default();
    let deps: Vec<String> = serde_json::from_str(&task.depends_on_json).unwrap_or_default();
    let dep_context = deps
        .iter()
        .filter_map(|k| all_tasks.iter().find(|t| &t.task_key == k))
        .map(|t| {
            let wt = t
                .worktree_branch
                .as_deref()
                .map(|b| format!(" [branch: {}]", b))
                .unwrap_or_default();
            let summary = t
                .result_summary
                .as_deref()
                .unwrap_or("(no summary)")
                .chars()
                .take(800)
                .collect::<String>();
            format!("- {} ({}){}: {}", t.task_key, t.title, wt, summary)
        })
        .collect::<Vec<_>>()
        .join("\n");

    let notes = list_teamwork_notes(db, &run.id).await.unwrap_or_default();
    let recent_notes = notes
        .into_iter()
        .rev()
        .take(10)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|n| format!("- [{}] {}: {}", n.kind, n.author_label, n.content))
        .collect::<Vec<_>>()
        .join("\n");

    let role_instr = role_cfg
        .map(|r| r.instructions.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("Complete your assigned task accurately.");

    let rework_section = task
        .rework_feedback
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|fb| format!("\n[REWORK FEEDBACK — MUST ADDRESS]\n{}\n", fb))
        .unwrap_or_default();

    let artifacts_dir = teamwork_run_artifacts_dir(&run.id);
    let _ = std::fs::create_dir_all(&artifacts_dir);
    let artifacts_dir_str = artifacts_dir.to_string_lossy().to_string();

    format!(
        r#"[Helix Agent Teamwork — Worker Assignment]
Role: {role}
Role Instructions: {role_instr}
Overall Goal: {goal}

Assigned Task [{key}]: {title}
Description:
{desc}

Acceptance Criteria:
{criteria}
{rework_section}
Dependency Outputs:
{deps_block}

Shared Board Notes:
{notes_block}

Shared Run Artifacts Dir: {artifacts_dir}
(Save screenshots, HTML captures, or intermediate reports here and cite their paths in your handoff note so downstream tasks can inspect them directly without re-running captures.)

Coordination Instructions:
- Worker sessions are non-interactive and do NOT receive automatic wakeups after you end your turn. Never background a long-running command/build/test and end your turn waiting for it — run commands synchronously or poll until they finish before responding.
- Do NOT write long-term memory from worker sessions (memory tools are read-only for workers; the planner records run-level memory).
- Use `teamwork_post_note` to share important handoffs or findings.
- You MUST call `teamwork_report_task_result` once all deliverables and checks are finished (outcome `completed`, `needs_rework` with `targetTaskKey` and `feedback`, or `failed`)."#,
        role = task.assigned_role,
        role_instr = role_instr,
        goal = run.goal_prompt,
        key = task.task_key,
        title = task.title,
        desc = task.description,
        criteria = if task.acceptance_criteria.trim().is_empty() {
            "None specified"
        } else {
            task.acceptance_criteria.trim()
        },
        rework_section = rework_section,
        deps_block = if dep_context.is_empty() {
            "(none)"
        } else {
            &dep_context
        },
        notes_block = if recent_notes.is_empty() {
            "(none)"
        } else {
            &recent_notes
        },
        artifacts_dir = artifacts_dir_str,
    )
}

pub async fn execute_teamwork_dag(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) {
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let run_notify = Arc::new(tokio::sync::Notify::new());
    {
        let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
        let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
        notifiers.insert(run_id.clone(), run_notify.clone());
        cancels.insert(run_id.clone(), cancel_tx);
    }
    execute_teamwork_dag_inner(sink, db, acp_manager, run_id, run_notify, cancel_rx).await;
}

async fn execute_teamwork_dag_inner(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    run_notify: Arc<tokio::sync::Notify>,
    cancel_rx: watch::Receiver<bool>,
) {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;

    let mut join_set: JoinSet<(String, u64)> = JoinSet::new();
    let mut active_task_runs: HashMap<String, u64> = HashMap::new();
    let mut spawn_seq: u64 = 0;

    loop {
        if *cancel_rx.borrow() {
            join_set.abort_all();
            let _ = set_run_status(&db, sink.as_ref(), &run_id, "cancelled", None).await;
            break;
        }

        let Ok(run) = get_teamwork_run(&db, &run_id).await else {
            break;
        };
        let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
        let tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();

        if active_task_runs.is_empty()
            && tasks
                .iter()
                .all(|t| t.status == "completed" || t.status == "skipped")
        {
            run_final_synthesis(sink.as_ref(), &db, &acp_manager, &run).await;
            break;
        }

        let ready = select_ready_tasks(&tasks, cfg.max_parallel_workers.max(1) as usize);
        for task in ready {
            if active_task_runs.contains_key(&task.id) {
                continue;
            }
            let now = Utc::now();
            let _ = query("UPDATE teamwork_tasks SET status = 'in_progress', updated_at = ? WHERE id = ?")
                .bind(&now)
                .bind(&task.id)
                .execute(&db)
                .await;
            if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }

            let tid = task.id.clone();
            spawn_seq += 1;
            let seq = spawn_seq;
            active_task_runs.insert(tid.clone(), seq);
            let s = sink.clone();
            let d = db.clone();
            let m = acp_manager.clone();
            let r = run.clone();
            let c = cfg.clone();
            let handle = join_set.spawn(async move {
                let id = run_single_worker_task(s, d, m, r, c, task).await;
                (id, seq)
            });
            acp_manager
                .teamwork_task_abort_handles
                .lock()
                .await
                .insert(tid, handle);
        }

        if join_set.is_empty() {
            active_task_runs.clear();
            {
                let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
                if notifiers
                    .get(&run_id)
                    .is_some_and(|existing| Arc::ptr_eq(existing, &run_notify))
                {
                    notifiers.remove(&run_id);
                }
            }

            let tasks_after = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
            let all_done = tasks_after
                .iter()
                .all(|t| t.status == "completed" || t.status == "skipped");
            let has_ready =
                !select_ready_tasks(&tasks_after, cfg.max_parallel_workers.max(1) as usize)
                    .is_empty();

            if all_done || has_ready {
                let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
                if !notifiers.contains_key(&run_id) {
                    notifiers.insert(run_id.clone(), run_notify.clone());
                    drop(notifiers);
                    continue;
                }
                break;
            }

            let newer_loop_active = acp_manager
                .teamwork_run_notifiers
                .lock()
                .await
                .contains_key(&run_id);
            if newer_loop_active {
                break;
            }

            if tasks_after
                .iter()
                .any(|t| t.status == "blocked" || t.status == "failed")
            {
                let _ = set_run_status(&db, sink.as_ref(), &run_id, "paused", None).await;
            } else {
                let _ = set_run_status(
                    &db,
                    sink.as_ref(),
                    &run_id,
                    "failed",
                    Some("No runnable tasks remaining (dependency deadlock).".to_string()),
                )
                .await;
            }
            break;
        }

        tokio::select! {
            res = join_set.join_next() => {
                if let Some(join_res) = res {
                    match join_res {
                        Ok((finished_task_id, seq)) => {
                            if active_task_runs.get(&finished_task_id) == Some(&seq) {
                                active_task_runs.remove(&finished_task_id);
                                acp_manager
                                    .teamwork_task_abort_handles
                                    .lock()
                                    .await
                                    .remove(&finished_task_id);
                                let _ = handle_worker_rework_or_failure(&db, sink.as_ref(), &finished_task_id).await;
                                if let Ok(stats) = get_teamwork_run_stats(&db, &run_id).await {
                                    emit_stats_updated(sink.as_ref(), &stats);
                                }
                            }
                        }
                        Err(_) => {
                            // Task was aborted via retry_teamwork_task; reconcile active_task_runs from DB.
                            let latest = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
                            active_task_runs.retain(|id, _| {
                                latest.iter().any(|t| &t.id == id && t.status == "in_progress")
                            });
                        }
                    }
                }
            }
            _ = run_notify.notified() => {
                // Reconcile active_task_runs in case a running task was aborted & reset to pending.
                let latest = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
                active_task_runs.retain(|id, _| {
                    latest.iter().any(|t| &t.id == id && t.status == "in_progress")
                });
            }
        }
    }

    let removed_own_notifier = {
        let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
        if notifiers
            .get(&run_id)
            .is_some_and(|existing| Arc::ptr_eq(existing, &run_notify))
        {
            notifiers.remove(&run_id);
            true
        } else {
            !notifiers.contains_key(&run_id)
        }
    };
    if removed_own_notifier {
        acp_manager
            .teamwork_cancel_tokens
            .lock()
            .await
            .remove(&run_id);
    }
}

async fn run_final_synthesis(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    run: &TeamworkRun,
) {
    let _ = set_run_status(db, sink, &run.id, "synthesizing", None).await;
    let tasks = list_teamwork_tasks(db, &run.id).await.unwrap_or_default();
    let task_lines = tasks
        .iter()
        .map(|t| {
            let wt = t
                .worktree_branch
                .as_deref()
                .map(|b| format!(" (worktree branch: {})", b))
                .unwrap_or_default();
            let summary = t.result_summary.as_deref().unwrap_or("No summary");
            format!("- {} [{}] {}: {}{}", t.task_key, t.status, t.title, summary, wt)
        })
        .collect::<Vec<_>>()
        .join("\n");

    let artifacts = super::list_teamwork_run_artifacts(&run.id);
    let artifacts_section = if artifacts.is_empty() {
        String::new()
    } else {
        let lines = artifacts
            .iter()
            .map(|a| {
                let norm = a.path.replace('\\', "/");
                let url_path = if norm.starts_with('/') {
                    format!("file://{}", norm)
                } else {
                    format!("file:///{}", norm)
                };
                format!("- [{}]({}) ({} bytes)", a.name, url_path, a.size_bytes)
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "\n\nRun Artifact Files:\n{}\n(When mentioning deliverable files in your summary, link them using these exact `[filename](file:///...)` markdown links so the user can click to view them.)",
            lines
        )
    };

    let synth_prompt = format!(
        r#"[Helix Agent Teamwork — Final Synthesis]
All scheduled tasks for goal: "{}" have finished.

Task Results:
{}{}

Please provide a concise, clear final summary for the user covering what was implemented, verification/test outcomes, and any worktree branches ready for review/merge."#,
        run.goal_prompt, task_lines, artifacts_section
    );

    let _ = service::send_prompt(
        sink.cloned(),
        db,
        acp_manager,
        run.session_id.clone(),
        synth_prompt,
        None,
    )
    .await;

    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .remove(&run.session_id);
    if let Ok(stats) = get_teamwork_run_stats(db, &run.id).await {
        emit_stats_updated(sink, &stats);
    }
    let was_cancelled = get_teamwork_run(db, &run.id)
        .await
        .map(|r| r.status == "cancelled")
        .unwrap_or(false);
    if !was_cancelled {
        let _ = set_run_status(db, sink, &run.id, "completed", None).await;
    }
}

pub async fn cancel_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) -> Result<TeamworkRun, String> {
    if let Some(tx) = acp_manager.teamwork_cancel_tokens.lock().await.get(&run_id) {
        let _ = tx.send(true);
    }

    let tasks = list_teamwork_tasks(&db, &run_id).await?;
    for t in &tasks {
        if t.status == "in_progress" {
            let _ = cancel_worker_task(&db, &acp_manager, &t.id).await;
            let _ = query("UPDATE teamwork_tasks SET status = 'failed', updated_at = ? WHERE id = ?")
                .bind(&Utc::now())
                .bind(&t.id)
                .execute(&db)
                .await;
            if let Ok(updated) = get_teamwork_task(&db, &t.id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }
        }
    }
    acp_manager.task_tokens.revoke_for_run(&run_id).await;

    let run = set_run_status(&db, sink.as_ref(), &run_id, "cancelled", None).await?;
    acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .remove(&run.session_id);
    Ok(run)
}

pub async fn retry_teamwork_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    task_id: String,
    assigned_role: Option<String>,
    agent_connection_id: Option<String>,
    config_options: Option<HashMap<String, String>>,
) -> Result<TeamworkTask, String> {
    ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
    let existing = get_teamwork_task(&db, &task_id).await?;
    let was_in_progress = existing.status == "in_progress";
    let old_worker_session_id = existing.worker_session_id.clone();

    if was_in_progress {
        if let Some(ref wsid) = old_worker_session_id {
            acp_manager
                .teamwork_session_bindings
                .lock()
                .await
                .remove(wsid);
        }
    }

    let role = assigned_role
        .map(|r| r.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or(existing.assigned_role);
    let agent = if agent_connection_id.is_some() {
        agent_connection_id
    } else {
        existing.agent_connection_id
    };
    let config_options_json = match config_options {
        Some(opts) => serde_json::to_string(&opts).unwrap_or_else(|_| "{}".to_string()),
        None => existing.config_options_json,
    };

    // Update DB to `pending` BEFORE aborting the running worker so `execute_teamwork_dag`
    // immediately sees the task as runnable when the abort wakes its `join_set.join_next()`.
    query(
        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&role)
    .bind(&agent)
    .bind(&config_options_json)
    .bind(&Utc::now())
    .bind(&task_id)
    .execute(&db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = get_teamwork_task(&db, &task_id).await?;
    emit_task_updated(sink.as_ref(), &updated);

    if was_in_progress {
        if let Some(handle) = acp_manager
            .teamwork_task_abort_handles
            .lock()
            .await
            .remove(&task_id)
        {
            handle.abort();
        }
        let cancel_db = db.clone();
        let cancel_mgr = acp_manager.clone();
        let cancel_tid = task_id.clone();
        let cancel_wsid = old_worker_session_id.clone();
        tokio::spawn(async move {
            let _ = cancel_worker_task(&cancel_db, &cancel_mgr, &cancel_tid).await;
            if let Some(wsid) = cancel_wsid {
                let _ = service::cancel_prompt(None, &cancel_mgr, wsid.clone()).await;
                cancel_mgr.browser_pool.close_session(&wsid).await;
            }
        });
    }

    let run = get_teamwork_run(&db, &updated.run_id).await?;
    if run.status == "paused" || run.status == "failed" || run.status == "completed" {
        let _ = set_run_status(&db, sink.as_ref(), &run.id, "running", None).await;
        let run_id = run.id.clone();
        tokio::spawn(async move {
            execute_teamwork_dag(sink, db, acp_manager, run_id).await;
        });
    } else if run.status == "running" {
        let notifier = acp_manager
            .teamwork_run_notifiers
            .lock()
            .await
            .get(&run.id)
            .cloned();
        if let Some(notify) = notifier {
            notify.notify_one();
        } else {
            let run_id = run.id.clone();
            tokio::spawn(async move {
                execute_teamwork_dag(sink, db, acp_manager, run_id).await;
            });
        }
    }

    Ok(updated)
}

pub async fn update_teamwork_run_config(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    max_retries: Option<i64>,
    max_parallel_workers: Option<i64>,
    roles: Option<Vec<TeamRoleConfig>>,
) -> Result<TeamworkRun, String> {
    let run = get_teamwork_run(&db, &run_id).await?;
    let mut cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let mut normalized_retries: Option<i64> = None;

    if let Some(r) = max_retries {
        let norm = normalize_max_retries(r);
        cfg.max_retries = norm;
        normalized_retries = Some(norm);
    }
    if let Some(p) = max_parallel_workers {
        cfg.max_parallel_workers = p.clamp(1, 8);
    }
    if let Some(new_roles) = roles {
        if !new_roles.is_empty() {
            cfg.roles = new_roles;
        }
    }

    let cfg_json = serde_json::to_string(&cfg).map_err(|e| e.to_string())?;
    let now = Utc::now();
    query("UPDATE teamwork_runs SET config_json = ?, updated_at = ? WHERE id = ?")
        .bind(&cfg_json)
        .bind(&now)
        .bind(&run_id)
        .execute(&db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(norm) = normalized_retries {
        query("UPDATE teamwork_tasks SET max_retries = ?, updated_at = ? WHERE run_id = ?")
            .bind(norm)
            .bind(&now)
            .bind(&run_id)
            .execute(&db)
            .await
            .map_err(|e| e.to_string())?;

        if let Ok(tasks) = list_teamwork_tasks(&db, &run_id).await {
            for t in tasks {
                emit_task_updated(sink.as_ref(), &t);
            }
        }
    }

    let updated = get_teamwork_run(&db, &run_id).await?;
    emit_run_updated(sink.as_ref(), &updated);

    if let Some(notify) = acp_manager
        .teamwork_run_notifiers
        .lock()
        .await
        .get(&run_id)
        .cloned()
    {
        notify.notify_one();
    }

    Ok(updated)
}

#[allow(clippy::too_many_arguments)]
pub async fn orchestrator_retry_teamwork_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    task_id: String,
    feedback: Option<String>,
    reset_downstream: bool,
    assigned_role: Option<String>,
    agent_connection_id: Option<String>,
    config_options: Option<HashMap<String, String>>,
) -> Result<TeamworkTask, String> {
    let existing = get_teamwork_task(&db, &task_id).await?;
    let now = Utc::now();

    if let Some(fb) = feedback.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        query("UPDATE teamwork_tasks SET rework_feedback = ?, updated_at = ? WHERE id = ?")
            .bind(fb)
            .bind(&now)
            .bind(&task_id)
            .execute(&db)
            .await
            .map_err(|e| e.to_string())?;
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            existing.run_id.clone(),
            Some(existing.id.clone()),
            "planner".to_string(),
            "Orchestrator".to_string(),
            "rework_request".to_string(),
            format!("Restarting {}: {}", existing.task_key, fb),
        )
        .await;
    }

    if reset_downstream {
        let all_tasks = list_teamwork_tasks(&db, &existing.run_id).await?;
        let downstream = collect_downstream_keys(&existing.task_key, &all_tasks);
        for dt in &all_tasks {
            if dt.id == existing.id || !downstream.contains(&dt.task_key) {
                continue;
            }
            if dt.status == "in_progress" {
                if let Some(ref wsid) = dt.worker_session_id {
                    acp_manager
                        .teamwork_session_bindings
                        .lock()
                        .await
                        .remove(wsid);
                }
                query(
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&dt.id)
                .execute(&db)
                .await
                .map_err(|e| e.to_string())?;
                if let Ok(updated) = get_teamwork_task(&db, &dt.id).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
                if let Some(handle) = acp_manager
                    .teamwork_task_abort_handles
                    .lock()
                    .await
                    .remove(&dt.id)
                {
                    handle.abort();
                }
                if let Some(wsid) = dt.worker_session_id.clone() {
                    let cancel_sink = sink.clone();
                    let cancel_mgr = acp_manager.clone();
                    tokio::spawn(async move {
                        let _ = service::cancel_prompt(cancel_sink, &cancel_mgr, wsid.clone()).await;
                        cancel_mgr.browser_pool.close_session(&wsid).await;
                    });
                }
            } else if dt.status != "pending" {
                query(
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&dt.id)
                .execute(&db)
                .await
                .map_err(|e| e.to_string())?;
                if let Ok(updated) = get_teamwork_task(&db, &dt.id).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
            }
        }
    }

    retry_teamwork_task(
        sink,
        db,
        acp_manager,
        task_id,
        assigned_role,
        agent_connection_id,
        config_options,
    )
    .await
}

pub async fn skip_teamwork_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    task_id: String,
) -> Result<TeamworkTask, String> {
    let existing = get_teamwork_task(&db, &task_id).await?;
    let was_in_progress = existing.status == "in_progress";
    let old_worker_session_id = existing.worker_session_id.clone();

    if was_in_progress {
        if let Some(ref wsid) = old_worker_session_id {
            acp_manager
                .teamwork_session_bindings
                .lock()
                .await
                .remove(wsid);
        }
    }

    query("UPDATE teamwork_tasks SET status = 'skipped', updated_at = ? WHERE id = ?")
        .bind(&Utc::now())
        .bind(&task_id)
        .execute(&db)
        .await
        .map_err(|e| e.to_string())?;
    let updated = get_teamwork_task(&db, &task_id).await?;
    emit_task_updated(sink.as_ref(), &updated);

    if was_in_progress {
        if let Some(handle) = acp_manager
            .teamwork_task_abort_handles
            .lock()
            .await
            .remove(&task_id)
        {
            handle.abort();
        }
        let cancel_db = db.clone();
        let cancel_mgr = acp_manager.clone();
        let cancel_tid = task_id.clone();
        let cancel_wsid = old_worker_session_id.clone();
        tokio::spawn(async move {
            let _ = cancel_worker_task(&cancel_db, &cancel_mgr, &cancel_tid).await;
            if let Some(wsid) = cancel_wsid {
                let _ = service::cancel_prompt(None, &cancel_mgr, wsid.clone()).await;
                cancel_mgr.browser_pool.close_session(&wsid).await;
            }
        });
    }

    let run = get_teamwork_run(&db, &updated.run_id).await?;
    if run.status == "paused" || run.status == "failed" {
        let _ = set_run_status(&db, sink.as_ref(), &run.id, "running", None).await;
        let run_id = run.id.clone();
        tokio::spawn(async move {
            execute_teamwork_dag(sink, db, acp_manager, run_id).await;
        });
    } else if run.status == "running" {
        let notifier = acp_manager
            .teamwork_run_notifiers
            .lock()
            .await
            .get(&run.id)
            .cloned();
        if let Some(notify) = notifier {
            notify.notify_one();
        } else {
            let run_id = run.id.clone();
            tokio::spawn(async move {
                execute_teamwork_dag(sink, db, acp_manager, run_id).await;
            });
        }
    }

    Ok(updated)
}

pub async fn merge_teamwork_task_worktree(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    task_id: String,
) -> Result<TeamworkTask, String> {
    let task = get_teamwork_task(db, &task_id).await?;
    let branch = task
        .worktree_branch
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Task does not have a worktree branch".to_string())?;

    let run = get_teamwork_run(db, &task.run_id).await?;
    let parent_session = service::get_session(db, run.session_id.clone()).await?;
    let working_dir = match parent_session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .map(|p| p.working_dir)
            .unwrap_or_else(|_| ".".to_string()),
        None => ".".to_string(),
    };

    let mut git_cmd = Command::new("git");
    git_cmd
        .current_dir(&working_dir)
        .args(["merge", "--no-ff", branch, "-m", &format!("Merge teamwork task {} ({})", task.task_key, branch)]);
    if let Some(enriched_path) = crate::acp::transports::enriched_process_path(None) {
        git_cmd.env("PATH", enriched_path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        git_cmd.creation_flags(0x0800_0000);
    }
    let out = git_cmd
        .output()
        .map_err(|e| format!("Failed to run git merge: {}", e))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }

    query("UPDATE teamwork_tasks SET worktree_merged = 1, updated_at = ? WHERE id = ?")
        .bind(&Utc::now())
        .bind(&task_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let updated = get_teamwork_task(db, &task_id).await?;
    emit_task_updated(sink, &updated);

    let _ = add_teamwork_note(
        db,
        sink,
        task.run_id.clone(),
        Some(task.id.clone()),
        "user".to_string(),
        "User".to_string(),
        "status".to_string(),
        format!("Merged worktree branch `{}` for {}", branch, task.task_key),
    )
    .await;

    Ok(updated)
}

// Keep unused Message import silenced if not directly referenced
#[allow(dead_code)]
fn _touch_message(_: &Message) {}

pub async fn generate_team_preset(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    input: GenerateTeamPresetInput,
) -> Result<GeneratedTeamPreset, String> {
    let description = input.description.trim();
    if description.is_empty() {
        return Err("Describe what you are building so AI can design a team preset.".to_string());
    }

    let project = match input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };

    let project_ctx = project
        .as_ref()
        .map(|p| (p.name.as_str(), p.description.as_str()));
    let prompt = build_team_generator_prompt_with_current(
        description,
        project_ctx,
        input.current_config.as_ref(),
        input.current_preset_name.as_deref(),
    );

    let agent_id = input
        .agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            project
                .as_ref()
                .and_then(|p| p.default_agent_connection_id.clone())
        });
    let working_dir = project
        .as_ref()
        .map(|p| p.working_dir.clone())
        .filter(|d| !d.trim().is_empty());

    let (reply_text, resolved_agent_id) = service::run_ephemeral_acp_prompt(
        db,
        secret_store,
        agent_id,
        working_dir,
        prompt,
        std::time::Duration::from_secs(120),
    )
    .await?;

    let mut parsed = parse_generated_team_preset(&reply_text, Some(resolved_agent_id))?;
    preserve_existing_role_bindings(&mut parsed, input.current_config.as_ref());
    Ok(parsed)
}
