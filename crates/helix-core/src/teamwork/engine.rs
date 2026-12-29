use std::collections::{HashMap, HashSet};
use std::process::Command;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use async_trait::async_trait;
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
    prepare_local_worker_workspace, resolve_effective_target_node_id,
    resolve_remote_agent_connection_id, select_worker_executor, select_worker_executor_for_task,
    EphemeralContainerExecutor, LocalWorkerExecutor, PeerStreamBridgeState,
    RemoteHelixWorkerExecutor, RemotePeerOverride, SshRemoteWorkerExecutor, WorkerExecContext,
    WorkerExecOutcome, WorkerExecutor,
};

use super::{
    add_teamwork_note, apply_auto_generated_roles, build_team_generator_prompt_with_current,
    default_team_roles, dependency_would_cycle, emit_run_updated, emit_stats_updated,
    emit_task_updated, get_team_preset,
    get_teamwork_run, get_teamwork_run_stats, get_teamwork_task, list_teamwork_notes,
    list_teamwork_tasks, normalize_max_retries, parse_generated_team_preset,
    parse_json_plan_with_roles_fallback, preserve_existing_role_bindings, upsert_teamwork_tasks,
    validate_task_dag, GenerateTeamPresetInput, GeneratedTeamPreset, StartTeamworkRunInput,
    TeamRoleConfig, TeamworkRun, TeamworkRunConfig, TeamworkSessionBinding, TeamworkTask,
    UpsertTeamworkTaskInput,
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

        let target = target_key
            .as_deref()
            .and_then(|k| all_tasks.iter().find(|t| t.task_key == k))
            // An explicit downstream target would make the reporting task depend on its own
            // dependent, creating a cycle. Ignore it and fall back to an upstream target.
            .filter(|t| {
                t.id == reporting.id
                    || !dependency_would_cycle(&reporting.task_key, &t.task_key, &all_tasks)
            })
            .or_else(|| find_default_rework_target(&reporting, &all_tasks))
            // Root tasks with no upstream target retry themselves instead of staying stranded.
            .or(Some(&reporting));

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
                        "UPDATE teamwork_tasks SET status = 'rework', retry_count = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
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

                // Reset downstream verification tasks (including reporting task) back to pending,
                // but never clear the target task itself (self-target retries keep rework state).
                let downstream = collect_downstream_keys(&target_task.task_key, &all_tasks);
                for dt in &all_tasks {
                    if dt.id != target_task.id
                        && (downstream.contains(&dt.task_key) || dt.id == reporting.id)
                    {
                        query(
                            "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
                query("UPDATE teamwork_tasks SET status = 'blocked', completed_at = NULL, updated_at = ? WHERE id = ?")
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
                "UPDATE teamwork_tasks SET status = 'rework', retry_count = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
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
            query("UPDATE teamwork_tasks SET status = 'blocked', completed_at = NULL, updated_at = ? WHERE id = ?")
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
        "SELECT * FROM teamwork_runs WHERE status IN ('planning', 'running', 'synthesizing', 'paused') AND remote_run_id IS NULL ORDER BY created_at ASC",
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
                    "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
        })
        .collect()
}

pub fn is_terminal_run_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

async fn emit_project_activity_for_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
) {
    if sink.is_none() {
        return;
    }
    let project_id: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .flatten();
    if let Some(pid) = project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, &pid).await;
    }
}

async fn set_run_status(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    status: &str,
    error: Option<String>,
) -> Result<TeamworkRun, String> {
    let now = Utc::now();
    if is_terminal_run_status(status) {
        query(
            "UPDATE teamwork_runs SET status = ?, error = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
        )
        .bind(status)
        .bind(&error)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .bind(run_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    } else {
        query(
            "UPDATE teamwork_runs SET status = ?, error = ?, started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(status)
        .bind(&error)
        .bind(&now)
        .bind(&now)
        .bind(run_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }
    let run = get_teamwork_run(db, run_id).await?;
    emit_run_updated(sink, &run);
    if is_terminal_run_status(&run.status) {
        if let Err(err) =
            crate::task_queue::sync_queued_task_for_teamwork_run(db, sink, &run).await
        {
            eprintln!(
                "[helix] Warning: failed to sync queued task for teamwork run {}: {}",
                run.id, err
            );
        }
    }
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
            config_options: inherited_config_options.clone(),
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

    if !inherited_config_options.is_empty() {
        for role in &mut roles {
            if role.agent_connection_id.is_none() {
                role.agent_connection_id = session.agent_connection_id.clone();
            }
            if role.agent_connection_id == session.agent_connection_id {
                for (k, v) in &inherited_config_options {
                    role.config_options
                        .entry(k.clone())
                        .or_insert_with(|| v.clone());
                }
            }
        }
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
        auto_merge_worktrees: input
            .auto_merge_worktrees
            .or_else(|| preset.as_ref().map(|p| p.auto_merge_worktrees))
            .unwrap_or(true),
        auto_roles: input.auto_roles,
        inherited_config_options,
    })
}

pub fn build_planner_prompt(goal: &str, cfg: &TeamworkRunConfig) -> String {
    build_planner_prompt_with_context(goal, cfg, &[], None)
}

pub fn build_planner_prompt_with_nodes(
    goal: &str,
    cfg: &TeamworkRunConfig,
    worker_nodes: &[crate::worker_nodes::WorkerNode],
) -> String {
    build_planner_prompt_with_context(goal, cfg, worker_nodes, None)
}

pub fn build_planner_prompt_with_context(
    goal: &str,
    cfg: &TeamworkRunConfig,
    worker_nodes: &[crate::worker_nodes::WorkerNode],
    integration_branch: Option<&str>,
) -> String {
    let integration_block = integration_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|br| {
            format!(
                "\nRun Integration Branch: `{br}` (isolated per-run integration worktree; never mutate or checkout branches in the main repo checkout. Editing tasks with `useWorktree: true` branch off and auto-merge into `{br}`; read-only/QA/review tasks with `useWorktree: false` run directly in this run's integration worktree; any final PR/review task should push `{br}` or open a PR from `{br}` rather than touching the main checkout.)\n"
            )
        })
        .unwrap_or_default();
    let enabled_nodes: Vec<&crate::worker_nodes::WorkerNode> =
        worker_nodes.iter().filter(|n| n.enabled).collect();
    let nodes_block = if enabled_nodes.is_empty() {
        String::new()
    } else {
        let lines = enabled_nodes
            .iter()
            .map(|n| {
                let os_label = n.os.as_deref().unwrap_or("unknown");
                format!(
                    "- `{}` (id: `{}`, os: `{}`, kind: `{}`)",
                    n.name, n.id, os_label, n.kind
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "\nAvailable remote worker nodes (optional `targetNodeId` on any role or task; omit/null to run locally):\n{lines}\n"
        )
    };

    if cfg.auto_roles {
        return format!(
            r#"[Helix Agent Teamwork — Planning Phase (Auto Team)]
You are the **Planner** orchestrating a multi-agent team.

Goal:
{goal}
{integration_block}{nodes_block}
Mode: **Auto Team** — Design the best-suited team of worker roles for this specific goal (using the full conversation context above) AND break the goal into a task DAG in this single turn.

Instructions:
1. Design 2 to 5 tailored worker roles suited to the goal (e.g., `backend_engineer`, `frontend_engineer`, `qa_tester`, `reviewer` — or domain-specific roles). Each role should have:
   - `role`: lowercase `snake_case` identifier
   - `label`: short human-readable title
   - `instructions`: clear, actionable instructions for that role, including verification/rework expectations.
   - `targetNodeId` (optional): set to a remote worker node `id` (or name) from the list above if that role should execute on a specific remote worker (e.g. a Linux remote worker for Linux testing/builds); omit to run locally.
2. Break the goal into a minimal, clear DAG of tasks (`T1`, `T2`, ...) with concrete `acceptanceCriteria` and explicit `dependsOn` arrays. You may also set `targetNodeId` on individual tasks to override the role's target node.
3. Sequential phases (e.g., audit -> implement -> QA/verification) MUST declare `dependsOn` (e.g., `T2` depends on `["T1"]`, `T3` depends on `["T2"]`); only Stage 1 tasks that can truly run immediately in parallel should have `dependsOn: []`.
4. Assign each task's `assignedRole` to one of the worker `role` keys you designed.
5. For file-editing implementation tasks, default to isolated worktrees (`useWorktree: true`) — even for sequential stages — because completed worktree branches auto-merge into the run's integration branch/worktree before dependent tasks start (auto-merge is on by default, keeping the main repo checkout untouched). Leave `useWorktree: false` for read-only, QA/testing, or review tasks (they run directly in the run's integration worktree), or when auto-merge is disabled and the task is sequential.
6. Call the `teamwork_upsert_tasks` MCP tool passing BOTH `roles` (your designed worker roles) and `tasks` (and optionally `teamwork_post_note` to share context).
7. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` object in your reply with keys `roles` (array of `{{"role", "label", "instructions", "targetNodeId"}}`) and `tasks` (array of `{{"taskKey", "title", "description", "acceptanceCriteria", "assignedRole", "dependsOn", "useWorktree", "targetNodeId"}}`).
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
            let node_note = r
                .target_node_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|id| format!(" [targetNodeId: `{}`]", id))
                .unwrap_or_default();
            format!("- `{}` ({}){}{}", r.role, r.label, node_note, instr)
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        r#"[Helix Agent Teamwork — Planning Phase]
You are the **Planner** orchestrating a multi-agent team.

Goal:
{goal}
{integration_block}{nodes_block}
Available worker roles:
{roles_desc}

Instructions:
1. Break the goal into a minimal, clear DAG of tasks (`T1`, `T2`, ...) with concrete `acceptanceCriteria` and explicit `dependsOn` arrays. You may optionally set `targetNodeId` on individual tasks to route them to a specific remote worker node.
2. Sequential phases (e.g., audit -> implement -> QA/verification) MUST declare `dependsOn` (e.g., `T2` depends on `["T1"]`, `T3` depends on `["T2"]`); only Stage 1 tasks that can truly run immediately in parallel should have `dependsOn: []`.
3. Assign each task to the best-suited `assignedRole` (e.g., `implementer`, `tester`, `reviewer`).
4. For file-editing implementation tasks, default to isolated worktrees (`useWorktree: true`) — even for sequential stages — because completed worktree branches auto-merge into the run's integration branch/worktree before dependent tasks start (auto-merge is on by default, keeping the main repo checkout untouched). Leave `useWorktree: false` for read-only, QA/testing, or review tasks (they run directly in the run's integration worktree), or when auto-merge is disabled and the task is sequential.
5. Call the `teamwork_upsert_tasks` MCP tool with your task list (and optionally `teamwork_post_note` to share context).
6. If `teamwork_upsert_tasks` is unavailable, include a fenced ```json teamwork-plan``` array of task objects in your reply with keys `taskKey`, `title`, `description`, `acceptanceCriteria`, `assignedRole`, `dependsOn`, `useWorktree`, `targetNodeId`.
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
    for role in &cfg.roles {
        let resolved_id = role
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| fallback_agent_id.clone());
        if let Some(aid) = resolved_id {
            if checked.insert(aid.clone()) {
                if let Ok(agent) = service::get_agent_connection(db, aid).await {
                    if agent.transport == "hermes-gateway" || agent.transport == "devin-cloud" {
                        return Err(format!(
                            "Agent '{}' uses a Cloud ACP transport ({}), which does not support Teamwork MCP tools. Select a local or remote worker ACP agent instead.",
                            agent.name, agent.transport
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

pub(super) async fn persist_teamwork_goal_user_message(
    db: &Db,
    session_id: &str,
    goal: &str,
    created_at: chrono::DateTime<Utc>,
    render_markdown: bool,
) -> Result<(), String> {
    let trimmed = goal.trim();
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
    if let Some((role, content)) = last_msg {
        if role == "user" && content.trim() == trimmed {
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
    .bind(crate::service::agent_prompt_metadata_json(render_markdown))
    .bind(&created_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn extract_explicit_working_dir(
    project: Option<&crate::models::Project>,
    config_str: &str,
) -> Option<String> {
    if let Some(proj) = project {
        let trimmed = proj.working_dir.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Ok(config) = serde_json::from_str::<serde_json::Value>(config_str) {
        if let Some(dir) = config
            .get("working_dir")
            .or_else(|| config.get("cwd"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(dir.to_string());
        }
    }
    None
}

/// Ensures a local Teamwork run in a git repository has an isolated per-run integration
/// worktree and branch (`helix/tw-<short_run_id>` at `.helix-worktrees/helix-tw-<short_run_id>`).
///
/// - Cleanly no-ops (`Ok(None)`) for remote-native runs, sessions without an explicitly configured
///   project/agent working directory, or non-git project directories.
/// - Never modifies or checks out branches in the main repo checkout.
/// - Attaches the integration worktree to the host session (`sessions.worktree_path` /
///   `sessions.worktree_branch`) when the host session does not already have a worktree,
///   so UI branch badges, diff viewers, and session deletion cleanup work seamlessly.
pub async fn ensure_teamwork_run_integration_worktree(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    run_id: &str,
) -> Result<Option<(String, String)>, String> {
    let run = get_teamwork_run(db, run_id).await?;
    if run.remote_run_id.is_some() {
        return Ok(None);
    }

    if let (Some(wt_path), Some(branch)) = (
        run.integration_worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        run.integration_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if std::path::Path::new(wt_path).exists() {
            return Ok(Some((wt_path.to_string(), branch.to_string())));
        }
    }

    let parent_session = service::get_session(db, run.session_id.clone()).await?;
    let project = match parent_session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };
    let agent_config = match parent_session.agent_connection_id.as_deref() {
        Some(aid) => sqlx::query_scalar::<_, String>(
            "SELECT config FROM agent_connections WHERE id = ? LIMIT 1",
        )
        .bind(aid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .unwrap_or_default(),
        None => String::new(),
    };
    let Some(trimmed_base) = extract_explicit_working_dir(project.as_ref(), &agent_config) else {
        return Ok(None);
    };
    if !std::path::Path::new(&trimmed_base).exists() {
        return Ok(None);
    }

    let check_dir = trimmed_base.clone();
    let is_git = tokio::task::spawn_blocking(move || {
        git_command(&check_dir)
            .args(["rev-parse", "--show-toplevel"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    if !is_git {
        return Ok(None);
    }

    let short_run = &run.id[..8.min(run.id.len())];
    let desired_branch = run
        .integration_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("helix/tw-{}", short_run));

    let host_has_worktree = parent_session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let start_point = parent_session
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let (wt_path, wt_branch) = if !host_has_worktree {
        let updated_sess = service::create_or_reuse_session_worktree_from_ref_with_sink(
            sink,
            db,
            acp_manager,
            parent_session.id.clone(),
            Some(desired_branch),
            start_point,
        )
        .await?;
        let Some(path) = updated_sess
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            return Ok(None);
        };
        let branch = updated_sess
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("helix/tw-{}", short_run));
        (path, branch)
    } else {
        let dir_clone = trimmed_base.clone();
        let br_clone = desired_branch.clone();
        let sp_clone = start_point.clone();
        let configured_base = project
            .as_ref()
            .and_then(|p| p.worktree_base_branch.clone());
        tokio::task::spawn_blocking(move || {
            let resolved_sp = sp_clone.or_else(|| {
                git_command(&dir_clone)
                    .args(["rev-parse", "--show-toplevel"])
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .filter(|s| !s.is_empty())
                    .map(|root| {
                        service::resolve_worktree_base_ref(&root, configured_base.as_deref())
                    })
            });
            service::create_or_reuse_git_worktree_from_ref(
                &dir_clone,
                &br_clone,
                resolved_sp.as_deref(),
            )
        })
        .await
        .map_err(|e| format!("Integration worktree creation join error: {}", e))??
    };

    let now = Utc::now();
    query(
        "UPDATE teamwork_runs SET integration_worktree_path = ?, integration_branch = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&wt_path)
    .bind(&wt_branch)
    .bind(&now)
    .bind(&run.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Ok(updated_run) = get_teamwork_run(db, &run.id).await {
        emit_run_updated(sink, &updated_run);
    }

    let _ = add_teamwork_note(
        db,
        sink,
        run.id.clone(),
        None,
        "system".to_string(),
        "Orchestrator".to_string(),
        "status".to_string(),
        format!(
            "Created isolated integration worktree on branch `{}` at `{}` (main checkout untouched).",
            wt_branch, wt_path
        ),
    )
    .await;

    Ok(Some((wt_path, wt_branch)))
}

/// Start a Teamwork run routed through this host's `LocalWorkstreamGovernor` when the
/// run will execute locally (e.g., peer-dispatched remote-native Teamwork runs arriving at
/// `helix-server`'s `start_teamwork_run` RPC).
///
/// - If the target session is remote (targets another worker node or a cloud/remote agent)
///   or is already marked in-flight by the caller, delegates directly to `start_teamwork_run`.
/// - If admitted immediately, delegates to `start_teamwork_run` and releases the temporary
///   in-flight marker once the `'planning'` row is persisted.
/// - If queued by the governor, inserts the `teamwork_runs` row with `status = 'queued'`,
///   returns it immediately (avoiding HTTP timeouts), and automatically transitions it to
///   `'planning'` and launches `run_planner_phase` when the governor admits it.
pub async fn start_teamwork_run_governed(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    input: StartTeamworkRunInput,
) -> Result<TeamworkRun, String> {
    let goal = input.goal_prompt.trim().to_string();
    if goal.is_empty() {
        return Err("Goal prompt cannot be empty".to_string());
    }
    let session = service::get_session(&db, input.session_id.clone()).await?;
    let is_remote = service::session_is_remote_workstream(&db, &session.id).await;
    if is_remote || acp_manager.workstream_governor.is_in_flight(&session.id) {
        return Box::pin(start_teamwork_run(sink, db, acp_manager, input)).await;
    }

    let project_name: Option<String> = if let Some(ref pid) = session.project_id {
        service::get_project(&db, pid.clone())
            .await
            .ok()
            .map(|p| p.name)
    } else {
        None
    };

    let (slot_signal, admit_rx) = crate::workstream_governor::QueuedSlotSignal::pair();
    let submit = acp_manager
        .workstream_governor
        .submit_or_enqueue(
            sink.clone(),
            db.clone(),
            Arc::clone(&acp_manager),
            crate::workstream_governor::WorkstreamLaunchRequest {
                session_id: session.id.clone(),
                title: session.title.clone(),
                project_id: session.project_id.clone(),
                project_name,
                parent_session_id: session.parent_session_id.clone(),
                is_remote: false,
                worker_node_id: None,
                calling_session_id: None,
                payload: crate::workstream_governor::QueuedWorkstreamPayload::Waiter {
                    kind: crate::workstream_governor::QueuedWorkstreamKind::Teamwork,
                    signal: slot_signal,
                },
            },
        )
        .await?;

    match submit {
        crate::workstream_governor::SubmitWorkstreamOutcome::Admitted { bypassed_governor } => {
            let res = Box::pin(start_teamwork_run(
                sink.clone(),
                db.clone(),
                Arc::clone(&acp_manager),
                input,
            ))
            .await;
            if !bypassed_governor {
                acp_manager.workstream_governor.unmark_in_flight(&session.id);
                if res.is_err() {
                    acp_manager.workstream_governor.trigger_drain(
                        sink,
                        db,
                        Arc::clone(&acp_manager),
                    );
                }
            }
            res
        }
        crate::workstream_governor::SubmitWorkstreamOutcome::Queued(summary) => {
            ensure_teamwork_mcp_attached(&db, sink.as_ref(), &acp_manager).await;
            if session.workstream_dismissed_at.is_some() {
                let _ = crate::captain::clear_workstream_dismissed_if_needed(&db, &input.session_id)
                    .await;
            }
            let cfg = resolve_run_config(&db, &input).await?;
            validate_teamwork_agents(&db, &input.session_id, &cfg).await?;
            let cfg_json = serde_json::to_string(&cfg).map_err(|e| e.to_string())?;

            let run_id = Uuid::new_v4().to_string();
            let now = Utc::now();
            query(
                "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, NULL, ?, ?)",
            )
            .bind(&run_id)
            .bind(&input.session_id)
            .bind(&input.preset_id)
            .bind(&goal)
            .bind(&cfg_json)
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .execute(&db)
            .await
            .map_err(|e| e.to_string())?;

            persist_teamwork_goal_user_message(
                &db,
                &input.session_id,
                &goal,
                now,
                input.render_markdown,
            )
            .await?;

            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run_id.clone(),
                None,
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Queued waiting for worker resources (position {}): {}",
                    summary.position, summary.reason_detail
                ),
            )
            .await;

            let run = get_teamwork_run(&db, &run_id).await?;
            emit_run_updated(sink.as_ref(), &run);
            emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id)
                .await;

            let (run_notify, mut cancel_rx) = match try_claim_active_run(&acp_manager, &run_id).await {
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
            let session_id_bg = input.session_id.clone();
            let db_bg = db.clone();
            let acp_bg = Arc::clone(&acp_manager);
            let sink_bg = sink.clone();
            tokio::spawn(async move {
                let admitted = tokio::select! {
                    res = admit_rx => matches!(res, Ok(Ok(()))),
                    _ = async {
                        while !*cancel_rx.borrow() {
                            if cancel_rx.changed().await.is_err() {
                                break;
                            }
                        }
                    } => {
                        acp_bg
                            .workstream_governor
                            .cancel_if_queued(sink_bg.clone(), Some(&db_bg), &acp_bg, &session_id_bg)
                            .await;
                        false
                    }
                };

                if !admitted || *cancel_rx.borrow() {
                    if admitted {
                        acp_bg.workstream_governor.unmark_in_flight(&session_id_bg);
                        acp_bg.workstream_governor.trigger_drain(
                            sink_bg.clone(),
                            db_bg.clone(),
                            Arc::clone(&acp_bg),
                        );
                    }
                    if let Ok(cur) = get_teamwork_run(&db_bg, &run_id_bg).await {
                        if !is_terminal_run_status(&cur.status) {
                            let _ = set_run_status(
                                &db_bg,
                                sink_bg.as_ref(),
                                &run_id_bg,
                                "cancelled",
                                None,
                            )
                            .await;
                        }
                    }
                    return;
                }

                // Transition queued -> planning now that the governor has admitted this run.
                if let Err(err) =
                    set_run_status(&db_bg, sink_bg.as_ref(), &run_id_bg, "planning", None).await
                {
                    eprintln!(
                        "[helix] Failed to transition queued teamwork run {} to planning: {}",
                        run_id_bg, err
                    );
                    acp_bg.workstream_governor.unmark_in_flight(&session_id_bg);
                    acp_bg.workstream_governor.trigger_drain(
                        sink_bg,
                        db_bg,
                        Arc::clone(&acp_bg),
                    );
                    return;
                }

                // Release temporary in-flight marker now that `teamwork_runs.status = 'planning'`
                // is persisted and counted by `count_active_local_workstreams`.
                acp_bg.workstream_governor.unmark_in_flight(&session_id_bg);

                if let Err(err) = ensure_teamwork_run_integration_worktree(
                    sink_bg.as_ref(),
                    &db_bg,
                    &acp_bg,
                    &run_id_bg,
                )
                .await
                {
                    let _ = add_teamwork_note(
                        &db_bg,
                        sink_bg.as_ref(),
                        run_id_bg.clone(),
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

                acp_bg.teamwork_session_bindings.lock().await.insert(
                    session_id_bg.clone(),
                    TeamworkSessionBinding::Planner {
                        run_id: run_id_bg.clone(),
                    },
                );
                if let Some(stale) = acp_bg.sessions.lock().await.remove(&session_id_bg) {
                    let _ = stale.client.close().await;
                }

                run_planner_phase(
                    sink_bg,
                    db_bg,
                    acp_bg,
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
    }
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
    let session = service::get_session(&db, input.session_id.clone()).await?;
    if session.workstream_dismissed_at.is_some() {
        let _ = crate::captain::clear_workstream_dismissed_if_needed(&db, &input.session_id).await;
    }
    let mut cfg = resolve_run_config(&db, &input).await?;
    let mut container_fallback_note: Option<String> = None;

    if let Some(worker_node_id) = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let node = crate::worker_nodes::get_worker_node(&db, worker_node_id).await?;
        if super::remote_run::is_remote_native_worker_kind(&node.kind) {
            return Box::pin(super::remote_run::start_remote_native_teamwork_run(
                sink,
                db,
                acp_manager,
                &session,
                &node,
                &input,
                &cfg,
            ))
            .await;
        }
        if node.kind == crate::worker_nodes::WORKER_KIND_CONTAINER_PROFILE {
            super::remote_run::apply_container_fallback_role_targets(&mut cfg, &node.id);
            container_fallback_note = Some(format!(
                "Container worker '{}' does not host a persistent Teamwork coordinator; running Teamwork coordinator locally with worker roles targeting '{}'.",
                node.name, node.name
            ));
        }
    }

    validate_teamwork_agents(&db, &input.session_id, &cfg).await?;
    let cfg_json = serde_json::to_string(&cfg).map_err(|e| e.to_string())?;

    let run_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'planning', ?, ?, NULL, ?, ?)",
    )
    .bind(&run_id)
    .bind(&input.session_id)
    .bind(&input.preset_id)
    .bind(&goal)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .map_err(|e| e.to_string())?;

    persist_teamwork_goal_user_message(&db, &input.session_id, &goal, now, input.render_markdown).await?;

    if let Err(err) =
        ensure_teamwork_run_integration_worktree(sink.as_ref(), &db, &acp_manager, &run_id).await
    {
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run_id.clone(),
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

    let run = get_teamwork_run(&db, &run_id).await?;
    emit_run_updated(sink.as_ref(), &run);
    emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id).await;

    if let Some(note_content) = container_fallback_note {
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run_id.clone(),
            None,
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            note_content,
        )
        .await;
    }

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

    let worker_nodes = crate::worker_nodes::list_worker_nodes(&db)
        .await
        .unwrap_or_default();
    let run_snapshot = get_teamwork_run(&db, &run_id).await.ok();
    let integration_branch = run_snapshot
        .as_ref()
        .and_then(|r| r.integration_branch.as_deref());
    let mut set_planner_dir_override = false;
    if let Some(int_wt) = run_snapshot
        .as_ref()
        .and_then(|r| r.integration_worktree_path.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty() && std::path::Path::new(s).exists())
    {
        let parent_wt = service::get_session(&db, session_id.clone())
            .await
            .ok()
            .and_then(|s| s.worktree_path);
        if parent_wt.as_deref().map(str::trim) != Some(int_wt) {
            acp_manager
                .session_working_dir_overrides
                .lock()
                .await
                .insert(session_id.clone(), int_wt.to_string());
            set_planner_dir_override = true;
        }
    }
    let planner_prompt =
        build_planner_prompt_with_context(&goal, &cfg, &worker_nodes, integration_branch);
    let planner_res = service::send_local_prompt(
        sink.clone(),
        &db,
        &acp_manager,
        session_id.clone(),
        planner_prompt,
        None,
    )
    .await;
    if set_planner_dir_override {
        acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .remove(&session_id);
    }
    if let Err(err) = planner_res {
        let cancelled = *cancel_rx.borrow()
            || get_teamwork_run(&db, &run_id)
                .await
                .map(|r| r.status == "cancelled")
                .unwrap_or(false);
        if !cancelled {
            let _ = set_run_status(&db, sink.as_ref(), &run_id, "failed", Some(err.clone())).await;
            crate::captain::notify_captain_teamwork_run_event(
                &db,
                &acp_manager,
                sink.as_ref(),
                &session_id,
                &run_id,
                "failed",
                Some(format!("Teamwork planning failed: {}", err)),
            )
            .await;
        }
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        acp_manager
            .workstream_governor
            .trigger_drain(sink, db, Arc::clone(&acp_manager));
        return;
    }

    let cancelled = *cancel_rx.borrow()
        || get_teamwork_run(&db, &run_id)
            .await
            .map(|r| r.status == "cancelled")
            .unwrap_or(false);
    if cancelled {
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        acp_manager
            .workstream_governor
            .trigger_drain(sink, db, Arc::clone(&acp_manager));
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
        let err_msg = "Planner did not produce any tasks on the teamwork board.".to_string();
        let _ = set_run_status(
            &db,
            sink.as_ref(),
            &run_id,
            "failed",
            Some(err_msg.clone()),
        )
        .await;
        crate::captain::notify_captain_teamwork_run_event(
            &db,
            &acp_manager,
            sink.as_ref(),
            &session_id,
            &run_id,
            "failed",
            Some(err_msg),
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
    if super::remote_run::is_remote_native_run(&run) {
        return super::remote_run::proxy_resume_remote_run(sink, db, acp_manager, &run).await;
    }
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
                    "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
                let clear_merge_block = task.status == "blocked"
                    && is_worktree_merge_block_feedback(task.rework_feedback.as_deref());
                let res = if clear_merge_block {
                    query(
                        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, remote_task_id = NULL, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(&now)
                    .bind(&task.id)
                    .execute(&db)
                    .await
                } else {
                    query(
                        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, remote_task_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(&now)
                    .bind(&task.id)
                    .execute(&db)
                    .await
                };
                if let Err(e) = res {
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
    emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &updated.session_id).await;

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
    if super::remote_run::is_remote_native_run(&run) {
        return super::remote_run::proxy_approve_remote_run(sink, db, acp_manager, &run).await;
    }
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
                "UPDATE teamwork_tasks SET status = 'pending', remote_task_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
    emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &updated.session_id).await;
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
    if super::remote_run::is_remote_native_run(&run) {
        return super::remote_run::proxy_refine_remote_plan(
            sink,
            db,
            acp_manager,
            &run,
            feedback_trimmed,
        )
        .await;
    }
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

        if let Err(err) = service::send_local_prompt(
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
    let now = Utc::now();
    query(
        "UPDATE teamwork_tasks SET status = 'failed', result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&err)
    .bind(&err)
    .bind(&now)
    .bind(&now)
    .bind(&now)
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

    let integration_section = match (
        run.integration_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        run.integration_worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(br), Some(wt)) => format!(
            "\nRun Integration Branch: `{br}`\nRun Integration Worktree: `{wt}`\n(This run is isolated from the main repo checkout. Task worktrees branch off and auto-merge into `{br}`; read-only/QA/review tasks run directly in `{wt}`. Do NOT switch branches or mutate the main repo checkout; if opening a PR or pushing, push `{br}` / open the PR from `{br}`.)\n"
        ),
        (Some(br), None) => format!(
            "\nRun Integration Branch: `{br}`\n(This run is isolated on `{br}`. Do NOT mutate the main repo checkout; if opening a PR or pushing, target `{br}`.)\n"
        ),
        _ => String::new(),
    };

    format!(
        r#"[Helix Agent Teamwork — Worker Assignment]
Role: {role}
Role Instructions: {role_instr}
Overall Goal: {goal}{integration_section}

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
    let _ = ensure_teamwork_run_integration_worktree(sink.as_ref(), &db, &acp_manager, &run_id)
        .await;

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
        let mut tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
        let _ = reconcile_run_worktree_merge_status(&db, sink.as_ref(), &run, &mut tasks).await;

        if active_task_runs.is_empty()
            && tasks
                .iter()
                .all(|t| t.status == "completed" || t.status == "skipped")
        {
            if cfg.auto_merge_worktrees {
                match auto_merge_remaining_completed_worktrees_for_run_with_acp(
                    &db,
                    sink.as_ref(),
                    &acp_manager,
                    &run,
                )
                .await
                {
                    Ok(merge_res) if !merge_res.conflicts.is_empty() => {
                        let conflict_keys: Vec<String> = merge_res
                            .conflicts
                            .iter()
                            .map(|(k, _)| k.clone())
                            .collect();
                        let pause_err = format!(
                            "Paused due to worktree merge conflict on {}. Resolve conflicts and merge, then click Resume.",
                            conflict_keys.join(", ")
                        );
                        let _ = set_run_status(
                            &db,
                            sink.as_ref(),
                            &run_id,
                            "paused",
                            Some(pause_err.clone()),
                        )
                        .await;
                        crate::captain::notify_captain_teamwork_run_event(
                            &db,
                            &acp_manager,
                            sink.as_ref(),
                            &run.session_id,
                            &run_id,
                            "paused",
                            Some(pause_err),
                        )
                        .await;
                        break;
                    }
                    Err(e) => {
                        let pause_err = format!("Paused due to worktree auto-merge error: {}", e);
                        let _ = set_run_status(
                            &db,
                            sink.as_ref(),
                            &run_id,
                            "paused",
                            Some(pause_err.clone()),
                        )
                        .await;
                        crate::captain::notify_captain_teamwork_run_event(
                            &db,
                            &acp_manager,
                            sink.as_ref(),
                            &run.session_id,
                            &run_id,
                            "paused",
                            Some(pause_err),
                        )
                        .await;
                        break;
                    }
                    Ok(_) => {}
                }
            }
            run_final_synthesis(sink.as_ref(), &db, &acp_manager, &run).await;
            break;
        }

        let ready = select_ready_tasks(&tasks, cfg.max_parallel_workers.max(1) as usize);
        for task in ready {
            if active_task_runs.contains_key(&task.id) {
                continue;
            }
            if cfg.auto_merge_worktrees {
                match auto_merge_upstream_worktrees_for_task_with_acp(
                    &db,
                    sink.as_ref(),
                    &acp_manager,
                    &run,
                    &task,
                )
                .await
                {
                    Ok(merge_res) if !merge_res.conflicts.is_empty() => {
                        let summary = merge_res
                            .conflicts
                            .iter()
                            .map(|(k, msg)| format!("{}: {}", k, msg))
                            .collect::<Vec<_>>()
                            .join("; ");
                        let block_msg = format!(
                            "Blocked waiting for worktree merge resolution ({})",
                            summary
                        );
                        let now = Utc::now();
                        let _ = query(
                            "UPDATE teamwork_tasks SET status = 'blocked', rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&block_msg)
                        .bind(&now)
                        .bind(&task.id)
                        .execute(&db)
                        .await;
                        if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
                            emit_task_updated(sink.as_ref(), &updated);
                        }
                        continue;
                    }
                    Err(e) => {
                        let block_msg = format!("Blocked due to worktree auto-merge error: {}", e);
                        let now = Utc::now();
                        let _ = query(
                            "UPDATE teamwork_tasks SET status = 'blocked', rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&block_msg)
                        .bind(&now)
                        .bind(&task.id)
                        .execute(&db)
                        .await;
                        if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
                            emit_task_updated(sink.as_ref(), &updated);
                        }
                        continue;
                    }
                    Ok(_) => {}
                }
            }
            let now = Utc::now();
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'in_progress', started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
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
                let conflict_keys: Vec<String> = tasks_after
                    .iter()
                    .filter(|t| {
                        t.worktree_merge_error
                            .as_deref()
                            .is_some_and(|s| !s.trim().is_empty())
                    })
                    .map(|t| t.task_key.clone())
                    .collect();
                let pause_err = if conflict_keys.is_empty() {
                    None
                } else {
                    Some(format!(
                        "Paused due to worktree merge conflict on {}. Resolve conflicts and merge, then click Resume.",
                        conflict_keys.join(", ")
                    ))
                };
                let _ =
                    set_run_status(&db, sink.as_ref(), &run_id, "paused", pause_err.clone()).await;
                crate::captain::notify_captain_teamwork_run_event(
                    &db,
                    &acp_manager,
                    sink.as_ref(),
                    &run.session_id,
                    &run_id,
                    "paused",
                    pause_err,
                )
                .await;
            } else {
                let deadlock_err =
                    "No runnable tasks remaining (dependency deadlock).".to_string();
                let _ = set_run_status(
                    &db,
                    sink.as_ref(),
                    &run_id,
                    "failed",
                    Some(deadlock_err.clone()),
                )
                .await;
                crate::captain::notify_captain_teamwork_run_event(
                    &db,
                    &acp_manager,
                    sink.as_ref(),
                    &run.session_id,
                    &run_id,
                    "failed",
                    Some(deadlock_err),
                )
                .await;
            }
            acp_manager.workstream_governor.trigger_drain(
                sink.clone(),
                db.clone(),
                Arc::clone(&acp_manager),
            );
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
                                if let Ok(done_task) = get_teamwork_task(&db, &finished_task_id).await {
                                    if done_task.status == "completed" {
                                        if let Err(err) =
                                            auto_commit_task_worktree(&db, sink.as_ref(), &finished_task_id)
                                                .await
                                        {
                                            let _ = add_teamwork_note(
                                                &db,
                                                sink.as_ref(),
                                                run_id.clone(),
                                                Some(finished_task_id.clone()),
                                                "system".to_string(),
                                                "Orchestrator".to_string(),
                                                "status".to_string(),
                                                format!(
                                                    "Warning: failed to auto-commit worktree changes for {}: {}",
                                                    done_task.task_key, err
                                                ),
                                            )
                                            .await;
                                        }
                                    }
                                }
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

    let integration_summary_section = match (
        run.integration_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        run.integration_worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(br), Some(wt)) => format!(
            "\n\nRun Integration Branch: `{}`\nRun Integration Worktree: `{}`\n(All integrated changes live cleanly on `{}` without modifying the main repo checkout.)",
            br, wt, br
        ),
        (Some(br), None) => format!(
            "\n\nRun Integration Branch: `{}`\n(All integrated changes live cleanly on `{}`.)",
            br, br
        ),
        _ => String::new(),
    };

    let synth_prompt = format!(
        r#"[Helix Agent Teamwork — Final Synthesis]
All scheduled tasks for goal: "{}" have finished.

Task Results:
{}{}{}

Please provide a concise, clear final summary for the user covering what was implemented, verification/test outcomes, and the integration branch / worktree branches ready for PR or merge."#,
        run.goal_prompt, task_lines, integration_summary_section, artifacts_section
    );

    let _ = service::send_local_prompt(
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
        crate::captain::notify_captain_teamwork_run_event(
            db,
            acp_manager,
            sink,
            &run.session_id,
            &run.id,
            "completed",
            Some(format!("Teamwork run {} completed", run.id)),
        )
        .await;
    }
    acp_manager.workstream_governor.trigger_drain(
        sink.cloned(),
        db.clone(),
        Arc::clone(acp_manager),
    );
}

pub async fn cancel_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) -> Result<TeamworkRun, String> {
    if let Ok(run) = get_teamwork_run(&db, &run_id).await {
        if super::remote_run::is_remote_native_run(&run) {
            return super::remote_run::proxy_cancel_remote_run(sink, db, acp_manager, &run).await;
        }
    }
    if let Some(tx) = acp_manager.teamwork_cancel_tokens.lock().await.get(&run_id) {
        let _ = tx.send(true);
    }
    if let Ok(existing) = get_teamwork_run(&db, &run_id).await {
        acp_manager
            .workstream_governor
            .cancel_if_queued(sink.clone(), Some(&db), &acp_manager, &existing.session_id)
            .await;
    }

    let tasks = list_teamwork_tasks(&db, &run_id).await?;
    for t in &tasks {
        if t.status == "in_progress" {
            let _ = cancel_worker_task(&db, &acp_manager, &t.id).await;
            let now = Utc::now();
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'failed', started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&now)
            .bind(&now)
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
    emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id).await;
    acp_manager
        .workstream_governor
        .trigger_drain(sink, db, Arc::clone(&acp_manager));
    Ok(run)
}

/// Cancel a non-terminal teamwork run in the database when an `AcpSessionManager`
/// handle is not available (e.g., DB-only task queue cancellation).
pub async fn cancel_teamwork_run_db_only(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
) -> Result<TeamworkRun, String> {
    let existing = get_teamwork_run(db, run_id).await?;
    if is_terminal_run_status(&existing.status) {
        return Ok(existing);
    }
    let tasks = list_teamwork_tasks(db, run_id).await?;
    let now = Utc::now();
    for t in &tasks {
        if t.status == "in_progress" {
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'failed', started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .bind(&t.id)
            .execute(db)
            .await;
            if let Ok(updated) = get_teamwork_task(db, &t.id).await {
                emit_task_updated(sink, &updated);
            }
        }
    }
    set_run_status(db, sink, run_id, "cancelled", None).await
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
    if let Ok(run) = get_teamwork_run(&db, &existing.run_id).await {
        if super::remote_run::is_remote_native_run(&run) {
            return super::remote_run::proxy_retry_remote_task(
                sink,
                db,
                acp_manager,
                &run,
                task_id,
                assigned_role,
                agent_connection_id,
                config_options,
            )
            .await;
        }
    }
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
        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, worktree_merged = 0, worktree_merge_error = NULL, completed_at = NULL, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, updated_at = ? WHERE id = ?",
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
    if let Ok(run) = get_teamwork_run(&db, &updated.run_id).await {
        emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id).await;
    }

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

#[allow(clippy::too_many_arguments)]
pub async fn update_teamwork_run_config(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    max_retries: Option<i64>,
    max_parallel_workers: Option<i64>,
    roles: Option<Vec<TeamRoleConfig>>,
    auto_merge_worktrees: Option<bool>,
) -> Result<TeamworkRun, String> {
    let run = get_teamwork_run(&db, &run_id).await?;
    if super::remote_run::is_remote_native_run(&run) {
        return super::remote_run::proxy_update_remote_run_config(
            sink,
            db,
            acp_manager,
            &run,
            max_retries,
            max_parallel_workers,
            roles,
            auto_merge_worktrees,
        )
        .await;
    }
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
    if let Some(auto_merge) = auto_merge_worktrees {
        cfg.auto_merge_worktrees = auto_merge;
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
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
    if let Ok(run) = get_teamwork_run(&db, &existing.run_id).await {
        if super::remote_run::is_remote_native_run(&run) {
            return super::remote_run::proxy_skip_remote_task(sink, db, acp_manager, &run, task_id)
                .await;
        }
    }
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

    let now = Utc::now();
    query("UPDATE teamwork_tasks SET status = 'skipped', completed_at = ?, updated_at = ? WHERE id = ?")
        .bind(&now)
        .bind(&now)
        .bind(&task_id)
        .execute(&db)
        .await
        .map_err(|e| e.to_string())?;
    let updated = get_teamwork_task(&db, &task_id).await?;
    emit_task_updated(sink.as_ref(), &updated);
    if let Ok(run) = get_teamwork_run(&db, &updated.run_id).await {
        emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id).await;
    }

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

// ---------------------------------------------------------------------------
// Worktree auto-commit, auto-merge, conflict handling & ancestry reconciliation
// ---------------------------------------------------------------------------

fn git_command(working_dir: &str) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(working_dir);
    if let Some(enriched_path) = crate::acp::transports::enriched_process_path(None) {
        cmd.env("PATH", enriched_path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub(crate) async fn resolve_run_working_dir(db: &Db, run: &TeamworkRun) -> Result<String, String> {
    if let Some(wt) = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(wt.to_string());
    }
    let parent_session = service::get_session(db, run.session_id.clone()).await?;
    if let Some(wt) = parent_session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(wt.to_string());
    }
    let working_dir = match parent_session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .map(|p| p.working_dir)
            .unwrap_or_else(|_| ".".to_string()),
        None => ".".to_string(),
    };
    Ok(working_dir)
}

fn map_worktree_paths_by_branch(repo_dir: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if !std::path::Path::new(repo_dir).exists() {
        return map;
    }
    let Ok(out) = git_command(repo_dir)
        .args(["worktree", "list", "--porcelain"])
        .output()
    else {
        return map;
    };
    if !out.status.success() {
        return map;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut current_path: Option<String> = None;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("worktree ") {
            current_path = Some(rest.trim().to_string());
        } else if let Some(rest) = trimmed.strip_prefix("branch ") {
            if let Some(branch_name) = rest.trim().strip_prefix("refs/heads/") {
                if let Some(path) = current_path.clone() {
                    map.insert(branch_name.to_string(), path);
                }
            }
        } else if trimmed.is_empty() {
            current_path = None;
        }
    }
    map
}

fn find_worktree_path_for_branch(repo_dir: &str, branch: &str) -> Option<String> {
    map_worktree_paths_by_branch(repo_dir).remove(branch.trim())
}

async fn resolve_task_session_worktree_path(db: &Db, task: &TeamworkTask) -> Option<String> {
    let wsid = task.worker_session_id.as_deref()?;
    let sess = service::get_session(db, wsid.to_string()).await.ok()?;
    sess.worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn resolve_existing_task_worktree_dir(
    session_wt_path: Option<&str>,
    worktree_map: &HashMap<String, String>,
    branch: &str,
) -> Option<String> {
    if let Some(p) = session_wt_path.map(str::trim).filter(|s| !s.is_empty()) {
        if std::path::Path::new(p).exists() {
            return Some(p.to_string());
        }
    }
    worktree_map
        .get(branch.trim())
        .filter(|p| std::path::Path::new(p).exists())
        .cloned()
}

/// Returns `true` if `worktree_dir` exists on disk and has any staged, unstaged, or
/// untracked (non-ignored) changes (`git status --porcelain` non-empty), or if git status
/// cannot be cleanly verified on an existing directory (conservative guard against marking a
/// dirty or locked worktree as merged).
pub(crate) fn worktree_has_uncommitted_changes(worktree_dir: &str) -> bool {
    let trimmed = worktree_dir.trim();
    if trimmed.is_empty() || !std::path::Path::new(trimmed).exists() {
        return false;
    }
    match git_command(trimmed).args(["status", "--porcelain"]).output() {
        Ok(out) if out.status.success() => !String::from_utf8_lossy(&out.stdout).trim().is_empty(),
        _ => true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BranchAncestryState {
    Ancestor,
    NotAncestor,
    Unknown,
}

fn check_branch_ancestry_in_head(working_dir: &str, branch: &str) -> BranchAncestryState {
    let trimmed = branch.trim();
    if trimmed.is_empty() || working_dir.trim().is_empty() {
        return BranchAncestryState::Unknown;
    }
    if !std::path::Path::new(working_dir).exists() {
        return BranchAncestryState::Unknown;
    }
    match git_command(working_dir)
        .args(["merge-base", "--is-ancestor", trimmed, "HEAD"])
        .output()
    {
        Ok(out) => match out.status.code() {
            Some(0) => BranchAncestryState::Ancestor,
            Some(1) => BranchAncestryState::NotAncestor,
            _ => BranchAncestryState::Unknown,
        },
        Err(_) => BranchAncestryState::Unknown,
    }
}

fn verify_branch_merged_and_worktree_clean(
    working_dir: &str,
    branch: &str,
    session_wt_path: Option<&str>,
) -> Result<(), String> {
    if !is_branch_merged_into_head(working_dir, branch) {
        return Err(format!(
            "Branch '{}' is not an ancestor of HEAD in '{}' after merge",
            branch, working_dir
        ));
    }
    let worktree_map = map_worktree_paths_by_branch(working_dir);
    if let Some(wt_dir) = resolve_existing_task_worktree_dir(session_wt_path, &worktree_map, branch)
    {
        if worktree_has_uncommitted_changes(&wt_dir) {
            return Err(format!(
                "Task worktree '{}' for branch '{}' still has uncommitted changes",
                wt_dir, branch
            ));
        }
    }
    Ok(())
}

async fn verify_merged_and_clean_before_persisting(
    working_dir: &str,
    branch: &str,
    session_wt_path: Option<&str>,
) -> Result<(), String> {
    let wd_verify = working_dir.to_string();
    let br_verify = branch.to_string();
    let sess_wt_verify = session_wt_path.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        verify_branch_merged_and_worktree_clean(&wd_verify, &br_verify, sess_wt_verify.as_deref())
    })
    .await
    .map_err(|e| format!("Worktree post-merge verification join error: {}", e))?
}

/// Checks whether a completed task whose cached DB flag says `worktree_merged = true` still
/// actually needs merging (either its worktree has uncommitted changes or its branch still
/// exists in git and is not an ancestor of `HEAD`). When stale, resets `worktree_merged = 0`
/// in SQLite, emits `teamwork:task_updated`, and returns `Ok(true)`.
async fn ensure_merged_flag_matches_git_or_reset(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    working_dir: &str,
    task: &TeamworkTask,
    branch: &str,
    session_wt_path: Option<&str>,
) -> Result<bool, String> {
    let wd_check = working_dir.to_string();
    let br_check = branch.to_string();
    let sess_wt_check = session_wt_path.map(str::to_string);
    let needs_merge = tokio::task::spawn_blocking(move || {
        let worktree_map = map_worktree_paths_by_branch(&wd_check);
        let task_wt_dir = resolve_existing_task_worktree_dir(
            sess_wt_check.as_deref(),
            &worktree_map,
            &br_check,
        );
        let has_dirty_worktree = task_wt_dir
            .as_deref()
            .is_some_and(worktree_has_uncommitted_changes);
        let ancestry = check_branch_ancestry_in_head(&wd_check, &br_check);
        has_dirty_worktree || ancestry == BranchAncestryState::NotAncestor
    })
    .await
    .map_err(|e| format!("Worktree merge verification join error: {}", e))?;

    if !needs_merge {
        return Ok(false);
    }

    let now = Utc::now();
    query("UPDATE teamwork_tasks SET worktree_merged = 0, updated_at = ? WHERE id = ?")
        .bind(&now)
        .bind(&task.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    if let Ok(updated) = get_teamwork_task(db, &task.id).await {
        emit_task_updated(sink, &updated);
    }
    Ok(true)
}

/// Checks real git ancestry (`git merge-base --is-ancestor <branch> HEAD`) in `working_dir`.
pub fn is_branch_merged_into_head(working_dir: &str, branch: &str) -> bool {
    matches!(
        check_branch_ancestry_in_head(working_dir, branch),
        BranchAncestryState::Ancestor
    )
}

/// Reconciles `worktree_merged` for completed worktree tasks bidirectionally against real git
/// ancestry (`git merge-base --is-ancestor <branch> HEAD`) and clean task worktree state,
/// updating both SQLite and the in-memory `tasks` slice:
/// - Marks `worktree_merged = true` only when the branch is an ancestor of `HEAD` AND the task
///   worktree (if present) has no uncommitted changes.
/// - Resets stale `worktree_merged = true` back to `false` when the task worktree has
///   uncommitted changes OR when the branch still exists in git and is not an ancestor of `HEAD`.
pub async fn reconcile_run_worktree_merge_status(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    tasks: &mut [TeamworkTask],
) -> Result<Vec<String>, String> {
    let mut candidates: Vec<(usize, String, String, bool, Option<String>)> = Vec::new();
    for (idx, t) in tasks.iter().enumerate() {
        if t.status != "completed" {
            continue;
        }
        let Some(branch) = t
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let session_wt_path = resolve_task_session_worktree_path(db, t).await;
        candidates.push((
            idx,
            t.id.clone(),
            branch.to_string(),
            t.worktree_merged,
            session_wt_path,
        ));
    }

    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let working_dir = resolve_run_working_dir(db, run).await?;
    let wd_for_check = working_dir.clone();
    let transitions = tokio::task::spawn_blocking(move || {
        let worktree_map = map_worktree_paths_by_branch(&wd_for_check);
        candidates
            .into_iter()
            .filter_map(|(idx, id, branch, currently_merged, session_wt_path)| {
                let task_wt_dir = resolve_existing_task_worktree_dir(
                    session_wt_path.as_deref(),
                    &worktree_map,
                    &branch,
                );
                let has_dirty_worktree = task_wt_dir
                    .as_deref()
                    .is_some_and(worktree_has_uncommitted_changes);
                let ancestry = check_branch_ancestry_in_head(&wd_for_check, &branch);

                if !currently_merged {
                    if ancestry == BranchAncestryState::Ancestor && !has_dirty_worktree {
                        Some((idx, id, true))
                    } else {
                        None
                    }
                } else if has_dirty_worktree || ancestry == BranchAncestryState::NotAncestor {
                    Some((idx, id, false))
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| format!("Worktree ancestry check failed: {}", e))?;

    let mut reconciled_keys = Vec::new();
    let now = Utc::now();
    for (idx, task_id, new_merged) in transitions {
        if new_merged {
            query(
                "UPDATE teamwork_tasks SET worktree_merged = 1, worktree_merge_error = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&task_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        } else {
            query("UPDATE teamwork_tasks SET worktree_merged = 0, updated_at = ? WHERE id = ?")
                .bind(&now)
                .bind(&task_id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
        }

        if let Some(t) = tasks.get_mut(idx) {
            t.worktree_merged = new_merged;
            if new_merged {
                t.worktree_merge_error = None;
            }
            t.updated_at = now;
            reconciled_keys.push(t.task_key.clone());
            emit_task_updated(sink, t);
        }
    }

    Ok(reconciled_keys)
}

/// Stages and commits any uncommitted changes in a worktree task's working directory onto its
/// `helix-tw-*` branch. Whenever a new commit is created, resets `worktree_merged = 0` and
/// `worktree_merge_error = NULL` in SQLite so the new commit must be merged into the integration
/// worktree. Cleanly no-ops (returns `Ok(false)`) if there is no worktree or no uncommitted
/// changes.
pub async fn auto_commit_task_worktree(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task_id: &str,
) -> Result<bool, String> {
    let task = get_teamwork_task(db, task_id).await?;
    let Some(branch) = task
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
    else {
        return Ok(false);
    };

    let mut worktree_path = resolve_task_session_worktree_path(db, &task)
        .await
        .filter(|p| std::path::Path::new(p).exists());
    if worktree_path.is_none() {
        if let Ok(run) = get_teamwork_run(db, &task.run_id).await {
            if let Ok(repo_dir) = resolve_run_working_dir(db, &run).await {
                let br = branch.clone();
                worktree_path = tokio::task::spawn_blocking(move || {
                    find_worktree_path_for_branch(&repo_dir, &br)
                        .filter(|p| std::path::Path::new(p).exists())
                })
                .await
                .ok()
                .flatten();
            }
        }
    }

    let Some(wt_dir) = worktree_path else {
        return Ok(false);
    };

    let commit_msg = format!(
        "chore(teamwork): auto-commit {} ({})",
        task.task_key,
        task.title.trim()
    );
    let committed = tokio::task::spawn_blocking(move || -> Result<bool, String> {
        let status_out = git_command(&wt_dir)
            .args(["status", "--porcelain"])
            .output()
            .map_err(|e| format!("Failed to check git status in worktree: {}", e))?;
        if !status_out.status.success() {
            return Err(String::from_utf8_lossy(&status_out.stderr).trim().to_string());
        }
        if String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
            return Ok(false);
        }

        let add_out = git_command(&wt_dir)
            .args(["add", "-A"])
            .output()
            .map_err(|e| format!("Failed to stage worktree changes: {}", e))?;
        if !add_out.status.success() {
            return Err(String::from_utf8_lossy(&add_out.stderr).trim().to_string());
        }

        // Verify something is actually staged after `git add -A`
        let cached_out = git_command(&wt_dir)
            .args(["diff", "--cached", "--quiet"])
            .output()
            .map_err(|e| format!("Failed to inspect staged worktree diff: {}", e))?;
        if cached_out.status.success() {
            return Ok(false);
        }

        let commit_out = git_command(&wt_dir)
            .args(["commit", "-m", &commit_msg])
            .output()
            .map_err(|e| format!("Failed to commit worktree changes: {}", e))?;
        if commit_out.status.success() {
            return Ok(true);
        }

        // Fallback if repo/global git identity is not configured
        let stderr = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
        if stderr.to_lowercase().contains("user.name")
            || stderr.to_lowercase().contains("user.email")
            || stderr.to_lowercase().contains("please tell me who you are")
        {
            let retry_out = git_command(&wt_dir)
                .args([
                    "-c",
                    "user.name=Helix Teamwork",
                    "-c",
                    "user.email=teamwork@helix.local",
                    "commit",
                    "-m",
                    &commit_msg,
                ])
                .output()
                .map_err(|e| format!("Failed to commit worktree changes: {}", e))?;
            if retry_out.status.success() {
                return Ok(true);
            }
            let retry_err = String::from_utf8_lossy(&retry_out.stderr).trim().to_string();
            return Err(if !retry_err.is_empty() {
                retry_err
            } else {
                String::from_utf8_lossy(&retry_out.stdout).trim().to_string()
            });
        }

        let stdout = String::from_utf8_lossy(&commit_out.stdout).trim().to_string();
        Err(if !stderr.is_empty() { stderr } else { stdout })
    })
    .await
    .map_err(|e| format!("Worktree auto-commit task join error: {}", e))??;

    if committed {
        let now = Utc::now();
        query(
            "UPDATE teamwork_tasks SET worktree_merged = 0, worktree_merge_error = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&now)
        .bind(&task.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

        if let Ok(updated) = get_teamwork_task(db, &task.id).await {
            emit_task_updated(sink, &updated);
        }

        let _ = add_teamwork_note(
            db,
            sink,
            task.run_id.clone(),
            Some(task.id.clone()),
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            format!(
                "Auto-committed uncommitted worktree edits for {} onto branch `{}`.",
                task.task_key, branch
            ),
        )
        .await;
    }

    Ok(committed)
}

pub const DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS: usize = 2;

static WORKTREE_MERGE_LOCKS: OnceLock<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn normalize_merge_lock_key(working_dir: &str) -> String {
    let trimmed = working_dir.trim();
    let canonical = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    if cfg!(windows) {
        canonical.to_lowercase()
    } else {
        canonical
    }
}

/// Acquires a per-repository async mutex so concurrent worktree merges into the same
/// `working_dir` are serialized and cannot clobber each other's git index or working tree.
pub async fn acquire_worktree_merge_lock(working_dir: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let key = normalize_merge_lock_key(working_dir);
    let lock = {
        let map_mutex = WORKTREE_MERGE_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
        let mut map = map_mutex
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

fn is_worktree_merge_block_feedback(fb: Option<&str>) -> bool {
    fb.is_some_and(|s| {
        s.starts_with("Blocked waiting for worktree merge resolution")
            || s.starts_with("Blocked due to worktree auto-merge error:")
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeMergeOutcome {
    Merged {
        already_merged: bool,
    },
    Conflict {
        message: String,
        conflicted_files: Vec<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpstreamMergeResult {
    pub merged_task_keys: Vec<String>,
    pub conflicts: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct ConflictResolutionRequest {
    pub run_id: String,
    pub working_dir: String,
    pub branch: String,
    pub task_id: String,
    pub task_key: String,
    pub task_title: String,
    pub task_description: String,
    pub conflicted_files: Vec<String>,
    pub attempt: usize,
    pub max_attempts: usize,
    pub previous_error: Option<String>,
}

#[async_trait]
pub trait MergeConflictResolver: Send + Sync {
    async fn resolve_conflicts(&self, req: &ConflictResolutionRequest) -> Result<(), String>;
}

pub struct AcpMergeConflictResolver {
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: TeamworkRun,
}

impl AcpMergeConflictResolver {
    pub fn new(
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        run: TeamworkRun,
    ) -> Self {
        Self {
            sink,
            db,
            acp_manager,
            run,
        }
    }
}

fn build_merge_conflict_resolution_prompt(
    run: &TeamworkRun,
    req: &ConflictResolutionRequest,
) -> String {
    let files_list = req
        .conflicted_files
        .iter()
        .map(|f| format!("- {}", f))
        .collect::<Vec<_>>()
        .join("\n");
    let retry_section = req
        .previous_error
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|err| {
            format!(
                "\nPrevious resolution attempt failed with:\n{}\nPlease address this issue completely.\n",
                err
            )
        })
        .unwrap_or_default();

    format!(
        r#"[Helix Agent Teamwork — Merge Conflict Resolution (Attempt {attempt}/{max_attempts})]
A `git merge --no-ff {branch}` is currently in progress in `{working_dir}` and encountered merge conflicts.

Overall Goal: {goal}
Task [{task_key}]: {task_title}
Task Context:
{task_desc}

Conflicted Files:
{files_list}
{retry_section}
Instructions:
1. Inspect every conflicted file in `{working_dir}` and resolve all git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) so that the intended changes from both HEAD and `{branch}` are preserved cleanly.
2. Do NOT run `git merge --abort`.
3. Stage the resolved files with `git add` (you may leave committing to the orchestrator or complete the merge commit yourself).
4. Verify that no conflict markers or unmerged paths remain (`git diff --name-only --diff-filter=U` is empty)."#,
        attempt = req.attempt,
        max_attempts = req.max_attempts,
        branch = req.branch,
        working_dir = req.working_dir,
        goal = run.goal_prompt,
        task_key = req.task_key,
        task_title = req.task_title,
        task_desc = if req.task_description.trim().is_empty() {
            "(no additional task description)"
        } else {
            req.task_description.trim()
        },
        files_list = files_list,
        retry_section = retry_section,
    )
}

#[async_trait]
impl MergeConflictResolver for AcpMergeConflictResolver {
    async fn resolve_conflicts(&self, req: &ConflictResolutionRequest) -> Result<(), String> {
        let parent_session = service::get_session(&self.db, self.run.session_id.clone()).await?;
        let cfg: TeamworkRunConfig =
            serde_json::from_str(&self.run.config_json).unwrap_or_default();
        let task = get_teamwork_task(&self.db, &req.task_id).await.ok();
        let role_cfg = task
            .as_ref()
            .and_then(|t| cfg.roles.iter().find(|r| r.role == t.assigned_role));
        let agent_id = task
            .as_ref()
            .and_then(|t| t.agent_connection_id.clone())
            .or_else(|| role_cfg.and_then(|r| r.agent_connection_id.clone()))
            .or_else(|| parent_session.agent_connection_id.clone());

        let title = format!(
            "[Merge {}] Resolve conflicts for {}",
            req.task_key, req.branch
        );
        let child_session = service::create_session(
            &self.db,
            parent_session.project_id.clone(),
            title,
            agent_id,
        )
        .await?;

        let now = Utc::now();
        let _ = query("UPDATE sessions SET parent_session_id = ?, updated_at = ? WHERE id = ?")
            .bind(&self.run.session_id)
            .bind(&now)
            .bind(&child_session.id)
            .execute(&self.db)
            .await;

        if cfg.auto_approve_workers {
            self.acp_manager
                .session_allow_all
                .lock()
                .await
                .insert(child_session.id.clone());
        }

        self.acp_manager
            .browser_pool
            .mark_headless_only(&child_session.id)
            .await;

        self.acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .insert(child_session.id.clone(), req.working_dir.clone());

        let prompt = build_merge_conflict_resolution_prompt(&self.run, req);
        let prompt_res = service::send_prompt(
            self.sink.clone(),
            &self.db,
            &self.acp_manager,
            child_session.id.clone(),
            prompt,
            None,
        )
        .await;

        self.acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .remove(&child_session.id);

        self.acp_manager
            .session_allow_all
            .lock()
            .await
            .remove(&child_session.id);
        if let Some(cached) = self
            .acp_manager
            .sessions
            .lock()
            .await
            .remove(&child_session.id)
        {
            let _ = cached.client.close().await;
        }

        prompt_res.map(|_| ())
    }
}

fn list_unmerged_files(working_dir: &str) -> Vec<String> {
    git_command(working_dir)
        .args(["diff", "--name-only", "--diff-filter=U"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn is_merge_in_progress(working_dir: &str) -> bool {
    git_command(working_dir)
        .args(["rev-parse", "-q", "--verify", "MERGE_HEAD"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn abort_worktree_merge(working_dir: &str) {
    if is_merge_in_progress(working_dir) {
        let _ = git_command(working_dir).args(["merge", "--abort"]).output();
    }
}

fn find_files_with_conflict_markers(working_dir: &str, files: &[String]) -> Vec<String> {
    let mut dirty = Vec::new();
    for rel in files {
        let path = std::path::Path::new(working_dir).join(rel);
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let mut has_start = false;
        let mut has_end = false;
        let mut has_sep_after_start = false;
        for line in text.lines() {
            let l = line.strip_suffix('\r').unwrap_or(line);
            if l.starts_with("<<<<<<< ") || l == "<<<<<<<" {
                has_start = true;
            } else if l.starts_with(">>>>>>> ") || l == ">>>>>>>" {
                has_end = true;
            } else if l == "=======" && has_start {
                has_sep_after_start = true;
            }
        }
        if has_start || has_end || has_sep_after_start {
            dirty.push(rel.clone());
        }
    }
    dirty
}

fn merge_unique_paths(a: &[String], b: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in a.iter().chain(b.iter()) {
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

fn verify_and_finalize_resolved_merge(
    working_dir: &str,
    branch: &str,
    initial_conflicted_files: &[String],
    commit_msg: &str,
) -> Result<(), String> {
    let current_unmerged = list_unmerged_files(working_dir);
    let files_to_check = merge_unique_paths(initial_conflicted_files, &current_unmerged);

    let marker_files = find_files_with_conflict_markers(working_dir, &files_to_check);
    if !marker_files.is_empty() {
        return Err(format!(
            "Conflict markers still remain in: {}",
            marker_files.join(", ")
        ));
    }

    if is_merge_in_progress(working_dir) {
        for rel in &files_to_check {
            let add_out = git_command(working_dir)
                .args(["add", "-A", "--", rel])
                .output()
                .map_err(|e| format!("Failed to stage resolved file '{}': {}", rel, e))?;
            if !add_out.status.success() {
                let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
                return Err(format!(
                    "Failed to stage resolved file '{}': {}",
                    rel, stderr
                ));
            }
        }

        let remaining_unmerged = list_unmerged_files(working_dir);
        if !remaining_unmerged.is_empty() {
            return Err(format!(
                "Unmerged files still remain after staging: {}",
                remaining_unmerged.join(", ")
            ));
        }

        let mut commit_out = git_command(working_dir)
            .args(["commit", "-m", commit_msg])
            .output()
            .map_err(|e| format!("Failed to commit resolved merge: {}", e))?;

        if !commit_out.status.success() {
            let initial_err = String::from_utf8_lossy(&commit_out.stderr)
                .trim()
                .to_string();
            let lower = initial_err.to_lowercase();
            if lower.contains("user.name")
                || lower.contains("user.email")
                || lower.contains("please tell me who you are")
            {
                commit_out = git_command(working_dir)
                    .args([
                        "-c",
                        "user.name=Helix Teamwork",
                        "-c",
                        "user.email=teamwork@helix.local",
                        "commit",
                        "-m",
                        commit_msg,
                    ])
                    .output()
                    .map_err(|e| format!("Failed to commit resolved merge: {}", e))?;
            }
        }

        if !commit_out.status.success() {
            let stderr = String::from_utf8_lossy(&commit_out.stderr)
                .trim()
                .to_string();
            let stdout = String::from_utf8_lossy(&commit_out.stdout)
                .trim()
                .to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(format!("Failed to commit resolved merge: {}", detail));
        }
    }

    if is_merge_in_progress(working_dir) {
        return Err("Merge is still in progress after commit".to_string());
    }
    if !is_branch_merged_into_head(working_dir, branch) {
        return Err(format!(
            "Merge did not complete cleanly; branch '{}' is not merged into HEAD",
            branch
        ));
    }

    Ok(())
}

/// Starts `git merge --no-ff <branch>` in `working_dir`.
/// Unlike `merge_worktree_branch_into_target`, when conflicted files are detected this helper
/// leaves the merge in progress so an automated conflict resolver can edit, stage, and commit it.
/// Callers MUST ensure `abort_worktree_merge` is invoked if resolution is not completed.
pub fn start_worktree_branch_merge(
    working_dir: &str,
    branch: &str,
    commit_msg: &str,
) -> Result<WorktreeMergeOutcome, String> {
    if is_branch_merged_into_head(working_dir, branch) {
        return Ok(WorktreeMergeOutcome::Merged {
            already_merged: true,
        });
    }

    let mut out = git_command(working_dir)
        .args(["merge", "--no-ff", branch, "-m", commit_msg])
        .output()
        .map_err(|e| format!("Failed to run git merge: {}", e))?;

    if out.status.success() {
        return Ok(WorktreeMergeOutcome::Merged {
            already_merged: false,
        });
    }

    let initial_stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let lower_err = initial_stderr.to_lowercase();
    if lower_err.contains("user.name")
        || lower_err.contains("user.email")
        || lower_err.contains("please tell me who you are")
    {
        abort_worktree_merge(working_dir);
        out = git_command(working_dir)
            .args([
                "-c",
                "user.name=Helix Teamwork",
                "-c",
                "user.email=teamwork@helix.local",
                "merge",
                "--no-ff",
                branch,
                "-m",
                commit_msg,
            ])
            .output()
            .map_err(|e| format!("Failed to run git merge: {}", e))?;
        if out.status.success() {
            return Ok(WorktreeMergeOutcome::Merged {
                already_merged: false,
            });
        }
    }

    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let conflicted_files = list_unmerged_files(working_dir);

    if conflicted_files.is_empty() {
        abort_worktree_merge(working_dir);
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        let message = format!("Failed to merge branch '{}': {}", branch, detail);
        return Ok(WorktreeMergeOutcome::Conflict {
            message,
            conflicted_files,
        });
    }

    let message = format!(
        "Merge conflict merging branch '{}' (conflicted files: {}). Merge was aborted cleanly; resolve conflicts and merge manually.",
        branch,
        conflicted_files.join(", ")
    );
    Ok(WorktreeMergeOutcome::Conflict {
        message,
        conflicted_files,
    })
}

/// Merges `branch` into `HEAD` in `working_dir` using `git merge --no-ff`.
/// If `branch` is already an ancestor of `HEAD`, returns `Merged { already_merged: true }`.
/// On conflict or merge failure, inspects conflicted files and runs `git merge --abort` so no
/// broken conflict markers remain in the working tree.
pub fn merge_worktree_branch_into_target(
    working_dir: &str,
    branch: &str,
    commit_msg: &str,
) -> Result<WorktreeMergeOutcome, String> {
    let outcome = start_worktree_branch_merge(working_dir, branch, commit_msg)?;
    if matches!(outcome, WorktreeMergeOutcome::Conflict { .. }) {
        abort_worktree_merge(working_dir);
    }
    Ok(outcome)
}

async fn merge_branch_with_optional_conflict_resolution(
    working_dir: &str,
    run_id: &str,
    task: &TeamworkTask,
    branch: &str,
    commit_msg: &str,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
) -> Result<(WorktreeMergeOutcome, bool), String> {
    let _merge_guard = acquire_worktree_merge_lock(working_dir).await;

    let wd = working_dir.to_string();
    let br = branch.to_string();
    let cm = commit_msg.to_string();
    let initial_outcome = tokio::task::spawn_blocking(move || {
        start_worktree_branch_merge(&wd, &br, &cm)
    })
    .await
    .map_err(|e| format!("Worktree merge task join error: {}", e))??;

    let (initial_message, initial_conflicted_files) = match initial_outcome {
        WorktreeMergeOutcome::Merged { already_merged } => {
            return Ok((WorktreeMergeOutcome::Merged { already_merged }, false));
        }
        WorktreeMergeOutcome::Conflict {
            message,
            conflicted_files,
        } => (message, conflicted_files),
    };

    let Some(resolver) = resolver else {
        let wd_abort = working_dir.to_string();
        let _ = tokio::task::spawn_blocking(move || abort_worktree_merge(&wd_abort)).await;
        return Ok((
            WorktreeMergeOutcome::Conflict {
                message: initial_message,
                conflicted_files: initial_conflicted_files,
            },
            false,
        ));
    };

    if initial_conflicted_files.is_empty() || max_attempts == 0 {
        let wd_abort = working_dir.to_string();
        let _ = tokio::task::spawn_blocking(move || abort_worktree_merge(&wd_abort)).await;
        return Ok((
            WorktreeMergeOutcome::Conflict {
                message: initial_message,
                conflicted_files: initial_conflicted_files,
            },
            false,
        ));
    }

    let mut previous_error: Option<String> = None;
    let mut tracked_files = initial_conflicted_files.clone();

    for attempt in 1..=max_attempts {
        // Ensure the merge is still in progress before invoking the resolver
        let wd_check = working_dir.to_string();
        let br_check = branch.to_string();
        let cm_check = commit_msg.to_string();
        let tracked_check = tracked_files.clone();
        let state_check = tokio::task::spawn_blocking(move || -> Result<Option<Vec<String>>, String> {
            if is_merge_in_progress(&wd_check) {
                return Ok(Some(list_unmerged_files(&wd_check)));
            }
            if is_branch_merged_into_head(&wd_check, &br_check) {
                let remaining_markers =
                    find_files_with_conflict_markers(&wd_check, &tracked_check);
                if remaining_markers.is_empty() {
                    return Ok(None);
                }
                return Ok(Some(remaining_markers));
            }
            match start_worktree_branch_merge(&wd_check, &br_check, &cm_check)? {
                WorktreeMergeOutcome::Merged { .. } => Ok(None),
                WorktreeMergeOutcome::Conflict {
                    conflicted_files, ..
                } => Ok(Some(conflicted_files)),
            }
        })
        .await
        .map_err(|e| format!("Worktree merge state check join error: {}", e))??;

        let Some(current_unmerged) = state_check else {
            return Ok((
                WorktreeMergeOutcome::Merged {
                    already_merged: false,
                },
                true,
            ));
        };
        tracked_files = merge_unique_paths(&tracked_files, &current_unmerged);

        let req = ConflictResolutionRequest {
            run_id: run_id.to_string(),
            working_dir: working_dir.to_string(),
            branch: branch.to_string(),
            task_id: task.id.clone(),
            task_key: task.task_key.clone(),
            task_title: task.title.clone(),
            task_description: task.description.clone(),
            conflicted_files: tracked_files.clone(),
            attempt,
            max_attempts,
            previous_error: previous_error.clone(),
        };

        if let Err(err) = resolver.resolve_conflicts(&req).await {
            previous_error = Some(err);
            continue;
        }

        let wd_verify = working_dir.to_string();
        let br_verify = branch.to_string();
        let files_verify = tracked_files.clone();
        let cm_verify = commit_msg.to_string();
        let verify_res = tokio::task::spawn_blocking(move || {
            verify_and_finalize_resolved_merge(&wd_verify, &br_verify, &files_verify, &cm_verify)
        })
        .await
        .map_err(|e| format!("Worktree merge verify join error: {}", e))?;

        match verify_res {
            Ok(()) => {
                return Ok((
                    WorktreeMergeOutcome::Merged {
                        already_merged: false,
                    },
                    true,
                ));
            }
            Err(verify_err) => {
                previous_error = Some(verify_err);
            }
        }
    }

    // All bounded resolution attempts failed — always abort cleanly so no conflict markers remain.
    let wd_abort = working_dir.to_string();
    let _ = tokio::task::spawn_blocking(move || abort_worktree_merge(&wd_abort)).await;

    let detail = previous_error.unwrap_or(initial_message);
    let final_message = format!(
        "Automatic conflict resolution failed after {} attempt(s) for branch '{}' (conflicted files: {}): {}. Merge was aborted cleanly; resolve conflicts and merge manually.",
        max_attempts,
        branch,
        tracked_files.join(", "),
        detail
    );

    Ok((
        WorktreeMergeOutcome::Conflict {
            message: final_message,
            conflicted_files: tracked_files,
        },
        false,
    ))
}

/// Auto-merges any remaining completed, unmerged worktree tasks for `run` into the run's
/// integration worktree before final synthesis so all integrated changes live on
/// `integration_branch`.
pub async fn auto_merge_remaining_completed_worktrees_for_run_with_acp(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &Arc<AcpSessionManager>,
    run: &TeamworkRun,
) -> Result<UpstreamMergeResult, String> {
    let resolver =
        AcpMergeConflictResolver::new(sink.cloned(), db.clone(), acp_manager.clone(), run.clone());
    auto_merge_remaining_completed_worktrees_for_run_with_resolver(
        db,
        sink,
        run,
        Some(&resolver),
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS,
    )
    .await
}

pub async fn auto_merge_remaining_completed_worktrees_for_run_with_resolver(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
) -> Result<UpstreamMergeResult, String> {
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    if !cfg.auto_merge_worktrees {
        return Ok(UpstreamMergeResult::default());
    }

    let all_tasks = list_teamwork_tasks(db, &run.id).await?;
    let to_merge: Vec<TeamworkTask> = all_tasks
        .into_iter()
        .filter(|t| {
            t.status == "completed"
                && t.worktree_branch
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
        })
        .collect();

    if to_merge.is_empty() {
        return Ok(UpstreamMergeResult::default());
    }

    let working_dir = resolve_run_working_dir(db, run).await?;
    let mut result = UpstreamMergeResult::default();

    for up in to_merge {
        let branch = up
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if branch.is_empty() {
            continue;
        }

        let committed = auto_commit_task_worktree(db, sink, &up.id).await?;
        let session_wt_path = resolve_task_session_worktree_path(db, &up).await;

        if up.worktree_merged
            && !committed
            && !ensure_merged_flag_matches_git_or_reset(
                db,
                sink,
                &working_dir,
                &up,
                &branch,
                session_wt_path.as_deref(),
            )
            .await?
        {
            continue;
        }

        let commit_msg = format!("Merge teamwork task {} ({})", up.task_key, branch);
        let (outcome, resolved_conflicts) = merge_branch_with_optional_conflict_resolution(
            &working_dir,
            &run.id,
            &up,
            &branch,
            &commit_msg,
            resolver,
            max_attempts,
        )
        .await?;

        let now = Utc::now();
        match outcome {
            WorktreeMergeOutcome::Merged { already_merged } => {
                verify_merged_and_clean_before_persisting(
                    &working_dir,
                    &branch,
                    session_wt_path.as_deref(),
                )
                .await?;

                query(
                    "UPDATE teamwork_tasks SET worktree_merged = 1, worktree_merge_error = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&up.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                cleanup_merged_teamwork_task_worktree(db, None, &working_dir, &up, &branch).await;

                if let Ok(updated) = get_teamwork_task(db, &up.id).await {
                    emit_task_updated(sink, &updated);
                }

                let note_msg = if already_merged {
                    format!(
                        "Worktree branch `{}` for {} was already merged into integration workspace.",
                        branch, up.task_key
                    )
                } else if resolved_conflicts {
                    format!(
                        "Auto-resolved merge conflicts and merged worktree branch `{}` for {} into integration workspace before final synthesis.",
                        branch, up.task_key
                    )
                } else {
                    format!(
                        "Auto-merged worktree branch `{}` for {} into integration workspace before final synthesis.",
                        branch, up.task_key
                    )
                };
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    Some(up.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    note_msg,
                )
                .await;

                result.merged_task_keys.push(up.task_key);
            }
            WorktreeMergeOutcome::Conflict { message, .. } => {
                query(
                    "UPDATE teamwork_tasks SET worktree_merged = 0, worktree_merge_error = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&message)
                .bind(&now)
                .bind(&up.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                if let Ok(updated) = get_teamwork_task(db, &up.id).await {
                    emit_task_updated(sink, &updated);
                }

                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    Some(up.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!(
                        "Merge conflict auto-merging worktree branch `{}` for {} before final synthesis: {}",
                        branch, up.task_key, message
                    ),
                )
                .await;

                result.conflicts.push((up.task_key, message));
                break;
            }
        }
    }

    Ok(result)
}

/// Auto-merges all completed, unmerged upstream dependency worktree branches for `downstream_task`
/// into the run's target working tree before `downstream_task` launches, without an AI resolver.
pub async fn auto_merge_upstream_worktrees_for_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    downstream_task: &TeamworkTask,
) -> Result<UpstreamMergeResult, String> {
    auto_merge_upstream_worktrees_for_task_with_resolver(db, sink, run, downstream_task, None, 0)
        .await
}

/// Auto-merges upstream worktree branches using an ACP agent to automatically resolve merge
/// conflicts (with bounded retries) before blocking downstream tasks or pausing the run.
pub async fn auto_merge_upstream_worktrees_for_task_with_acp(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &Arc<AcpSessionManager>,
    run: &TeamworkRun,
    downstream_task: &TeamworkTask,
) -> Result<UpstreamMergeResult, String> {
    let resolver =
        AcpMergeConflictResolver::new(sink.cloned(), db.clone(), acp_manager.clone(), run.clone());
    auto_merge_upstream_worktrees_for_task_with_resolver(
        db,
        sink,
        run,
        downstream_task,
        Some(&resolver),
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS,
    )
    .await
}

/// Auto-merges all completed, unmerged upstream dependency worktree branches for `downstream_task`
/// into the run's target working tree, invoking `resolver` when `git merge` reports conflicts.
pub async fn auto_merge_upstream_worktrees_for_task_with_resolver(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    downstream_task: &TeamworkTask,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
) -> Result<UpstreamMergeResult, String> {
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    if !cfg.auto_merge_worktrees {
        return Ok(UpstreamMergeResult::default());
    }

    let deps: Vec<String> =
        serde_json::from_str(&downstream_task.depends_on_json).unwrap_or_default();
    if deps.is_empty() {
        return Ok(UpstreamMergeResult::default());
    }

    let all_tasks = list_teamwork_tasks(db, &run.id).await?;
    let upstream_to_merge: Vec<TeamworkTask> = all_tasks
        .into_iter()
        .filter(|t| {
            deps.iter().any(|d| d == &t.task_key)
                && t.status == "completed"
                && t.worktree_branch
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
        })
        .collect();

    if upstream_to_merge.is_empty() {
        return Ok(UpstreamMergeResult::default());
    }

    let working_dir = resolve_run_working_dir(db, run).await?;
    let mut result = UpstreamMergeResult::default();

    for up in upstream_to_merge {
        let branch = up
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if branch.is_empty() {
            continue;
        }

        // Safety net: ensure any dirty edits in the upstream worktree are committed before
        // checking ancestry or merging (auto-commit also resets `worktree_merged = 0`).
        let committed = auto_commit_task_worktree(db, sink, &up.id).await?;
        let session_wt_path = resolve_task_session_worktree_path(db, &up).await;

        if up.worktree_merged
            && !committed
            && !ensure_merged_flag_matches_git_or_reset(
                db,
                sink,
                &working_dir,
                &up,
                &branch,
                session_wt_path.as_deref(),
            )
            .await?
        {
            continue;
        }

        let commit_msg = format!("Merge teamwork task {} ({})", up.task_key, branch);
        let (outcome, resolved_conflicts) = merge_branch_with_optional_conflict_resolution(
            &working_dir,
            &run.id,
            &up,
            &branch,
            &commit_msg,
            resolver,
            max_attempts,
        )
        .await?;

        let now = Utc::now();
        match outcome {
            WorktreeMergeOutcome::Merged { already_merged } => {
                verify_merged_and_clean_before_persisting(
                    &working_dir,
                    &branch,
                    session_wt_path.as_deref(),
                )
                .await?;

                query(
                    "UPDATE teamwork_tasks SET worktree_merged = 1, worktree_merge_error = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&now)
                .bind(&up.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                cleanup_merged_teamwork_task_worktree(db, None, &working_dir, &up, &branch).await;

                if let Ok(updated) = get_teamwork_task(db, &up.id).await {
                    emit_task_updated(sink, &updated);
                }

                let note_msg = if already_merged {
                    format!(
                        "Worktree branch `{}` for {} was already merged into target workspace.",
                        branch, up.task_key
                    )
                } else if resolved_conflicts {
                    format!(
                        "Auto-resolved merge conflicts and merged worktree branch `{}` for {} into target workspace before starting {}.",
                        branch, up.task_key, downstream_task.task_key
                    )
                } else {
                    format!(
                        "Auto-merged worktree branch `{}` for {} into target workspace before starting {}.",
                        branch, up.task_key, downstream_task.task_key
                    )
                };
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    Some(up.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    note_msg,
                )
                .await;

                result.merged_task_keys.push(up.task_key);
            }
            WorktreeMergeOutcome::Conflict { message, .. } => {
                query(
                    "UPDATE teamwork_tasks SET worktree_merged = 0, worktree_merge_error = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&message)
                .bind(&now)
                .bind(&up.id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                if let Ok(updated) = get_teamwork_task(db, &up.id).await {
                    emit_task_updated(sink, &updated);
                }

                let _ = add_teamwork_note(
                    db,
                    sink,
                    run.id.clone(),
                    Some(up.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!(
                        "Merge conflict auto-merging worktree branch `{}` for {} before starting {}: {}",
                        branch, up.task_key, downstream_task.task_key, message
                    ),
                )
                .await;

                result.conflicts.push((up.task_key, message));
                break;
            }
        }
    }

    Ok(result)
}

async fn unblock_downstream_tasks_and_resume_after_merge(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    run: &TeamworkRun,
    merged_task_key: &str,
) -> Result<(), String> {
    let all_tasks = list_teamwork_tasks(db, &run.id).await?;
    let conflicted_keys: HashSet<String> = all_tasks
        .iter()
        .filter(|up| {
            up.worktree_merge_error
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        })
        .map(|up| up.task_key.clone())
        .collect();
    let now = Utc::now();
    let mut unblocked_keys: Vec<String> = Vec::new();

    for t in &all_tasks {
        if t.status != "blocked" || !is_worktree_merge_block_feedback(t.rework_feedback.as_deref())
        {
            continue;
        }
        let deps: Vec<String> = serde_json::from_str(&t.depends_on_json).unwrap_or_default();
        if !deps.iter().any(|d| d == merged_task_key) {
            continue;
        }
        if deps.iter().any(|dep_key| conflicted_keys.contains(dep_key)) {
            continue;
        }

        query(
            "UPDATE teamwork_tasks SET status = 'pending', rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&now)
        .bind(&t.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

        unblocked_keys.push(t.task_key.clone());

        if let Ok(updated_downstream) = get_teamwork_task(db, &t.id).await {
            emit_task_updated(sink, &updated_downstream);
        }
    }

    if !unblocked_keys.is_empty() {
        let _ = add_teamwork_note(
            db,
            sink,
            run.id.clone(),
            None,
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            format!(
                "Unblocked {} after resolving worktree merge for {}.",
                unblocked_keys.join(", "),
                merged_task_key
            ),
        )
        .await;
    }

    let refreshed_tasks = list_teamwork_tasks(db, &run.id).await?;
    let has_remaining_merge_conflicts = refreshed_tasks.iter().any(|t| {
        t.worktree_merge_error
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    });
    let has_remaining_blocked_or_failed = refreshed_tasks
        .iter()
        .any(|t| t.status == "blocked" || t.status == "failed");

    let current_run = get_teamwork_run(db, &run.id).await?;
    let paused_for_merge_conflict = current_run.status == "paused"
        && current_run
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with("Paused due to worktree merge conflict"));

    if paused_for_merge_conflict
        && !has_remaining_merge_conflicts
        && !has_remaining_blocked_or_failed
    {
        if let Some(acp) = acp_manager {
            let _ = resume_teamwork_run(sink.cloned(), db.clone(), acp.clone(), run.id.clone())
                .await;
        } else {
            let _ = set_run_status(db, sink, &run.id, "running", None).await;
        }
    } else if !unblocked_keys.is_empty() {
        if let Some(acp) = acp_manager {
            if let Some(notify) = acp.teamwork_run_notifiers.lock().await.get(&run.id).cloned() {
                notify.notify_one();
            }
        }
    }

    Ok(())
}

/// Best-effort cleanup of a teamwork task's worktree directory (and safe-deletion of its merged
/// local branch via `git branch -d`) after its branch has been merged into `working_dir`.
async fn cleanup_merged_teamwork_task_worktree(
    db: &Db,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    working_dir: &str,
    task: &TeamworkTask,
    branch: &str,
) {
    let mut worktree_path: Option<String> = None;
    if let Some(ref wsid) = task.worker_session_id {
        if let Some(mgr) = acp_manager {
            if let Some(cached) = mgr.sessions.lock().await.remove(wsid) {
                let _ = cached.client.close().await;
            }
            mgr.pty_manager.close_for_session(wsid);
        }
        if let Ok(sess) = service::get_session(db, wsid.clone()).await {
            worktree_path = sess
                .worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
        }
    }

    if worktree_path.is_none() {
        let wd = working_dir.to_string();
        let br = branch.to_string();
        worktree_path =
            tokio::task::spawn_blocking(move || find_worktree_path_for_branch(&wd, &br))
                .await
                .ok()
                .flatten();
    }

    let Some(wt_path) = worktree_path else {
        return;
    };

    let wd = working_dir.to_string();
    let wt = wt_path.clone();
    let br = branch.to_string();
    let outcome = tokio::task::spawn_blocking(move || {
        crate::worktree::cleanup_worktree_if_safe(&wd, &wt, Some(&br), true, true)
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
        if let Some(ref wsid) = task.worker_session_id {
            let _ = crate::worktree::prune_checkpoints_for_sessions(db, &[wsid.clone()]).await;
            let now = Utc::now();
            let _ = query("UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?")
                .bind(&now)
                .bind(wsid)
                .execute(db)
                .await;
        }
    }
}

pub async fn merge_teamwork_task_worktree(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    task_id: String,
) -> Result<TeamworkTask, String> {
    merge_teamwork_task_worktree_with_resolver(sink, db, None, task_id, None, 0).await
}

pub async fn merge_teamwork_task_worktree_with_acp(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    task_id: String,
) -> Result<TeamworkTask, String> {
    let task = get_teamwork_task(db, &task_id).await?;
    let run = get_teamwork_run(db, &task.run_id).await?;
    let resolver =
        AcpMergeConflictResolver::new(sink.cloned(), db.clone(), acp_manager.clone(), run);
    merge_teamwork_task_worktree_with_resolver(
        sink,
        db,
        Some(acp_manager),
        task_id,
        Some(&resolver),
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS,
    )
    .await
}

pub async fn merge_teamwork_task_worktree_with_resolver(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    task_id: String,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
) -> Result<TeamworkTask, String> {
    let task = get_teamwork_task(db, &task_id).await?;
    let branch = task
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Task does not have a worktree branch".to_string())?
        .to_string();

    // Ensure any uncommitted edits in the worktree are committed before merging
    auto_commit_task_worktree(db, sink, &task_id).await?;
    let session_wt_path = resolve_task_session_worktree_path(db, &task).await;

    let run = get_teamwork_run(db, &task.run_id).await?;
    let working_dir = resolve_run_working_dir(db, &run).await?;
    let commit_msg = format!("Merge teamwork task {} ({})", task.task_key, branch);

    let (outcome, resolved_conflicts) = merge_branch_with_optional_conflict_resolution(
        &working_dir,
        &run.id,
        &task,
        &branch,
        &commit_msg,
        resolver,
        max_attempts,
    )
    .await?;

    let now = Utc::now();
    match outcome {
        WorktreeMergeOutcome::Merged { already_merged } => {
            verify_merged_and_clean_before_persisting(
                &working_dir,
                &branch,
                session_wt_path.as_deref(),
            )
            .await?;

            query(
                "UPDATE teamwork_tasks SET worktree_merged = 1, worktree_merge_error = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&task_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            cleanup_merged_teamwork_task_worktree(db, acp_manager, &working_dir, &task, &branch)
                .await;

            let updated = get_teamwork_task(db, &task_id).await?;
            emit_task_updated(sink, &updated);

            let note_msg = if already_merged {
                format!(
                    "Worktree branch `{}` for {} was already merged into target workspace",
                    branch, task.task_key
                )
            } else if resolved_conflicts {
                format!(
                    "Resolved merge conflicts and merged worktree branch `{}` for {}",
                    branch, task.task_key
                )
            } else {
                format!("Merged worktree branch `{}` for {}", branch, task.task_key)
            };
            let _ = add_teamwork_note(
                db,
                sink,
                task.run_id.clone(),
                Some(task.id.clone()),
                "user".to_string(),
                "User".to_string(),
                "status".to_string(),
                note_msg,
            )
            .await;

            let _ = unblock_downstream_tasks_and_resume_after_merge(
                sink,
                db,
                acp_manager,
                &run,
                &task.task_key,
            )
            .await;

            Ok(updated)
        }
        WorktreeMergeOutcome::Conflict { message, .. } => {
            query(
                "UPDATE teamwork_tasks SET worktree_merged = 0, worktree_merge_error = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&message)
            .bind(&now)
            .bind(&task_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            if let Ok(updated) = get_teamwork_task(db, &task_id).await {
                emit_task_updated(sink, &updated);
            }

            let _ = add_teamwork_note(
                db,
                sink,
                task.run_id.clone(),
                Some(task.id.clone()),
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Merge conflict merging worktree branch `{}` for {}: {}",
                    branch, task.task_key, message
                ),
            )
            .await;

            Err(message)
        }
    }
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
