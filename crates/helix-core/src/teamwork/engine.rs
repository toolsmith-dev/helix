use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as};
use tokio::io::AsyncReadExt;
use tokio::sync::watch;
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::models::{Message, Session};
use crate::service::{
    self, AcpSessionManager,
};
use crate::workflows::{
    clamp_loop_max_iterations, evaluate_template_value, evaluate_when_expr, interpolate_template,
    normalize_role_key, parse_output_schema_json, parse_workflow_node_config,
    resolve_agent_ref_fields, resolve_task_prompt_fields, validate_step_outputs,
    AgentResolutionContext, CheckExpectation,
    LoopAgentSpec, LoopCheckSpec, LoopExhaustedPolicy, TemplateContext, TemplateLoopContext,
    WorkflowBindingPolicy, WorkflowNodeConfig, WorkflowOutputType, DEFAULT_IMPLEMENTER_ROLE,
    DEFAULT_REVIEWER_ROLE,
    EXECUTION_MODE_GUIDED_WORKFLOW, EXECUTION_MODE_STRICT_WORKFLOW, MAX_LOOP_ITERATIONS,
    MIN_LOOP_ITERATIONS,
};

pub use super::executor::{
    bridge_peer_worker_event, build_peer_events_ws_url, cancel_worker_task,
    effective_run_binding_policy, poll_container_health, prepare_local_worker_workspace,
    record_worker_binding_resolved, resolve_effective_target_node_id,
    resolve_remote_agent_connection_id, resolve_remote_task_spec_binding, select_worker_executor,
    select_worker_executor_for_task, EphemeralContainerExecutor, LocalWorkerExecutor,
    PeerStreamBridgeState, RemoteHelixWorkerExecutor, RemotePeerOverride, SshRemoteWorkerExecutor,
    WorkerExecContext, WorkerExecOutcome, WorkerExecutor,
};

use super::{
    add_teamwork_note, apply_auto_generated_roles, apply_loop_role_overrides,
    build_team_generator_prompt_with_current, default_team_roles, dependency_would_cycle,
    emit_run_updated, emit_stats_updated,
    emit_task_updated, emit_workflow_gate_awaiting, emit_workflow_gate_resolved, find_role_config,
    get_team_preset,
    get_teamwork_run, get_teamwork_run_stats, get_teamwork_task, list_teamwork_notes,
    list_teamwork_tasks, normalize_max_retries, parse_generated_team_preset,
    parse_json_plan_with_roles_fallback, preserve_existing_role_bindings, upsert_teamwork_tasks,
    validate_task_dag, GenerateTeamPresetInput, GeneratedTeamPreset, ResolveWorkflowGateInput,
    ResolveWorkflowGateResult, StartTeamworkRunInput, TeamRoleConfig, TeamworkRun,
    TeamworkRunConfig, TeamworkSessionBinding, TeamworkTask, UpdateTeamworkRoleOverrides,
    UpsertTeamworkTaskInput, WorkflowGateActionOption, WorkflowGateArtifactPreview,
    WorkflowGateAvailableActions, WorkflowGatePayload, WorkflowGateSummaryPill,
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

/// Effective `onFail.routeTo` rework iteration cap for a Shell Check task.
/// Shared by the check runner (enforcement) and the auto-routing note so both
/// count iterations and caps identically.
fn check_route_to_max_iterations(task: &TeamworkTask, on_fail_max_iterations: Option<u32>) -> i64 {
    on_fail_max_iterations
        .map(|v| v as i64)
        .or(task.loop_max_iterations)
        .unwrap_or(1)
        .max(1)
}

/// Returns the effective routeTo rework cap when `reporting` is a Shell Check configured
/// with `onFail.routeTo`, or `None` for other rework reporters (e.g. agent `needs_rework`).
fn reporting_route_to_rework_cap(reporting: &TeamworkTask) -> Option<i64> {
    if reporting.node_kind != "check" {
        return None;
    }
    let node_cfg = parse_workflow_node_config(reporting.node_config_json.as_deref())?;
    let on_fail = node_cfg.on_fail.as_ref()?;
    let route_to = on_fail.route_to.as_deref()?.trim();
    if route_to.is_empty() {
        return None;
    }
    Some(check_route_to_max_iterations(
        reporting,
        on_fail.max_iterations,
    ))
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
    if reporting.node_kind == "loop"
        && matches!(
            reporting.status.as_str(),
            "awaiting_gate" | "failed" | "completed"
        )
    {
        return Ok(false);
    }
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
                // but never clear the target task itself (self-target retries keep rework state)
                // and never reset `loop_iteration` so Shell Check `onFail.maxIterations` caps
                // remain strictly enforced across rework cycles.
                let downstream = collect_downstream_keys(&target_task.task_key, &all_tasks);
                for dt in &all_tasks {
                    if dt.id != target_task.id
                        && (downstream.contains(&dt.task_key) || dt.id == reporting.id)
                    {
                        query(
                            "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, outputs_json = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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

                let (display_retry, display_max) = match reporting_route_to_rework_cap(&reporting) {
                    Some(cap) => (reporting.loop_iteration.max(1), cap),
                    None => (next_retry, target_task.max_retries),
                };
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
                        format_retry_cap(display_retry, display_max),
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
        if reporting.node_kind != "agent" {
            // Deterministic Shell Checks and non-agent nodes enforce their own routing/iteration
            // policy (e.g. `onFail.routeTo` + `onFail.maxIterations`) and remain cleanly `failed`.
            return Ok(false);
        }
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
/// Never modifies `awaiting_approval`, `awaiting_gate`, `completed`, `cancelled`, or `failed` runs,
/// leaves `awaiting_gate` tasks intact, and preserves `retry_count`, `loop_iteration`, and
/// `outputs_json` when resetting orphaned `in_progress` tasks.
pub async fn reconcile_interrupted_teamwork_runs(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<TeamworkReconcileSummary, String> {
    let candidates: Vec<TeamworkRun> = query_as(
        "SELECT * FROM teamwork_runs WHERE status IN ('planning', 'running', 'synthesizing', 'paused') AND status != 'awaiting_gate' AND remote_run_id IS NULL ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut summary = TeamworkReconcileSummary::default();
    let now = Utc::now();

    for run in candidates {
        if run.status == "awaiting_gate" {
            continue;
        }
        let tasks = list_teamwork_tasks(db, &run.id).await?;
        let all_pending_before_reset =
            !tasks.is_empty() && tasks.iter().all(|t| t.status == "pending");

        let mut reset_keys: Vec<String> = Vec::new();
        for task in &tasks {
            if task.status == "awaiting_gate" {
                continue;
            }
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

async fn resolve_session_project_id(db: &Db, session_id: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .flatten()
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
    if let Some(pid) = resolve_session_project_id(db, session_id).await {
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

/// Transition a run to a terminal status after attempting best-effort, idempotent cleanup
/// of its per-run integration worktree (see `cleanup_teamwork_run_integration_worktree`).
///
/// Cleanup runs BEFORE the terminal status is persisted/emitted so any observer that sees
/// `completed` / `failed` / `cancelled` (DB row, `teamwork:run_updated` event, webhook,
/// notification) can rely on cleanup having already settled: no stale "completed with
/// worktree still on disk" window. Cleanup errors never fail the status transition or run
/// completion, and safety skips (dirty/ahead/unpushed/active session/preference off) leave
/// the worktree and metadata untouched while still transitioning the run.
async fn set_terminal_run_status(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<&AcpSessionManager>,
    run_id: &str,
    status: &str,
    error: Option<String>,
) -> Result<TeamworkRun, String> {
    cleanup_teamwork_run_integration_worktree(db, sink, acp_manager, run_id).await;
    set_run_status(db, sink, run_id, status, error).await
}

/// Conditionally transition a non-terminal run to `awaiting_gate` ONLY while at least one
/// task in that run is still `awaiting_gate`. Prevents a racing `resolve_workflow_gate`
/// transition back to `running` from being overwritten by a stale `awaiting_gate` update.
async fn set_run_status_if_awaiting_gate(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
) -> Result<bool, String> {
    let now = Utc::now();
    let res = query(
        "UPDATE teamwork_runs
         SET status = 'awaiting_gate',
             error = NULL,
             started_at = COALESCE(started_at, ?),
             completed_at = NULL,
             updated_at = ?
         WHERE id = ?
           AND status NOT IN ('completed', 'failed', 'cancelled')
           AND EXISTS (
               SELECT 1 FROM teamwork_tasks
               WHERE run_id = ? AND status = 'awaiting_gate'
           )",
    )
    .bind(&now)
    .bind(&now)
    .bind(run_id)
    .bind(run_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Ok(false);
    }

    let run = get_teamwork_run(db, run_id).await?;
    emit_run_updated(sink, &run);
    Ok(true)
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
            agent_kind: None,
            agent_name: None,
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
            let declares_logical = role_declares_logical_agent(role);
            if role.agent_connection_id.is_none() && !declares_logical {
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

    // Remote-native team runs resolve role logical refs on the worker host; resolving
    // them against the coordinator here would fail for kinds/names only present there.
    let session_is_remote_native = match session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(node_id) => crate::worker_nodes::get_worker_node(db, node_id)
            .await
            .map(|node| super::remote_run::is_remote_native_worker_kind(&node.kind))
            .unwrap_or(false),
        None => false,
    };
    if !session_is_remote_native {
        resolve_teamwork_role_logical_bindings(db, &session, &mut roles).await?;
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
        binding_policy: None,
        binding_report: Vec::new(),
        binding_warnings: Vec::new(),
        project_id: None,
        working_dir: None,
    })
}

fn role_declares_logical_agent(role: &TeamRoleConfig) -> bool {
    role.agent_kind
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
        || role
            .agent_name
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
}

/// Resolves logical `agentKind` / `agentName` role refs against this host's
/// connections (and project default agent). Runs on whichever host executes the team
/// run: the coordinator for local runs, and the remote worker for remote-native runs.
/// Note: auto-DAG / remote-native team role refs remain single-reference and resolve
/// strictly (`BINDING_UNRESOLVED`); per-role layered fallback/audit is scoped to
/// workflow actors and `RemoteTaskSpec` binding layers.
pub async fn resolve_teamwork_role_logical_bindings(
    db: &Db,
    session: &Session,
    roles: &mut [TeamRoleConfig],
) -> Result<(), String> {
    if !roles.iter().any(role_declares_logical_agent) {
        return Ok(());
    }
    let ctx = AgentResolutionContext::load_for_project(
        db,
        session.project_id.as_deref(),
        session.agent_connection_id.as_deref(),
    )
    .await?;
    for role in roles.iter_mut() {
        if !role_declares_logical_agent(role) {
            continue;
        }
        match resolve_agent_ref_fields(
            role.agent_connection_id.as_deref(),
            role.agent_kind.as_deref(),
            role.agent_name.as_deref(),
            &ctx,
        ) {
            Ok(Some(resolved)) => {
                role.agent_connection_id = Some(resolved.agent.id.clone());
            }
            Ok(None) => {}
            Err(error) => {
                return Err(format!(
                    "BINDING_UNRESOLVED: {}: role '{}': {}",
                    error.code(WorkflowBindingPolicy::Strict),
                    role.role,
                    error.reason()
                ));
            }
        }
    }
    Ok(())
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

/// Ensure `session_id` uses `agent_id`, skipping the session reset when the
/// session already has that agent (trimmed, non-empty comparison).
async fn ensure_session_agent(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    agent_id: &str,
) {
    let agent_id = agent_id.trim();
    if agent_id.is_empty() {
        return;
    }
    let current_agent_id = service::get_session(db, session_id.to_string())
        .await
        .ok()
        .and_then(|session| session.agent_connection_id);
    if current_agent_id.as_deref().map(str::trim) == Some(agent_id) {
        return;
    }
    let _ = service::update_session_agent(
        db,
        acp_manager,
        session_id.to_string(),
        Some(agent_id.to_string()),
    )
    .await;
}

pub async fn apply_role_agent_and_config(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
    role_cfg: Option<&TeamRoleConfig>,
) {
    let Some(cfg) = role_cfg else {
        return;
    };
    if let Some(agent_id) = cfg.agent_connection_id.as_deref() {
        ensure_session_agent(db, acp_manager, session_id, agent_id).await;
    }
    if !cfg.config_options.is_empty() {
        if service::connect_acp_session(sink.cloned(), db, acp_manager, session_id.to_string())
            .await
            .is_ok()
        {
            for (config_id, value) in &cfg.config_options {
                if let Err(err) = service::set_session_config_option(
                    sink.cloned(),
                    db,
                    acp_manager,
                    session_id.to_string(),
                    config_id.clone(),
                    value.clone(),
                )
                .await
                {
                    eprintln!(
                        "[teamwork] failed to apply role config option '{}' for session {}: {}",
                        config_id, session_id, err
                    );
                }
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
                "planning"
                    | "awaiting_approval"
                    | "awaiting_gate"
                    | "running"
                    | "paused"
                    | "failed"
                    | "synthesizing"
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

    let run_config: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let parent_session = service::get_session(db, run.session_id.clone()).await?;
    let parent_project_id = parent_session
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let effective_project_id = parent_project_id
        .map(String::from)
        .or_else(|| clean_opt_owned(run_config.project_id.clone()));
    let project = match effective_project_id.as_deref() {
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
        .is_some_and(|s| !s.is_empty())
        || parent_project_id.is_none();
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

const WORKTREE_CLEANUP_MAX_ATTEMPTS: u32 = 4;
const WORKTREE_CLEANUP_BACKOFF_MS: [u64; 3] = [50, 150, 400];

#[cfg(any(test, debug_assertions))]
fn injected_worktree_cleanup_failures() -> &'static StdMutex<HashMap<String, usize>> {
    static INJECTED: std::sync::LazyLock<StdMutex<HashMap<String, usize>>> =
        std::sync::LazyLock::new(|| StdMutex::new(HashMap::new()));
    &INJECTED
}

/// Test seam: make the next `count` worktree removal attempts for `path` fail with a
/// simulated Windows sharing violation (`os error 32`). Pass `count = 0` to clear.
#[cfg(any(test, debug_assertions))]
#[doc(hidden)]
pub fn inject_worktree_cleanup_failure_for_path(path: &str, count: usize) {
    let mut map = injected_worktree_cleanup_failures()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if count == 0 {
        map.remove(path.trim());
    } else {
        map.insert(path.trim().to_string(), count);
    }
}

#[cfg(any(test, debug_assertions))]
fn maybe_injected_worktree_cleanup_failure(path: &str) -> Option<String> {
    let mut map = injected_worktree_cleanup_failures()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let remaining = map.get_mut(path.trim())?;
    if *remaining == 0 {
        map.remove(path.trim());
        return None;
    }
    *remaining -= 1;
    Some("Failed to remove worktree directory: os error 32 (sharing violation)".to_string())
}

#[cfg(not(any(test, debug_assertions)))]
fn maybe_injected_worktree_cleanup_failure(_path: &str) -> Option<String> {
    None
}

fn is_retryable_worktree_removal_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    [
        "os error 32",
        "sharing violation",
        "being used by another process",
        "used by another process",
        "os error 5",
        "access is denied",
        "permission denied",
        "directory not empty",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

async fn cleanup_worktree_with_retry(
    repo_dir: &str,
    worktree_path: &str,
    branch: Option<&str>,
) -> Result<crate::worktree::SafeWorktreeCleanupOutcome, String> {
    for attempt in 0..WORKTREE_CLEANUP_MAX_ATTEMPTS {
        let attempt_err = if let Some(injected) =
            maybe_injected_worktree_cleanup_failure(worktree_path)
        {
            Some(injected)
        } else {
            let repo = repo_dir.to_string();
            let wt = worktree_path.to_string();
            let br = branch.map(str::to_string);
            let result = tokio::task::spawn_blocking(move || {
                crate::worktree::cleanup_worktree_if_safe(&repo, &wt, br.as_deref(), true, true)
            })
            .await;
            match result {
                Ok(Ok(outcome)) => return Ok(outcome),
                Ok(Err(err)) => Some(err),
                Err(err) => return Err(format!("worktree cleanup task failed: {}", err)),
            }
        };
        let Some(err) = attempt_err else {
            continue;
        };
        if !is_retryable_worktree_removal_error(&err) {
            return Err(err);
        }
        let next_attempt = attempt + 1;
        if next_attempt >= WORKTREE_CLEANUP_MAX_ATTEMPTS {
            return Err(err);
        }
        eprintln!(
            "[helix] Warning: worktree cleanup attempt {}/{} failed for '{}': {}; retrying after {}ms",
            next_attempt,
            WORKTREE_CLEANUP_MAX_ATTEMPTS,
            worktree_path,
            err,
            WORKTREE_CLEANUP_BACKOFF_MS[attempt as usize]
        );
        tokio::time::sleep(Duration::from_millis(
            WORKTREE_CLEANUP_BACKOFF_MS[attempt as usize],
        ))
        .await;
    }
    Err("worktree cleanup exhausted retries".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorktreeCleanupPrecheck {
    Eligible,
    Missing,
    Ineligible,
    NoRepo,
}

fn worktree_cleanup_precheck_sync(
    repo_dir: Option<&str>,
    worktree_path: &str,
    branch: Option<&str>,
) -> WorktreeCleanupPrecheck {
    let wt = worktree_path.trim();
    if wt.is_empty() {
        return WorktreeCleanupPrecheck::Ineligible;
    }
    if !Path::new(wt).exists() {
        return WorktreeCleanupPrecheck::Missing;
    }
    let Some(repo) = repo_dir.map(str::trim).filter(|s| !s.is_empty()) else {
        return WorktreeCleanupPrecheck::NoRepo;
    };
    if worktree_paths_match(repo, wt) {
        return WorktreeCleanupPrecheck::Ineligible;
    }
    if !crate::worktree::is_worktree_clean(wt) {
        return WorktreeCleanupPrecheck::Ineligible;
    }
    if let Some(br) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        if !crate::worktree::is_branch_merged_into_target(repo, br) {
            return WorktreeCleanupPrecheck::Ineligible;
        }
        if crate::worktree::has_unpushed_commits(repo, br) {
            return WorktreeCleanupPrecheck::Ineligible;
        }
    }
    WorktreeCleanupPrecheck::Eligible
}

async fn worktree_cleanup_precheck(
    repo_dir: Option<&str>,
    worktree_path: &str,
    branch: Option<&str>,
) -> WorktreeCleanupPrecheck {
    let repo = repo_dir.map(str::to_string);
    let wt = worktree_path.to_string();
    let br = branch.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        worktree_cleanup_precheck_sync(repo.as_deref(), &wt, br.as_deref())
    })
    .await
    .unwrap_or(WorktreeCleanupPrecheck::Ineligible)
}

/// Closes idle cached ACP clients (and PTYs) whose session references `worktree_path`
/// via its configured worktree, cached working directory, or working-dir override.
/// Active turns/workstreams must be checked by the caller before calling this.
async fn evict_sessions_referencing_worktree(
    db: &Db,
    acp_manager: &AcpSessionManager,
    worktree_path: &str,
) {
    let session_ids =
        service::session_ids_referencing_worktree(db, Some(acp_manager), worktree_path).await;
    for sid in session_ids {
        if let Some(cached) = acp_manager.sessions.lock().await.remove(&sid) {
            let _ = cached.client.close().await;
        }
        acp_manager.pty_manager.close_for_session(&sid);
    }
    let mut overrides = acp_manager.session_working_dir_overrides.lock().await;
    overrides.retain(|_, dir| {
        !service::normalized_path_is_same_or_inside(dir, worktree_path)
    });
}

#[derive(Debug, Clone)]
struct TaskWorktreeCleanupTarget {
    worker_session_id: Option<String>,
    worktree_path: String,
    branch: Option<String>,
    repo_dir: Option<String>,
}

enum IntegrationCleanupDisposition {
    Done,
    Deferred {
        worktree_path: String,
        reason: String,
    },
}

fn worktree_paths_match(a: &str, b: &str) -> bool {
    let a = a.trim();
    let b = b.trim();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

/// Best-effort, idempotent cleanup of a run's per-run integration worktree once the run
/// reaches a terminal status (`completed`, `cancelled`, or `failed`).
///
/// Safety rules mirror session dismissal / auto-cleanup:
/// - Gated by the `autoCleanupMergedWorktrees` UI preference.
/// - Skips remote-native runs (`remote_run_id` set), runs without an integration worktree,
///   and any worktree with an active session (active turn or in-flight workstream) on it.
/// - Calls `cleanup_worktree_if_safe(..., require_merged = true, delete_merged_branch = true)`:
///   only clean worktrees whose branch is merged into the repo base with no ahead/unpushed
///   commits are removed. Dirty or commits-ahead worktrees and their branches are preserved
///   for inspection / PR.
/// - On `Removed` / `NotFound`: clears `teamwork_runs.integration_worktree_path` (and
///   `integration_branch` when the branch was deleted), and clears the host session's
///   `worktree_path` / `worktree_branch` when they match the removed integration worktree /
///   branch (releasing its cached ACP client if bound to that worktree). A host session with
///   a different worktree is never modified.
/// - Failed runs follow the same safe rule: empty clean worktrees are cleaned; anything with
///   uncommitted or unmerged work stays for inspection.
/// - Never returns an error: failures are logged and cleanup is retried on the next terminal
///   transition / dismissal / manual Worktree Storage GC.
pub async fn cleanup_teamwork_run_integration_worktree(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<&AcpSessionManager>,
    run_id: &str,
) {
    let disposition =
        cleanup_teamwork_run_integration_worktree_inner(db, sink, acp_manager, run_id).await;
    match disposition {
        IntegrationCleanupDisposition::Done => {
            if let Some(mgr) = acp_manager {
                mgr.deferred_worktree_cleanups.lock().await.remove(run_id);
            }
        }
        IntegrationCleanupDisposition::Deferred {
            worktree_path,
            reason,
        } => {
            if let Some(mgr) = acp_manager {
                let should_log = {
                    let mut map = mgr.deferred_worktree_cleanups.lock().await;
                    let changed = map
                        .get(run_id)
                        .map(|prev| {
                            prev.reason != reason || prev.worktree_path != worktree_path
                        })
                        .unwrap_or(true);
                    map.insert(
                        run_id.to_string(),
                        crate::service::DeferredWorktreeCleanup {
                            run_id: run_id.to_string(),
                            worktree_path: worktree_path.clone(),
                            reason: reason.clone(),
                            db: db.clone(),
                            sink: sink.cloned(),
                        },
                    );
                    changed
                };
                if should_log {
                    eprintln!(
                        "[helix] Deferred worktree cleanup for teamwork run {} (path '{}'): {}",
                        run_id, worktree_path, reason
                    );
                }
            } else {
                eprintln!(
                    "[helix] Deferred worktree cleanup for teamwork run {} (path '{}'): {}",
                    run_id, worktree_path, reason
                );
            }
        }
    }
}

async fn cleanup_teamwork_run_integration_worktree_inner(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<&AcpSessionManager>,
    run_id: &str,
) -> IntegrationCleanupDisposition {
    let run = match get_teamwork_run(db, run_id).await {
        Ok(run) => run,
        Err(err) => {
            eprintln!(
                "[helix] Warning: failed to load teamwork run {} for integration worktree cleanup: {}",
                run_id, err
            );
            return IntegrationCleanupDisposition::Done;
        }
    };
    if run.remote_run_id.is_some() {
        return IntegrationCleanupDisposition::Done;
    }
    if !crate::ui_preferences::get_ui_settings(db)
        .await
        .auto_cleanup_merged_worktrees
    {
        return IntegrationCleanupDisposition::Done;
    }

    let host_session = service::get_session(db, run.session_id.clone()).await.ok();
    let integration_wt = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let integration_branch = run
        .integration_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let mut repo_dir: Option<String> = None;
    if let Some(pid) = host_session
        .as_ref()
        .and_then(|s| s.project_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(proj) = service::get_project(db, pid.to_string()).await {
            if !proj.working_dir.trim().is_empty()
                && std::path::Path::new(proj.working_dir.trim()).exists()
            {
                repo_dir = Some(proj.working_dir);
            }
        }
    }
    if repo_dir.is_none() {
        if let Some(wt) = integration_wt.as_deref() {
            repo_dir = crate::worktree::resolve_main_repo_root_from_worktree(wt);
        }
    }

    let task_discovery_dir = integration_wt
        .as_deref()
        .filter(|p| Path::new(p).exists())
        .map(ToString::to_string)
        .or_else(|| repo_dir.clone());
    let mut task_targets: Vec<TaskWorktreeCleanupTarget> = Vec::new();
    if let Ok(tasks) = list_teamwork_tasks(db, run_id).await {
        for task in tasks {
            let Some(branch) = task
                .worktree_branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            else {
                continue;
            };
            let mut task_wt = resolve_task_session_worktree_path(db, &task).await;
            if task_wt.is_none() {
                if let Some(dir) = task_discovery_dir.as_deref() {
                    let dir = dir.to_string();
                    let br = branch.clone();
                    task_wt = tokio::task::spawn_blocking(move || {
                        find_worktree_path_for_branch(&dir, &br)
                    })
                    .await
                    .ok()
                    .flatten();
                }
            }
            let Some(task_wt) = task_wt else {
                continue;
            };
            let task_repo_dir = if let Some(int_wt) = integration_wt.as_deref() {
                if Path::new(int_wt).exists() {
                    Some(int_wt.to_string())
                } else {
                    repo_dir.clone()
                }
            } else {
                repo_dir
                    .clone()
                    .or_else(|| crate::worktree::resolve_main_repo_root_from_worktree(&task_wt))
            };
            task_targets.push(TaskWorktreeCleanupTarget {
                worker_session_id: task.worker_session_id,
                worktree_path: task_wt,
                branch: Some(branch),
                repo_dir: task_repo_dir,
            });
        }
    }

    let integration_precheck = if let Some(wt) = integration_wt.as_deref() {
        worktree_cleanup_precheck(repo_dir.as_deref(), wt, integration_branch.as_deref()).await
    } else {
        WorktreeCleanupPrecheck::Ineligible
    };

    let mut deferred: Option<(String, String)> = None;
    let mut attempt_integration = false;
    if let Some(wt) = integration_wt.as_deref() {
        match integration_precheck {
            WorktreeCleanupPrecheck::Eligible | WorktreeCleanupPrecheck::Missing => {
                if service::has_active_session_in_worktree(db, acp_manager, wt).await {
                    return IntegrationCleanupDisposition::Deferred {
                        worktree_path: wt.to_string(),
                        reason: format!(
                            "active session is still using integration worktree '{}'",
                            wt
                        ),
                    };
                }
                attempt_integration = true;
            }
            WorktreeCleanupPrecheck::NoRepo => {
                deferred = Some((
                    wt.to_string(),
                    format!(
                        "could not resolve repository for integration worktree '{}' of teamwork run {}; leaving worktree untouched",
                        wt, run.id
                    ),
                ));
            }
            WorktreeCleanupPrecheck::Ineligible => {}
        }
    }

    let mut task_clean_plan: Vec<TaskWorktreeCleanupTarget> = Vec::new();
    for target in task_targets {
        let pre = worktree_cleanup_precheck(
            target.repo_dir.as_deref(),
            &target.worktree_path,
            target.branch.as_deref(),
        )
        .await;
        match pre {
            WorktreeCleanupPrecheck::Eligible | WorktreeCleanupPrecheck::Missing => {
                if service::has_active_session_in_worktree(
                    db,
                    acp_manager,
                    &target.worktree_path,
                )
                .await
                {
                    return IntegrationCleanupDisposition::Deferred {
                        worktree_path: target.worktree_path.clone(),
                        reason: format!(
                            "active session is still using task worktree '{}'",
                            target.worktree_path
                        ),
                    };
                }
                task_clean_plan.push(target);
            }
            WorktreeCleanupPrecheck::NoRepo => {
                if deferred.is_none() {
                    deferred = Some((
                        target.worktree_path.clone(),
                        format!(
                            "could not resolve repository for task worktree '{}' of teamwork run {}; leaving worktree untouched",
                            target.worktree_path, run.id
                        ),
                    ));
                }
            }
            WorktreeCleanupPrecheck::Ineligible => {}
        }
    }

    // Release idle cached ACP clients / PTYs whose cwd references these worktrees
    // BEFORE attempting directory removal (Windows keeps the directory locked while a
    // live child still holds it as its working directory).
    if let Some(mgr) = acp_manager {
        for target in &task_clean_plan {
            evict_sessions_referencing_worktree(db, mgr, &target.worktree_path).await;
        }
        if attempt_integration {
            if let Some(wt) = integration_wt.as_deref() {
                evict_sessions_referencing_worktree(db, mgr, wt).await;
            }
        }
    }

    for target in task_clean_plan {
        let outcome_res = if let Some(repo) = target.repo_dir.as_deref() {
            cleanup_worktree_with_retry(
                repo,
                &target.worktree_path,
                target.branch.as_deref(),
            )
            .await
        } else if !Path::new(&target.worktree_path).exists() {
            Ok(crate::worktree::SafeWorktreeCleanupOutcome::NotFound {
                branch_deleted: false,
            })
        } else {
            Err("could not resolve repository".to_string())
        };
        match outcome_res {
            Ok(
                crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. },
            ) => {
                if let Some(wsid) = target.worker_session_id.as_deref() {
                    let _ = crate::worktree::prune_checkpoints_for_sessions(
                        db,
                        &[wsid.to_string()],
                    )
                    .await;
                    let session_wt_matches = service::get_session(db, wsid.to_string())
                        .await
                        .ok()
                        .and_then(|sess| sess.worktree_path)
                        .is_some_and(|p| {
                            service::normalize_worktree_path_for_compare(&p)
                                == service::normalize_worktree_path_for_compare(
                                    &target.worktree_path,
                                )
                        });
                    if session_wt_matches {
                        let now = Utc::now();
                        let _ = query(
                            "UPDATE sessions SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&now)
                        .bind(wsid)
                        .execute(db)
                        .await;
                    }
                }
            }
            Ok(_skipped) => {}
            Err(err) => {
                if deferred.is_none() {
                    deferred = Some((
                        target.worktree_path.clone(),
                        format!(
                            "failed to clean task worktree '{}' for teamwork run {}: {}",
                            target.worktree_path, run.id, err
                        ),
                    ));
                }
            }
        }
    }

    if attempt_integration {
        if let Some(wt_path) = integration_wt.as_deref() {
            let outcome_res = if let Some(repo) = repo_dir.as_deref() {
                cleanup_worktree_with_retry(
                    repo,
                    wt_path,
                    integration_branch.as_deref(),
                )
                .await
            } else if !Path::new(wt_path).exists() {
                Ok(crate::worktree::SafeWorktreeCleanupOutcome::NotFound {
                    branch_deleted: false,
                })
            } else {
                Err("could not resolve repository".to_string())
            };
            match outcome_res {
                Ok(outcome) => {
                    let (removed_or_missing, branch_deleted) = match outcome {
                        crate::worktree::SafeWorktreeCleanupOutcome::Removed { branch_deleted }
                        | crate::worktree::SafeWorktreeCleanupOutcome::NotFound {
                            branch_deleted,
                        } => (true, branch_deleted),
                        _ => (false, false),
                    };
                    if removed_or_missing {
                        let now = Utc::now();
                        let update_run = if branch_deleted {
                            query(
                                "UPDATE teamwork_runs SET integration_worktree_path = NULL, integration_branch = NULL, updated_at = ? WHERE id = ?",
                            )
                            .bind(&now)
                            .bind(&run.id)
                            .execute(db)
                            .await
                        } else {
                            query(
                                "UPDATE teamwork_runs SET integration_worktree_path = NULL, updated_at = ? WHERE id = ?",
                            )
                            .bind(&now)
                            .bind(&run.id)
                            .execute(db)
                            .await
                        };
                        if let Err(err) = update_run {
                            eprintln!(
                                "[helix] Warning: failed to clear integration worktree metadata for teamwork run {}: {}",
                                run.id, err
                            );
                        }
                        if let Ok(updated_run) = get_teamwork_run(db, &run.id).await {
                            emit_run_updated(sink, &updated_run);
                        }

                        if let Some(session) = host_session {
                            let session_path_matches = session
                                .worktree_path
                                .as_deref()
                                .is_some_and(|p| worktree_paths_match(p, wt_path));
                            if session_path_matches {
                                let session_branch_matches =
                                    integration_branch.as_deref().is_some_and(|br| {
                                        session
                                            .worktree_branch
                                            .as_deref()
                                            .map(str::trim)
                                            .is_some_and(|sb| !sb.is_empty() && sb == br)
                                    });
                                if let Some(mgr) = acp_manager {
                                    if let Some(stale) =
                                        mgr.sessions.lock().await.remove(&session.id)
                                    {
                                        let _ = stale.client.close().await;
                                    }
                                    mgr.pty_manager.close_for_session(&session.id);
                                }
                                let update_session = if session_branch_matches {
                                    query(
                                        "UPDATE sessions SET worktree_path = NULL, worktree_branch = NULL, acp_session_id = NULL, updated_at = ? WHERE id = ?",
                                    )
                                    .bind(&now)
                                    .bind(&session.id)
                                    .execute(db)
                                    .await
                                } else {
                                    query(
                                        "UPDATE sessions SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? WHERE id = ?",
                                    )
                                    .bind(&now)
                                    .bind(&session.id)
                                    .execute(db)
                                    .await
                                };
                                if let Err(err) = update_session {
                                    eprintln!(
                                        "[helix] Warning: failed to clear host session worktree metadata for session {} (run {}): {}",
                                        session.id, run.id, err
                                    );
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    if deferred.is_none() {
                        deferred = Some((
                            wt_path.to_string(),
                            format!(
                                "failed to clean integration worktree '{}' for teamwork run {}: {}",
                                wt_path, run.id, err
                            ),
                        ));
                    }
                }
            }
        }
    }

    if let Some((worktree_path, reason)) = deferred {
        return IntegrationCleanupDisposition::Deferred {
            worktree_path,
            reason,
        };
    }
    IntegrationCleanupDisposition::Done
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
                            let _ = set_terminal_run_status(
                                &db_bg,
                                sink_bg.as_ref(),
                                Some(acp_bg.as_ref()),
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

const PLANNER_FAILURE_EXCERPT_MAX_CHARS: usize = 300;

/// Collapse whitespace/control characters to a single line and scrub common token-shaped
/// secrets before embedding planner output in run errors/notes.
fn sanitize_planner_failure_excerpt(raw: &str) -> Option<String> {
    let mut single_line = String::with_capacity(raw.len());
    let mut last_was_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !single_line.is_empty() && !last_was_space {
                single_line.push(' ');
                last_was_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        single_line.push(ch);
        last_was_space = false;
    }
    let mut scrubbed = String::with_capacity(single_line.len());
    let mut redact_next = false;
    for token in single_line.trim().split_whitespace() {
        if !scrubbed.is_empty() {
            scrubbed.push(' ');
        }
        let lower = token.to_ascii_lowercase();
        let looks_like_secret = redact_next
            || lower.starts_with("sk-")
            || lower.starts_with("sk_")
            || lower.starts_with("ghp_")
            || lower.starts_with("gho_")
            || lower.starts_with("github_pat_")
            || lower.starts_with("xoxb-")
            || lower.starts_with("xoxp-")
            || lower.starts_with("akia");
        if looks_like_secret {
            scrubbed.push_str("[REDACTED]");
        } else {
            scrubbed.push_str(token);
        }
        redact_next = lower == "bearer" || lower.ends_with(":bearer");
    }
    let trimmed = scrubbed.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut chars = trimmed.chars();
    let mut out: String = chars
        .by_ref()
        .take(PLANNER_FAILURE_EXCERPT_MAX_CHARS)
        .collect();
    if chars.next().is_some() {
        out.push('…');
    }
    Some(out)
}

fn format_planner_failure_message(
    base_message: &str,
    planner_agent_name: Option<&str>,
    planner_model: Option<&str>,
    excerpt: Option<&str>,
) -> String {
    let base = base_message.trim();
    let Some(excerpt) = excerpt.map(str::trim).filter(|s| !s.is_empty()) else {
        return base.to_string();
    };
    let agent_name = planner_agent_name.map(str::trim).filter(|s| !s.is_empty());
    let model = planner_model.map(str::trim).filter(|s| !s.is_empty());
    let subject = match (agent_name, model) {
        (Some(name), Some(model)) => format!("planner agent '{}' ({})", name, model),
        (Some(name), None) => format!("planner agent '{}'", name),
        (None, Some(model)) => format!("planner (model '{}')", model),
        (None, None) => "planner".to_string(),
    };
    let base = if base.ends_with('.') || base.ends_with('!') || base.ends_with('?') {
        base.to_string()
    } else {
        format!("{}.", base)
    };
    format!("{} {} reported: \"{}\"", base, sentence_start(&subject), excerpt)
}

fn sentence_start(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

/// Build an enriched failure message for the planner phase, preserving the generic lead phrase
/// while attaching the planner agent identity and a bounded excerpt of the underlying error.
pub async fn build_planner_failure_message(
    db: &Db,
    acp_manager: &AcpSessionManager,
    run_id: &str,
    session_id: &str,
    base_message: &str,
    explicit_cause: Option<&str>,
) -> String {
    let session = service::get_session(db, session_id.to_string()).await.ok();
    let run = get_teamwork_run(db, run_id).await.ok();
    let cfg: TeamworkRunConfig = run
        .as_ref()
        .and_then(|r| serde_json::from_str::<TeamworkRunConfig>(&r.config_json).ok())
        .unwrap_or_default();
    let planner_role = cfg.roles.iter().find(|r| r.role == "planner");

    let since = run.as_ref().map(|r| r.started_at.unwrap_or(r.created_at));
    let last_assistant = match service::list_messages_for_session(db, session_id.to_string()).await {
        Ok(msgs) => msgs
            .into_iter()
            .rev()
            .find(|m| {
                m.role.eq_ignore_ascii_case("assistant")
                    && !m.content.trim().is_empty()
                    && since.map(|t| m.created_at >= t).unwrap_or(true)
            })
            .map(|m| m.content),
        Err(_) => None,
    };

    let raw_cause = explicit_cause
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            last_assistant
                .map(|c| c.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            session
                .as_ref()
                .and_then(|s| s.completion_error.clone())
                .map(|c| c.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let agent_id = session
        .as_ref()
        .and_then(|s| s.agent_connection_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| planner_role.and_then(|r| r.agent_connection_id.clone()));

    let (agent_name, agent_secrets) = match agent_id.as_deref() {
        Some(aid) => match service::get_agent_connection(db, aid.to_string()).await {
            Ok(agent) => {
                let secrets = match serde_json::from_str::<Value>(&agent.config) {
                    Ok(config_val) => acp_manager
                        .secret_store
                        .resolve_json_strings(db, &config_val)
                        .await
                        .map(|(_, values)| values)
                        .unwrap_or_default(),
                    Err(_) => Vec::new(),
                };
                (Some(agent.name), secrets)
            }
            Err(_) => (None, Vec::new()),
        },
        None => (None, Vec::new()),
    };

    let session_model = session.as_ref().and_then(|s| {
        s.resolved_model
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .or_else(|| {
                s.active_model
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
            })
            .map(ToString::to_string)
    });
    let model = session_model.or_else(|| {
        planner_role
            .and_then(|r| r.config_options.get("model"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });

    let excerpt = raw_cause.and_then(|raw| {
        let redacted = crate::secrets::redact_secrets(&raw, &agent_secrets);
        sanitize_planner_failure_excerpt(&redacted)
    });

    format_planner_failure_message(
        base_message,
        agent_name.as_deref(),
        model.as_deref(),
        excerpt.as_deref(),
    )
}

/// Persist a planner failure across run status, board notes, and Captain notifications.
pub async fn record_teamwork_planning_failure(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &Arc<AcpSessionManager>,
    run_id: &str,
    session_id: &str,
    message: &str,
) {
    let _ = set_terminal_run_status(
        db,
        sink,
        Some(acp_manager.as_ref()),
        run_id,
        "failed",
        Some(message.to_string()),
    )
    .await;
    let _ = add_teamwork_note(
        db,
        sink,
        run_id.to_string(),
        None,
        "system".to_string(),
        "Orchestrator".to_string(),
        "status".to_string(),
        message.to_string(),
    )
    .await;
    crate::captain::notify_captain_teamwork_run_event(
        db,
        acp_manager,
        sink,
        session_id,
        run_id,
        "failed",
        Some(message.to_string()),
    )
    .await;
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
    let planner_role = find_role_config(&cfg.roles, "planner");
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
            let err_msg = build_planner_failure_message(
                &db,
                &acp_manager,
                &run_id,
                &session_id,
                "Teamwork planning failed.",
                Some(err.as_str()),
            )
            .await;
            record_teamwork_planning_failure(
                &db,
                sink.as_ref(),
                &acp_manager,
                &run_id,
                &session_id,
                &err_msg,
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
        let err_msg = build_planner_failure_message(
            &db,
            &acp_manager,
            &run_id,
            &session_id,
            "Planner did not produce any tasks on the teamwork board.",
            None,
        )
        .await;
        record_teamwork_planning_failure(
            &db,
            sink.as_ref(),
            &acp_manager,
            &run_id,
            &session_id,
            &err_msg,
        )
        .await;
        release_active_run(&acp_manager, &run_id, &run_notify).await;
        acp_manager
            .workstream_governor
            .trigger_drain(sink, db, Arc::clone(&acp_manager));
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
                        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, loop_iteration = 0, remote_task_id = NULL, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(&now)
                    .bind(&task.id)
                    .execute(&db)
                    .await
                } else {
                    query(
                        "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, loop_iteration = 0, remote_task_id = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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

// ---------------------------------------------------------------------------
// Deterministic Shell Check execution & zero-dependency pattern matching
// ---------------------------------------------------------------------------

pub const DEFAULT_CHECK_TIMEOUT_SECONDS: u64 = 300;
const MAX_CHECK_STREAM_CAPTURE_BYTES: usize = 256 * 1024;
const MAX_CHECK_TAIL_BYTES: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellCheckExecResult {
    pub exit_code: Option<i32>,
    pub stdout_full: String,
    pub stderr_full: String,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub duration_ms: u64,
    pub timed_out: bool,
    pub spawn_error: Option<String>,
}

fn capture_tail_utf8(raw: &str, max_bytes: usize) -> String {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    let mut start = trimmed.len().saturating_sub(max_bytes);
    while start < trimmed.len() && !trimmed.is_char_boundary(start) {
        start += 1;
    }
    format!("… (truncated)\n{}", &trimmed[start..])
}

async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> Vec<u8> {
    let mut buf: VecDeque<u8> = VecDeque::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if n >= max_bytes {
                    buf.clear();
                    buf.extend(&chunk[n - max_bytes..n]);
                } else {
                    let overflow = buf.len().saturating_add(n).saturating_sub(max_bytes);
                    if overflow > 0 {
                        buf.drain(..overflow);
                    }
                    buf.extend(&chunk[..n]);
                }
            }
            Err(_) => break,
        }
    }
    buf.into_iter().collect()
}

#[cfg(target_os = "windows")]
fn terminate_shell_check_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(unix)]
fn terminate_shell_check_process_tree(pid: u32) {
    const SIGKILL: i32 = 9;
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            // Negative PGID kills the entire process group created via `process_group(0)`.
            unsafe {
                kill(-pgid, SIGKILL);
            }
        }
    }
}

#[cfg(not(any(target_os = "windows", unix)))]
fn terminate_shell_check_process_tree(_pid: u32) {}

/// RAII guard that tears down the full shell check process tree and pipe reader tasks if the
/// `run_shell_check_command` future is dropped/aborted (e.g. via `cancel_teamwork_run` or
/// `retry_teamwork_task`) before the child exits cleanly.
struct ShellCheckProcessGuard {
    pid: Option<u32>,
    #[cfg(target_os = "windows")]
    job: Option<crate::acp::transports::win_job::WindowsJobObject>,
    stdout_abort: Option<tokio::task::AbortHandle>,
    stderr_abort: Option<tokio::task::AbortHandle>,
}

impl ShellCheckProcessGuard {
    fn new(pid: Option<u32>) -> Self {
        Self {
            pid,
            #[cfg(target_os = "windows")]
            job: None,
            stdout_abort: None,
            stderr_abort: None,
        }
    }

    #[cfg(target_os = "windows")]
    fn attach_job(&mut self, job: Option<crate::acp::transports::win_job::WindowsJobObject>) {
        self.job = job;
    }

    fn attach_stream_aborts(
        &mut self,
        stdout_abort: tokio::task::AbortHandle,
        stderr_abort: tokio::task::AbortHandle,
    ) {
        self.stdout_abort = Some(stdout_abort);
        self.stderr_abort = Some(stderr_abort);
    }

    /// Terminates the shell process and every descendant it spawned.
    fn terminate_tree(&mut self) {
        #[cfg(target_os = "windows")]
        {
            if let Some(job) = self.job.take() {
                // `TerminateJobObject` kills every process assigned to the job, including
                // grandchildren created around the same instant, and dropping the handle
                // also triggers `KILL_ON_JOB_CLOSE` as a backstop. The snapshot-based
                // `taskkill /T` fallback can miss a child spawned between snapshot and kill.
                job.terminate();
                drop(job);
                self.pid = None;
                return;
            }
        }
        if let Some(pid) = self.pid.take() {
            terminate_shell_check_process_tree(pid);
        }
    }

    /// Clean-exit path: the direct shell process already exited, so kill any lingering
    /// background descendants (Windows job close / Unix process-group kill) to prevent
    /// orphan leaks and pipe handles held open past the check.
    fn disarm(&mut self) {
        self.terminate_tree();
        self.stdout_abort = None;
        self.stderr_abort = None;
    }
}

impl Drop for ShellCheckProcessGuard {
    fn drop(&mut self) {
        self.terminate_tree();
        if let Some(handle) = self.stdout_abort.take() {
            handle.abort();
        }
        if let Some(handle) = self.stderr_abort.take() {
            handle.abort();
        }
    }
}

/// Executes a Deterministic Shell Check command natively via the platform shell
/// (`powershell.exe -NoProfile -NonInteractive -Command` with `CREATE_NO_WINDOW` on Windows,
/// `sh -c` on Unix) with a strict timeout, full process-tree cleanup on timeout, abort, or
/// exit, and bounded stdout/stderr capture.
pub async fn run_shell_check_command(
    command: &str,
    cwd: Option<&str>,
    timeout_secs: u64,
) -> ShellCheckExecResult {
    let effective_timeout = timeout_secs.max(1);
    let started = Instant::now();

    #[cfg(target_os = "windows")]
    let mut cmd = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", command]);
        #[cfg(unix)]
        c.process_group(0);
        c
    };

    if let Some(enriched_path) = crate::acp::transports::enriched_process_path(None) {
        cmd.env("PATH", enriched_path);
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("Failed to launch shell check process: {}", err);
            return ShellCheckExecResult {
                exit_code: None,
                stdout_full: String::new(),
                stderr_full: msg.clone(),
                stdout_tail: String::new(),
                stderr_tail: capture_tail_utf8(&msg, MAX_CHECK_TAIL_BYTES),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: false,
                spawn_error: Some(msg),
            };
        }
    };

    // IMPORTANT: `proc_guard` MUST be declared after `child` so Rust drops `proc_guard` BEFORE
    // `child` on future cancellation/abort, terminating descendant processes (Windows Job
    // Object, or Unix `-pgid` / `taskkill /T` fallback) while the parent shell PID is alive.
    let mut proc_guard = ShellCheckProcessGuard::new(child.id());
    // Attach the shell process to a Job Object immediately after spawn so the whole
    // descendant tree can be terminated atomically (children inherit job membership).
    #[cfg(target_os = "windows")]
    proc_guard.attach_job(child.raw_handle().and_then(|handle| {
        crate::acp::transports::win_job::WindowsJobObject::attach_to_process(handle)
    }));

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(out) => read_bounded_stream(out, MAX_CHECK_STREAM_CAPTURE_BYTES).await,
            None => Vec::new(),
        }
    });
    let stderr_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(err) => read_bounded_stream(err, MAX_CHECK_STREAM_CAPTURE_BYTES).await,
            None => Vec::new(),
        }
    });
    proc_guard.attach_stream_aborts(stdout_task.abort_handle(), stderr_task.abort_handle());

    match tokio::time::timeout(Duration::from_secs(effective_timeout), child.wait()).await {
        Ok(Ok(status)) => {
            proc_guard.disarm();
            let raw_stdout = stdout_task.await.unwrap_or_default();
            let raw_stderr = stderr_task.await.unwrap_or_default();
            let stdout_full = String::from_utf8_lossy(&raw_stdout).to_string();
            let stderr_full = String::from_utf8_lossy(&raw_stderr).to_string();
            let stdout_tail = capture_tail_utf8(&stdout_full, MAX_CHECK_TAIL_BYTES);
            let stderr_tail = capture_tail_utf8(&stderr_full, MAX_CHECK_TAIL_BYTES);
            ShellCheckExecResult {
                exit_code: status.code(),
                stdout_full,
                stderr_full,
                stdout_tail,
                stderr_tail,
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: false,
                spawn_error: None,
            }
        }
        Ok(Err(err)) => {
            proc_guard.terminate_tree();
            proc_guard.disarm();
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            stdout_task.abort();
            stderr_task.abort();
            let msg = format!("Shell check I/O error: {}", err);
            ShellCheckExecResult {
                exit_code: None,
                stdout_full: String::new(),
                stderr_full: msg.clone(),
                stdout_tail: String::new(),
                stderr_tail: capture_tail_utf8(&msg, MAX_CHECK_TAIL_BYTES),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: false,
                spawn_error: Some(msg),
            }
        }
        Err(_) => {
            proc_guard.terminate_tree();
            proc_guard.disarm();
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            stdout_task.abort();
            stderr_task.abort();
            let msg = format!("Shell Check timed out after {}s", effective_timeout);
            ShellCheckExecResult {
                exit_code: None,
                stdout_full: String::new(),
                stderr_full: msg.clone(),
                stdout_tail: String::new(),
                stderr_tail: capture_tail_utf8(&msg, MAX_CHECK_TAIL_BYTES),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: true,
                spawn_error: None,
            }
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct SimpleRegexFlags {
    case_insensitive: bool,
    multiline: bool,
    dot_all: bool,
}

#[derive(Debug, Clone)]
enum CharClassItem {
    Single(char),
    Range(char, char),
    Digit(bool),
    Word(bool),
    Space(bool),
}

impl CharClassItem {
    fn matches(&self, ch: char, case_insensitive: bool) -> bool {
        match *self {
            CharClassItem::Single(c) => chars_eq(ch, c, case_insensitive),
            CharClassItem::Range(a, b) => {
                if case_insensitive {
                    let lc = ch.to_ascii_lowercase();
                    let la = a.to_ascii_lowercase();
                    let lb = b.to_ascii_lowercase();
                    lc >= la && lc <= lb
                } else {
                    ch >= a && ch <= b
                }
            }
            CharClassItem::Digit(neg) => ch.is_ascii_digit() ^ neg,
            CharClassItem::Word(neg) => (ch.is_ascii_alphanumeric() || ch == '_') ^ neg,
            CharClassItem::Space(neg) => ch.is_whitespace() ^ neg,
        }
    }
}

fn chars_eq(a: char, b: char, case_insensitive: bool) -> bool {
    if case_insensitive {
        a.to_ascii_lowercase() == b.to_ascii_lowercase()
    } else {
        a == b
    }
}

#[derive(Debug, Clone)]
enum RegexAst {
    Empty,
    Seq(Vec<RegexAst>),
    Alt(Vec<RegexAst>),
    Repeat {
        inner: Box<RegexAst>,
        min: usize,
        max: Option<usize>,
    },
    Char(char),
    Dot,
    Class {
        negated: bool,
        items: Vec<CharClassItem>,
    },
    StartAnchor,
    EndAnchor,
    WordBoundary(bool),
}

struct SimpleRegexParser<'a> {
    chars: &'a [char],
    pos: usize,
    flags: SimpleRegexFlags,
}

impl<'a> SimpleRegexParser<'a> {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn next(&mut self) -> Option<char> {
        let ch = self.chars.get(self.pos).copied();
        if ch.is_some() {
            self.pos += 1;
        }
        ch
    }

    fn parse_inline_flags(&mut self) {
        while self.pos + 2 < self.chars.len()
            && self.chars[self.pos] == '('
            && self.chars[self.pos + 1] == '?'
        {
            let mut scan = self.pos + 2;
            let mut saw_flag = false;
            let mut next_flags = self.flags;
            while scan < self.chars.len() {
                match self.chars[scan] {
                    'i' => {
                        next_flags.case_insensitive = true;
                        saw_flag = true;
                        scan += 1;
                    }
                    'm' => {
                        next_flags.multiline = true;
                        saw_flag = true;
                        scan += 1;
                    }
                    's' => {
                        next_flags.dot_all = true;
                        saw_flag = true;
                        scan += 1;
                    }
                    ')' if saw_flag => {
                        self.flags = next_flags;
                        self.pos = scan + 1;
                        break;
                    }
                    _ => return,
                }
            }
            if !saw_flag {
                break;
            }
        }
    }

    fn parse_alt(&mut self) -> Result<RegexAst, ()> {
        let mut branches = vec![self.parse_seq()?];
        while self.peek() == Some('|') {
            self.next();
            branches.push(self.parse_seq()?);
        }
        if branches.len() == 1 {
            Ok(branches.pop().unwrap())
        } else {
            Ok(RegexAst::Alt(branches))
        }
    }

    fn parse_seq(&mut self) -> Result<RegexAst, ()> {
        let mut nodes = Vec::new();
        while let Some(ch) = self.peek() {
            if ch == ')' || ch == '|' {
                break;
            }
            nodes.push(self.parse_quantified()?);
        }
        match nodes.len() {
            0 => Ok(RegexAst::Empty),
            1 => Ok(nodes.pop().unwrap()),
            _ => Ok(RegexAst::Seq(nodes)),
        }
    }

    fn parse_quantified(&mut self) -> Result<RegexAst, ()> {
        let mut atom = self.parse_atom()?;
        loop {
            let Some(ch) = self.peek() else { break };
            let bounds = match ch {
                '*' => {
                    self.next();
                    Some((0, None))
                }
                '+' => {
                    self.next();
                    Some((1, None))
                }
                '?' => {
                    self.next();
                    Some((0, Some(1)))
                }
                '{' => self.try_parse_brace_quantifier(),
                _ => None,
            };
            let Some((min, max)) = bounds else {
                break;
            };
            if self.peek() == Some('?') {
                self.next();
            }
            atom = RegexAst::Repeat {
                inner: Box::new(atom),
                min,
                max,
            };
        }
        Ok(atom)
    }

    fn try_parse_brace_quantifier(&mut self) -> Option<(usize, Option<usize>)> {
        let saved = self.pos;
        if self.next() != Some('{') {
            return None;
        }
        let mut min_str = String::new();
        while let Some(c) = self.peek() {
            if c.is_ascii_digit() {
                min_str.push(c);
                self.next();
            } else {
                break;
            }
        }
        if min_str.is_empty() {
            self.pos = saved;
            return None;
        }
        let Ok(min) = min_str.parse::<usize>() else {
            self.pos = saved;
            return None;
        };
        if min > 64 {
            self.pos = saved;
            return None;
        }
        match self.peek() {
            Some('}') => {
                self.next();
                Some((min, Some(min)))
            }
            Some(',') => {
                self.next();
                let mut max_str = String::new();
                while let Some(c) = self.peek() {
                    if c.is_ascii_digit() {
                        max_str.push(c);
                        self.next();
                    } else {
                        break;
                    }
                }
                if self.next() != Some('}') {
                    self.pos = saved;
                    return None;
                }
                if max_str.is_empty() {
                    Some((min, None))
                } else if let Ok(max) = max_str.parse::<usize>() {
                    if max >= min && max <= 64 {
                        Some((min, Some(max)))
                    } else {
                        self.pos = saved;
                        None
                    }
                } else {
                    self.pos = saved;
                    None
                }
            }
            _ => {
                self.pos = saved;
                None
            }
        }
    }

    fn parse_atom(&mut self) -> Result<RegexAst, ()> {
        match self.next() {
            Some('(') => {
                if self.peek() == Some('?') && self.chars.get(self.pos + 1) == Some(&':') {
                    self.pos += 2;
                }
                let inner = self.parse_alt()?;
                if self.next() != Some(')') {
                    return Err(());
                }
                Ok(inner)
            }
            Some('[') => self.parse_char_class(),
            Some('.') => Ok(RegexAst::Dot),
            Some('^') => Ok(RegexAst::StartAnchor),
            Some('$') => Ok(RegexAst::EndAnchor),
            Some('\\') => self.parse_escape(),
            Some('*') | Some('+') | Some('?') => Err(()),
            Some(c) => Ok(RegexAst::Char(c)),
            None => Err(()),
        }
    }

    fn parse_escape(&mut self) -> Result<RegexAst, ()> {
        match self.next() {
            Some('d') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Digit(false)],
            }),
            Some('D') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Digit(true)],
            }),
            Some('w') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Word(false)],
            }),
            Some('W') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Word(true)],
            }),
            Some('s') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Space(false)],
            }),
            Some('S') => Ok(RegexAst::Class {
                negated: false,
                items: vec![CharClassItem::Space(true)],
            }),
            Some('b') => Ok(RegexAst::WordBoundary(true)),
            Some('B') => Ok(RegexAst::WordBoundary(false)),
            Some('n') => Ok(RegexAst::Char('\n')),
            Some('r') => Ok(RegexAst::Char('\r')),
            Some('t') => Ok(RegexAst::Char('\t')),
            Some(other) => Ok(RegexAst::Char(other)),
            None => Err(()),
        }
    }

    fn parse_char_class(&mut self) -> Result<RegexAst, ()> {
        let negated = if self.peek() == Some('^') {
            self.next();
            true
        } else {
            false
        };
        let mut items = Vec::new();
        let mut first = true;
        while let Some(c) = self.next() {
            if c == ']' && !first {
                return Ok(RegexAst::Class { negated, items });
            }
            first = false;
            let item = if c == '\\' {
                match self.next() {
                    Some('d') => CharClassItem::Digit(false),
                    Some('D') => CharClassItem::Digit(true),
                    Some('w') => CharClassItem::Word(false),
                    Some('W') => CharClassItem::Word(true),
                    Some('s') => CharClassItem::Space(false),
                    Some('S') => CharClassItem::Space(true),
                    Some('n') => CharClassItem::Single('\n'),
                    Some('r') => CharClassItem::Single('\r'),
                    Some('t') => CharClassItem::Single('\t'),
                    Some(other) => CharClassItem::Single(other),
                    None => return Err(()),
                }
            } else {
                CharClassItem::Single(c)
            };
            if let CharClassItem::Single(start) = item {
                if self.peek() == Some('-') && self.chars.get(self.pos + 1) != Some(&']') {
                    self.next();
                    let end = match self.next() {
                        Some('\\') => match self.next() {
                            Some('n') => '\n',
                            Some('r') => '\r',
                            Some('t') => '\t',
                            Some(other) => other,
                            None => return Err(()),
                        },
                        Some(other) => other,
                        None => return Err(()),
                    };
                    items.push(CharClassItem::Range(start, end));
                    continue;
                }
            }
            items.push(item);
        }
        Err(())
    }
}

#[derive(Debug, Clone)]
enum NfaInst {
    Match,
    Char(char),
    Dot,
    Class {
        negated: bool,
        items: Vec<CharClassItem>,
    },
    StartAnchor,
    EndAnchor,
    WordBoundary(bool),
    Jmp(usize),
    Split(usize, usize),
}

const MAX_REGEX_NFA_INSTS: usize = 4096;

fn push_nfa_inst(prog: &mut Vec<NfaInst>, inst: NfaInst, max_insts: usize) -> Result<usize, ()> {
    if prog.len() >= max_insts {
        return Err(());
    }
    let pc = prog.len();
    prog.push(inst);
    Ok(pc)
}

fn compile_ast(ast: &RegexAst, prog: &mut Vec<NfaInst>, max_insts: usize) -> Result<(), ()> {
    if prog.len() >= max_insts {
        return Err(());
    }
    match ast {
        RegexAst::Empty => Ok(()),
        RegexAst::Char(c) => {
            push_nfa_inst(prog, NfaInst::Char(*c), max_insts)?;
            Ok(())
        }
        RegexAst::Dot => {
            push_nfa_inst(prog, NfaInst::Dot, max_insts)?;
            Ok(())
        }
        RegexAst::Class { negated, items } => {
            push_nfa_inst(
                prog,
                NfaInst::Class {
                    negated: *negated,
                    items: items.clone(),
                },
                max_insts,
            )?;
            Ok(())
        }
        RegexAst::StartAnchor => {
            push_nfa_inst(prog, NfaInst::StartAnchor, max_insts)?;
            Ok(())
        }
        RegexAst::EndAnchor => {
            push_nfa_inst(prog, NfaInst::EndAnchor, max_insts)?;
            Ok(())
        }
        RegexAst::WordBoundary(is_wb) => {
            push_nfa_inst(prog, NfaInst::WordBoundary(*is_wb), max_insts)?;
            Ok(())
        }
        RegexAst::Seq(nodes) => {
            for n in nodes {
                compile_ast(n, prog, max_insts)?;
            }
            Ok(())
        }
        RegexAst::Alt(branches) => {
            if branches.is_empty() {
                return Ok(());
            }
            let mut jmp_patches = Vec::new();
            for (idx, branch) in branches.iter().enumerate() {
                let is_last = idx + 1 == branches.len();
                if !is_last {
                    let split_pc = push_nfa_inst(prog, NfaInst::Split(0, 0), max_insts)?;
                    compile_ast(branch, prog, max_insts)?;
                    let jmp_pc = push_nfa_inst(prog, NfaInst::Jmp(0), max_insts)?;
                    jmp_patches.push(jmp_pc);
                    let next_branch_pc = prog.len();
                    prog[split_pc] = NfaInst::Split(split_pc + 1, next_branch_pc);
                } else {
                    compile_ast(branch, prog, max_insts)?;
                }
            }
            let end_pc = prog.len();
            for jp in jmp_patches {
                prog[jp] = NfaInst::Jmp(end_pc);
            }
            Ok(())
        }
        RegexAst::Repeat { inner, min, max } => {
            for _ in 0..*min {
                compile_ast(inner, prog, max_insts)?;
            }
            match max {
                Some(max_count) => {
                    let optional = max_count.saturating_sub(*min);
                    for _ in 0..optional {
                        let split_pc = push_nfa_inst(prog, NfaInst::Split(0, 0), max_insts)?;
                        compile_ast(inner, prog, max_insts)?;
                        let after = prog.len();
                        prog[split_pc] = NfaInst::Split(split_pc + 1, after);
                    }
                }
                None => {
                    let loop_start = push_nfa_inst(prog, NfaInst::Split(0, 0), max_insts)?;
                    compile_ast(inner, prog, max_insts)?;
                    push_nfa_inst(prog, NfaInst::Jmp(loop_start), max_insts)?;
                    let after = prog.len();
                    prog[loop_start] = NfaInst::Split(loop_start + 1, after);
                }
            }
            Ok(())
        }
    }
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

#[allow(clippy::too_many_arguments)]
fn add_nfa_state(
    pc: usize,
    prog: &[NfaInst],
    chars: &[char],
    pos: usize,
    flags: SimpleRegexFlags,
    list: &mut Vec<usize>,
    seen: &mut [u64],
    epoch: u64,
) -> bool {
    let mut stack = vec![pc];
    while let Some(cur) = stack.pop() {
        if cur >= prog.len() || seen[cur] == epoch {
            continue;
        }
        seen[cur] = epoch;
        match prog[cur] {
            NfaInst::Match => return true,
            NfaInst::Jmp(target) => stack.push(target),
            NfaInst::Split(a, b) => {
                stack.push(b);
                stack.push(a);
            }
            NfaInst::StartAnchor => {
                let ok = pos == 0 || (flags.multiline && chars.get(pos - 1) == Some(&'\n'));
                if ok {
                    stack.push(cur + 1);
                }
            }
            NfaInst::EndAnchor => {
                let ok = pos == chars.len() || (flags.multiline && chars.get(pos) == Some(&'\n'));
                if ok {
                    stack.push(cur + 1);
                }
            }
            NfaInst::WordBoundary(expect_boundary) => {
                let left_word = pos > 0 && is_word_char(chars[pos - 1]);
                let right_word = pos < chars.len() && is_word_char(chars[pos]);
                let is_boundary = left_word != right_word;
                if is_boundary == expect_boundary {
                    stack.push(cur + 1);
                }
            }
            _ => list.push(cur),
        }
    }
    false
}

/// Matches a `check` step's `output_matches` pattern against combined stdout/stderr using a
/// linear-time Thompson NFA regex engine, falling back to literal substring matching if the
/// pattern is not valid regex syntax.
pub fn match_output_pattern(pattern: &str, text: &str) -> bool {
    if pattern.is_empty() {
        return false;
    }
    let pat_chars: Vec<char> = pattern.chars().collect();
    let mut parser = SimpleRegexParser {
        chars: &pat_chars,
        pos: 0,
        flags: SimpleRegexFlags::default(),
    };
    parser.parse_inline_flags();
    let Ok(ast) = parser.parse_alt() else {
        return text.contains(pattern);
    };
    if parser.pos != pat_chars.len() {
        return text.contains(pattern);
    }

    let mut prog = Vec::new();
    if compile_ast(&ast, &mut prog, MAX_REGEX_NFA_INSTS).is_err()
        || push_nfa_inst(&mut prog, NfaInst::Match, MAX_REGEX_NFA_INSTS).is_err()
    {
        return text.contains(pattern);
    }

    let flags = parser.flags;
    let text_chars: Vec<char> = text.chars().collect();
    let mut seen = vec![0u64; prog.len()];
    let mut epoch: u64 = 1;
    let mut current: Vec<usize> = Vec::new();
    let mut next: Vec<usize> = Vec::new();

    if add_nfa_state(0, &prog, &text_chars, 0, flags, &mut current, &mut seen, epoch) {
        return true;
    }

    for (idx, &ch) in text_chars.iter().enumerate() {
        epoch = epoch.wrapping_add(1);
        next.clear();
        let next_pos = idx + 1;

        for &pc in &current {
            let matched = match &prog[pc] {
                NfaInst::Char(c) => chars_eq(ch, *c, flags.case_insensitive),
                NfaInst::Dot => flags.dot_all || ch != '\n',
                NfaInst::Class { negated, items } => {
                    let any_match = items.iter().any(|it| it.matches(ch, flags.case_insensitive));
                    any_match ^ *negated
                }
                _ => false,
            };
            if matched
                && add_nfa_state(
                    pc + 1,
                    &prog,
                    &text_chars,
                    next_pos,
                    flags,
                    &mut next,
                    &mut seen,
                    epoch,
                )
            {
                return true;
            }
        }

        // Unanchored search: allow a fresh match to start at `next_pos`.
        if add_nfa_state(0, &prog, &text_chars, next_pos, flags, &mut next, &mut seen, epoch) {
            return true;
        }

        std::mem::swap(&mut current, &mut next);
    }

    false
}

/// Evaluates a Shell Check execution result against `exit_0`, `exit_nonzero`, or `output_matches`.
pub fn evaluate_shell_check_expectation(
    expect: CheckExpectation,
    pattern: Option<&str>,
    exec: &ShellCheckExecResult,
) -> (bool, String) {
    if exec.timed_out {
        return (
            false,
            format!("timed out after {}ms", exec.duration_ms),
        );
    }
    if let Some(ref err) = exec.spawn_error {
        return (false, format!("failed to launch shell check: {}", err));
    }

    match expect {
        CheckExpectation::Exit0 => match exec.exit_code {
            Some(0) => (true, "exit code 0".to_string()),
            Some(code) => (false, format!("expected exit_0, got exit code {}", code)),
            None => (false, "expected exit_0, process terminated without exit code".to_string()),
        },
        CheckExpectation::ExitNonzero => match exec.exit_code {
            Some(0) => (false, "expected exit_nonzero, got exit code 0".to_string()),
            Some(code) => (true, format!("exit code {} (matched exit_nonzero)", code)),
            None => (false, "expected exit_nonzero, process terminated without exit code".to_string()),
        },
        CheckExpectation::OutputMatches => {
            if exec.exit_code != Some(0) {
                let code_desc = exec
                    .exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "none".to_string());
                return (
                    false,
                    format!(
                        "expected exit code 0 with matching output, got exit code {}",
                        code_desc
                    ),
                );
            }
            let Some(pat) = pattern.map(str::trim).filter(|s| !s.is_empty()) else {
                return (
                    false,
                    "output_matches expectation is missing a non-empty pattern".to_string(),
                );
            };
            let combined = match (exec.stdout_full.is_empty(), exec.stderr_full.is_empty()) {
                (false, false) => format!("{}\n{}", exec.stdout_full, exec.stderr_full),
                (false, true) => exec.stdout_full.clone(),
                (true, false) => exec.stderr_full.clone(),
                (true, true) => String::new(),
            };
            if match_output_pattern(pat, &combined) {
                (true, format!("exit code 0 and output matched `{}`", pat))
            } else {
                (
                    false,
                    format!("exit code 0, but output did not match `{}`", pat),
                )
            }
        }
    }
}

async fn resolve_check_working_dir(db: &Db, run: &TeamworkRun) -> Result<Option<String>, String> {
    if let Some(wt) = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).exists())
    {
        return Ok(Some(wt.to_string()));
    }
    let resolved = resolve_run_working_dir(db, run).await?;
    Ok(Some(resolved.trim().to_string())
        .filter(|s| !s.is_empty() && Path::new(s).exists()))
}

fn build_check_failure_details(
    task: &TeamworkTask,
    command: &str,
    expect: CheckExpectation,
    detail: &str,
    exec: &ShellCheckExecResult,
) -> String {
    let exit_str = exec
        .exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "none".to_string());
    let mut lines = vec![
        format!("Shell Check `{}` ({}) failed.", task.task_key, task.title),
        format!("Command: `{}`", command),
        format!("Expectation: `{}` ({})", expect.as_str(), detail),
        format!("Exit code: {} | Duration: {}ms", exit_str, exec.duration_ms),
    ];
    if !exec.stderr_tail.trim().is_empty() {
        lines.push(format!("stderr:\n{}", exec.stderr_tail));
    }
    if !exec.stdout_tail.trim().is_empty()
        && (exec.stderr_tail.trim().is_empty() || expect == CheckExpectation::OutputMatches)
    {
        lines.push(format!("stdout:\n{}", exec.stdout_tail));
    }
    lines.join("\n")
}

fn check_on_fail_action_from_config(node_config_json: Option<&str>) -> Option<String> {
    let cfg = parse_workflow_node_config(node_config_json)?;
    let on_fail = cfg.on_fail?;
    if on_fail
        .route_to
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        // `routeTo` takes precedence over `action` in the check runner; once rework
        // iterations are exhausted, the run keeps the legacy Retry/Skip pause behavior.
        return None;
    }
    on_fail
        .action
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
}

/// True when a `failed` check task declares fatal `onFail.action: fail` (a failed step
/// that dooms the run instead of pausing for Retry/Skip).
pub(crate) fn check_failed_by_on_fail_fail_policy(
    task_status: &str,
    node_kind: &str,
    node_config_json: Option<&str>,
) -> bool {
    task_status == "failed"
        && node_kind == "check"
        && check_on_fail_action_from_config(node_config_json).as_deref() == Some("fail")
}

fn effective_check_on_fail_action(task: &TeamworkTask) -> Option<String> {
    check_on_fail_action_from_config(task.node_config_json.as_deref())
}

/// True when a loop task ended `failed` due to exhausted `maxIterations` under
/// `onExhausted: fail`. Runtime substep/config failures keep the Retry/Skip pause path.
pub(crate) fn loop_failed_by_exhausted_fail_policy_fields(
    task_status: &str,
    node_kind: &str,
    node_config_json: Option<&str>,
    outputs_json: Option<&str>,
) -> bool {
    if task_status != "failed" || node_kind != "loop" {
        return false;
    }
    let policy = parse_workflow_node_config(node_config_json)
        .and_then(|cfg| cfg.on_exhausted)
        .unwrap_or(LoopExhaustedPolicy::HumanGate);
    if policy != LoopExhaustedPolicy::Fail {
        return false;
    }
    outputs_json
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| v.get("exhausted").and_then(Value::as_bool))
        == Some(true)
}

fn loop_failed_by_exhausted_fail_policy(task: &TeamworkTask) -> bool {
    loop_failed_by_exhausted_fail_policy_fields(
        &task.status,
        &task.node_kind,
        task.node_config_json.as_deref(),
        task.outputs_json.as_deref(),
    )
}

fn build_check_failed_gate_payload(
    run: &TeamworkRun,
    task: &TeamworkTask,
    node_cfg: &WorkflowNodeConfig,
    outputs_json: &str,
    failure_details: &str,
    failure_summary: &str,
    created_at: chrono::DateTime<Utc>,
) -> Value {
    let workflow_name = node_cfg
        .workflow_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            run.workflow_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(humanize_workflow_slug)
        })
        .or_else(|| {
            let trimmed = run.goal_prompt.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.chars().take(80).collect())
            }
        });
    let stage_id = (!node_cfg.stage_id.trim().is_empty()).then(|| node_cfg.stage_id.clone());
    let stage_name = (!node_cfg.stage_name.trim().is_empty()).then(|| node_cfg.stage_name.clone());

    let parsed_outputs: Value = serde_json::from_str(outputs_json).unwrap_or_else(|_| json!({}));
    let exit_code = parsed_outputs
        .get("exit_code")
        .or_else(|| parsed_outputs.get("exitCode"))
        .and_then(Value::as_i64)
        .map(|v| v as i32);
    let mut upstream_outputs = serde_json::Map::new();
    upstream_outputs.insert(
        task.task_key.clone(),
        bound_json_value_for_gate(&parsed_outputs),
    );
    let summary_pills = vec![json!({
        "stepId": task.task_key,
        "kind": "check",
        "label": format!("{} · Check Failed", task.title.trim()),
        "tone": "failed",
        "detail": truncate_chars_with_ellipsis(failure_summary, MAX_GATE_SUMMARY_CHARS),
        "exitCode": exit_code,
        "passed": false,
    })];
    let reason = format!(
        "Shell Check '{}' ({}) failed and escalated to Human Gate (onFail.action=human_gate).",
        task.task_key, task.title
    );
    let prompt = format!(
        "Shell Check '{}' ({}) failed. Inspect the check output, then choose Approve & Continue to proceed with downstream stages or Abort to stop this workflow run.\n\n{}",
        task.task_key, task.title, failure_details
    );
    let summary = format!("Shell Check failed on {}: {}", task.task_key, failure_summary);

    json!({
        // #368 / WorkflowGatePayload contract fields (camelCase)
        "runId": run.id,
        "taskId": task.id,
        "taskKey": task.task_key,
        "sessionId": run.session_id,
        "workflowId": run.workflow_id,
        "workflowSlug": run.workflow_slug,
        "workflowName": workflow_name,
        "stageId": stage_id,
        "stageName": stage_name,
        "title": format!("Human Gate: {} (Shell Check Failed)", task.title),
        "prompt": prompt,
        "summary": summary,
        "previewArtifacts": [],
        "upstreamOutputs": Value::Object(upstream_outputs),
        "summaryPills": summary_pills,
        "availableActions": {
            "approve": {
                "enabled": true,
                "label": "Approve & Continue"
            },
            "requestChanges": {
                "enabled": false,
                "label": "Request Changes"
            },
            "abort": {
                "enabled": true,
                "label": "Abort"
            }
        },
        "createdAt": created_at.to_rfc3339(),
        // Additive check-specific metadata
        "kind": "check_failed",
        "stepId": task.task_key,
        "reason": reason,
        "failureDetails": failure_details,
        "options": [
            {
                "id": "approve",
                "label": "Approve & Continue",
                "next": "continue",
                "description": "Accept the failed check output and unblock downstream stages."
            },
            {
                "id": "abort",
                "label": "Abort",
                "next": "cancel",
                "description": "Stop this workflow run without continuing downstream stages."
            }
        ],
        "actions": {
            "approve": {
                "label": "Approve & Continue",
                "next": "continue"
            },
            "reject": {
                "label": "Abort",
                "next": "cancel"
            },
            "abort": {
                "label": "Abort",
                "next": "cancel"
            }
        }
    })
}

async fn run_single_check_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: TeamworkRun,
    initial_task: TeamworkTask,
) -> String {
    let task_id = initial_task.id.clone();
    let task = get_teamwork_task(&db, &task_id).await.unwrap_or(initial_task);
    let all_tasks = list_teamwork_tasks(&db, &run.id).await.unwrap_or_default();
    let working_dir = match resolve_check_working_dir(&db, &run).await {
        Ok(dir) => dir,
        Err(err) => {
            let msg = format!(
                "Shell Check '{}' ({}) cannot run: {}",
                task.task_key, task.title, err
            );
            let _ = mark_task_failed(&db, sink.as_ref(), &task_id, msg.clone()).await;
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "check".to_string(),
                format!("Shell Check ({})", task.task_key),
                "status".to_string(),
                msg,
            )
            .await;
            return task_id;
        }
    };
    let template_ctx = TemplateContext::from_run_and_tasks(&run, &all_tasks, working_dir.as_deref());

    let node_cfg = match parse_workflow_node_config(task.node_config_json.as_deref()) {
        Some(cfg) => cfg,
        None => {
            let msg = format!(
                "Shell Check '{}' is missing valid workflow node configuration.",
                task.task_key
            );
            let _ = mark_task_failed(&db, sink.as_ref(), &task_id, msg.clone()).await;
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "check".to_string(),
                format!("Shell Check ({})", task.task_key),
                "status".to_string(),
                msg,
            )
            .await;
            return task_id;
        }
    };

    let raw_command = node_cfg
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(raw_command) = raw_command else {
        let msg = format!(
            "Shell Check '{}' does not define a command to execute.",
            task.task_key
        );
        let _ = mark_task_failed(&db, sink.as_ref(), &task_id, msg.clone()).await;
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run.id.clone(),
            Some(task_id.clone()),
            "check".to_string(),
            format!("Shell Check ({})", task.task_key),
            "status".to_string(),
            msg,
        )
        .await;
        return task_id;
    };

    let interpolated_cmd = match interpolate_template(raw_command, &template_ctx) {
        Ok(cmd) => cmd,
        Err(err) => {
            let msg = format!(
                "Shell Check '{}' command interpolation failed: {}",
                task.task_key, err
            );
            let outputs_json = json!({
                "exit_code": -1,
                "exitCode": -1,
                "stdout_tail": "",
                "stdout": "",
                "stderr_tail": msg,
                "stderr": msg,
                "duration_ms": 0,
                "durationMs": 0,
                "passed": false,
                "timed_out": false,
            })
            .to_string();
            let now = Utc::now();
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'failed', outputs_json = ?, result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&outputs_json)
            .bind(&msg)
            .bind(&msg)
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .bind(&task_id)
            .execute(&db)
            .await;
            if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "check".to_string(),
                format!("Shell Check ({})", task.task_key),
                "status".to_string(),
                msg,
            )
            .await;
            return task_id;
        }
    };

    let interpolated_pattern = match node_cfg.pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw_pat) => match interpolate_template(raw_pat, &template_ctx) {
            Ok(p) => Some(p),
            Err(err) => {
                let msg = format!(
                    "Shell Check '{}' pattern interpolation failed: {}",
                    task.task_key, err
                );
                let _ = mark_task_failed(&db, sink.as_ref(), &task_id, msg.clone()).await;
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run.id.clone(),
                    Some(task_id.clone()),
                    "check".to_string(),
                    format!("Shell Check ({})", task.task_key),
                    "status".to_string(),
                    msg,
                )
                .await;
                return task_id;
            }
        },
        None => None,
    };

    let timeout_secs = node_cfg
        .timeout_seconds
        .unwrap_or(DEFAULT_CHECK_TIMEOUT_SECONDS)
        .max(1);
    let expect = node_cfg.expect.unwrap_or(CheckExpectation::Exit0);

    let exec = run_shell_check_command(&interpolated_cmd, working_dir.as_deref(), timeout_secs).await;
    let (passed, detail) =
        evaluate_shell_check_expectation(expect, interpolated_pattern.as_deref(), &exec);

    let exit_code_num = exec.exit_code.unwrap_or(-1);
    let outputs_json = json!({
        "exit_code": exit_code_num,
        "exitCode": exit_code_num,
        "stdout_tail": exec.stdout_tail,
        "stdout": exec.stdout_tail,
        "stderr_tail": exec.stderr_tail,
        "stderr": exec.stderr_tail,
        "duration_ms": exec.duration_ms,
        "durationMs": exec.duration_ms,
        "passed": passed,
        "timed_out": exec.timed_out,
        "expect": expect.as_str(),
        "command": interpolated_cmd,
    })
    .to_string();

    let now = Utc::now();
    if passed {
        let summary = format!("Shell Check passed ({}, {}ms)", detail, exec.duration_ms);
        let _ = query(
            "UPDATE teamwork_tasks SET status = 'completed', outputs_json = ?, result_summary = ?, rework_feedback = NULL, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&outputs_json)
        .bind(&summary)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .bind(&task_id)
        .execute(&db)
        .await;
        if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
            emit_task_updated(sink.as_ref(), &updated);
        }
        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run.id.clone(),
            Some(task_id.clone()),
            "check".to_string(),
            format!("Shell Check ({})", task.task_key),
            "status".to_string(),
            format!(
                "Deterministic Check `{}` passed ({}, {}ms): `{}`",
                task.task_key, detail, exec.duration_ms, interpolated_cmd
            ),
        )
        .await;
        return task_id;
    }

    let failure_details =
        build_check_failure_details(&task, &interpolated_cmd, expect, &detail, &exec);
    let summary = format!("Shell Check failed ({}, {}ms)", detail, exec.duration_ms);
    let on_fail_action = node_cfg
        .on_fail
        .as_ref()
        .and_then(|f| f.action.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(ref on_fail) = node_cfg.on_fail {
        if let Some(target_key) = on_fail
            .route_to
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let max_iters = check_route_to_max_iterations(&task, on_fail.max_iterations);
            if task.loop_iteration < max_iters {
                let next_iter = task.loop_iteration + 1;
                let feedback = format!(
                    "{}\n\nRouting back to `{}` (rework iteration {}/{}).",
                    failure_details, target_key, next_iter, max_iters
                );
                let encoded_rework = json!({
                    "targetTaskKey": target_key,
                    "feedback": feedback,
                })
                .to_string();
                let _ = query(
                    "UPDATE teamwork_tasks SET status = 'needs_rework', loop_iteration = ?, outputs_json = ?, result_summary = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(next_iter)
                .bind(&outputs_json)
                .bind(&summary)
                .bind(&encoded_rework)
                .bind(&now)
                .bind(&task_id)
                .execute(&db)
                .await;
                if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run.id.clone(),
                    Some(task_id.clone()),
                    "check".to_string(),
                    format!("Shell Check ({})", task.task_key),
                    "finding".to_string(),
                    feedback,
                )
                .await;
                return task_id;
            } else {
                let exhausted_msg = format!(
                    "{}\n\nMaximum Shell Check rework iterations ({}/{}) exhausted.",
                    failure_details, task.loop_iteration, max_iters
                );
                let exhausted_summary = format!(
                    "Shell Check failed ({}, {}ms; rework cap {}/{} reached)",
                    detail, exec.duration_ms, task.loop_iteration, max_iters
                );
                let _ = query(
                    "UPDATE teamwork_tasks SET status = 'failed', outputs_json = ?, result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&outputs_json)
                .bind(&exhausted_summary)
                .bind(&exhausted_msg)
                .bind(&now)
                .bind(&now)
                .bind(&now)
                .bind(&task_id)
                .execute(&db)
                .await;
                if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run.id.clone(),
                    Some(task_id.clone()),
                    "check".to_string(),
                    format!("Shell Check ({})", task.task_key),
                    "status".to_string(),
                    exhausted_msg,
                )
                .await;
                return task_id;
            }
        } else if on_fail_action == Some("continue") {
            let cont_summary = format!(
                "Shell Check did not pass ({}, {}ms; continuing per onFail.action=continue)",
                detail, exec.duration_ms
            );
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'completed', outputs_json = ?, result_summary = ?, rework_feedback = NULL, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&outputs_json)
            .bind(&cont_summary)
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .bind(&task_id)
            .execute(&db)
            .await;
            if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "check".to_string(),
                format!("Shell Check ({})", task.task_key),
                "status".to_string(),
                format!("{}\n\nContinuing per onFail.action=continue.", failure_details),
            )
            .await;
            return task_id;
        } else if on_fail_action == Some("human_gate") {
            let gate_payload = build_check_failed_gate_payload(
                &run,
                &task,
                &node_cfg,
                &outputs_json,
                &failure_details,
                &summary,
                now,
            );
            let gate_payload_json = serde_json::to_string(&gate_payload).ok();
            let gate_summary = format!(
                "Human Gate required: Shell Check failed ({}, {}ms)",
                detail, exec.duration_ms
            );
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'awaiting_gate', outputs_json = ?, gate_payload_json = ?, result_summary = ?, rework_feedback = NULL, started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&outputs_json)
            .bind(&gate_payload_json)
            .bind(&gate_summary)
            .bind(&now)
            .bind(&now)
            .bind(&task_id)
            .execute(&db)
            .await;
            if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "check".to_string(),
                format!("Shell Check ({})", task.task_key),
                "status".to_string(),
                format!(
                    "{}\n\nEscalated to Human Gate per onFail.action=human_gate.",
                    failure_details
                ),
            )
            .await;
            let project_id = resolve_session_project_id(&db, &run.session_id).await;
            if let Ok(typed_payload) =
                serde_json::from_value::<WorkflowGatePayload>(gate_payload)
            {
                emit_workflow_gate_awaiting(sink.as_ref(), &typed_payload, project_id.as_deref());
                crate::workflows::webhooks::spawn_workflow_outbound_event(
                    db.clone(),
                    Arc::clone(&acp_manager.secret_store),
                    crate::workflows::webhooks::WORKFLOW_EVENT_GATE_AWAITING,
                    run.clone(),
                    Some(task_id.clone()),
                    serde_json::to_value(&typed_payload).unwrap_or_else(|_| json!({})),
                );
            }
            crate::notifications::emit_inbox_updated(
                sink.as_ref(),
                "workflow_gate_awaiting",
                project_id.as_deref(),
                Some(&run.session_id),
            );
            emit_project_activity_for_session(&db, &acp_manager, sink.as_ref(), &run.session_id)
                .await;
            return task_id;
        }
    }

    let (final_summary, final_failure_feedback) = if on_fail_action == Some("fail") {
        (
            format!(
                "Shell Check failed ({}, {}ms; onFail.action=fail)",
                detail, exec.duration_ms
            ),
            format!(
                "{}\n\nFailing workflow run per onFail.action=fail.",
                failure_details
            ),
        )
    } else {
        (summary, failure_details)
    };

    // Guard against double-notifying: only a transition into `failed` (from a non-failed
    // status) counts as a new failed attempt. A Retry resets the row to `pending`, so a
    // subsequent failure emits a fresh event.
    let transitioned_to_failed = query(
        "UPDATE teamwork_tasks SET status = 'failed', outputs_json = ?, result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ? AND status != 'failed'",
    )
    .bind(&outputs_json)
    .bind(&final_summary)
    .bind(&final_failure_feedback)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .bind(&task_id)
    .execute(&db)
    .await
    .map(|res| res.rows_affected() > 0)
    .unwrap_or(false);
    if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
        emit_task_updated(sink.as_ref(), &updated);
    }
    let _ = add_teamwork_note(
        &db,
        sink.as_ref(),
        run.id.clone(),
        Some(task_id.clone()),
        "check".to_string(),
        format!("Shell Check ({})", task.task_key),
        "status".to_string(),
        final_failure_feedback.clone(),
    )
    .await;

    if transitioned_to_failed && on_fail_action == Some("fail") {
        crate::captain::notify_captain_teamwork_step_failure(
            &db,
            &acp_manager,
            sink.as_ref(),
            &crate::captain::CaptainStepFailure {
                child_session_id: &run.session_id,
                run_id: &run.id,
                task_id: &task_id,
                task_key: &task.task_key,
                title: &task.title,
                node_kind: &task.node_kind,
                headline: &final_summary,
                detail: &final_failure_feedback,
                exit_code: Some(exit_code_num),
                retry_count: task.retry_count,
                max_retries: task.max_retries,
            },
        )
        .await;
    }

    task_id
}

// ---------------------------------------------------------------------------
// Bounded Evaluator-Optimizer (`Review ⇄ Fix`) Loop Execution Engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopSubstepPhase {
    Evaluator,
    Optimizer,
}

impl LoopSubstepPhase {
    pub fn label(self) -> &'static str {
        match self {
            LoopSubstepPhase::Evaluator => "Evaluator",
            LoopSubstepPhase::Optimizer => "Fixer",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopSubstepTelemetry {
    #[serde(default)]
    pub turns: i64,
    #[serde(default)]
    pub steps: i64,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cached_read_tokens: i64,
    #[serde(default)]
    pub total_tokens: i64,
    #[serde(default)]
    pub llm_ms: i64,
    #[serde(default)]
    pub tool_ms: i64,
}

impl LoopSubstepTelemetry {
    pub fn accumulate(&mut self, other: &LoopSubstepTelemetry) {
        self.turns += other.turns;
        self.steps += other.steps;
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cached_read_tokens += other.cached_read_tokens;
        self.total_tokens += other.total_tokens;
        self.llm_ms += other.llm_ms;
        self.tool_ms += other.tool_ms;
    }
}

#[derive(Debug, Clone)]
pub struct LoopSubstepRequest {
    pub run: TeamworkRun,
    pub cfg: TeamworkRunConfig,
    pub parent_task: TeamworkTask,
    pub phase: LoopSubstepPhase,
    pub iteration: u32,
    pub max_iterations: u32,
    pub spec: LoopAgentSpec,
    pub interpolated_prompt: String,
    pub loop_context: TemplateLoopContext,
    pub working_dir: Option<String>,
    pub output_schema_json: Option<String>,
    pub use_worktree: bool,
    pub worktree_branch: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LoopSubstepResult {
    pub status: String,
    pub summary: String,
    pub outputs: Option<Value>,
    pub error: Option<String>,
    pub worker_session_id: Option<String>,
    pub worktree_branch: Option<String>,
    pub worktree_path: Option<String>,
    pub duration_ms: u64,
    pub telemetry: LoopSubstepTelemetry,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPostFixCheckRecord {
    pub command: String,
    pub expect: String,
    pub exit_code: i32,
    pub passed: bool,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopIterationRecord {
    pub iteration: u32,
    pub started_at: String,
    pub completed_at: String,
    pub verdict: String,
    pub passed: bool,
    #[serde(default)]
    pub findings: Vec<String>,
    #[serde(default)]
    pub evaluator_summary: String,
    #[serde(default)]
    pub evaluator_outputs: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator_agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluator_model: Option<String>,
    #[serde(default)]
    pub evaluator_duration_ms: u64,
    #[serde(default)]
    pub evaluator_telemetry: LoopSubstepTelemetry,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optimizer_telemetry: Option<LoopSubstepTelemetry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_fix_check: Option<LoopPostFixCheckRecord>,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub total_tokens: i64,
}

#[async_trait]
pub trait LoopSubstepRunner: Send + Sync {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String>;
}

/// Production `LoopSubstepRunner` backed by Helix's `WorkerExecutor` backends
/// (`Local`, `RemoteHelix`, `SshRemote`, and `EphemeralContainer`).
pub struct WorkerExecutorLoopSubstepRunner {
    pub sink: Option<Arc<dyn EventSink>>,
    pub db: Db,
    pub acp_manager: Arc<AcpSessionManager>,
}

impl WorkerExecutorLoopSubstepRunner {
    pub fn new(
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
    ) -> Self {
        Self {
            sink,
            db,
            acp_manager,
        }
    }
}

async fn load_session_telemetry(db: &Db, session_id: &str) -> LoopSubstepTelemetry {
    type MetricAggRow = (i64, i64, i64, i64, i64, i64, i64, i64);
    let row: MetricAggRow = query_as(
        "SELECT COUNT(*), COALESCE(SUM(steps),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_read_tokens),0), COALESCE(SUM(total_tokens),0), COALESCE(SUM(llm_ms),0), COALESCE(SUM(tool_ms),0) FROM session_turn_metrics WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_one(db)
    .await
    .unwrap_or((0, 0, 0, 0, 0, 0, 0, 0));

    LoopSubstepTelemetry {
        turns: row.0,
        steps: row.1,
        input_tokens: row.2,
        output_tokens: row.3,
        cached_read_tokens: row.4,
        total_tokens: row.5,
        llm_ms: row.6,
        tool_ms: row.7,
    }
}

/// Returns true when a config option id maps to the model selection (key-level
/// equivalent of `service::is_model_config_option`).
fn is_model_config_key(key: &str) -> bool {
    matches!(
        service::normalized_config_key(key).as_str(),
        "model" | "devinversion"
    )
}

/// Builds the remote-target `WorkflowNodeConfig` for a loop substep so the dispatched
/// `RemoteTaskSpec` carries the full declared binding layer chain (`bindingLayers`) in
/// addition to the flattened top-level refs and policy.
pub fn build_remote_loop_substep_node_config(
    spec: &LoopAgentSpec,
    sub_agent: Option<&str>,
    policy: WorkflowBindingPolicy,
) -> WorkflowNodeConfig {
    let clean_opt = |raw: Option<&str>| {
        raw.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    let mut ncfg = WorkflowNodeConfig::default();
    ncfg.skills = spec.skills.clone();
    ncfg.agent_connection_id = sub_agent.map(str::to_string);
    ncfg.agent_kind = clean_opt(spec.agent_kind.as_deref());
    ncfg.agent_name = clean_opt(spec.agent_name.as_deref());
    ncfg.model = clean_opt(spec.model.as_deref());
    ncfg.binding_policy = Some(policy.as_str().to_string());
    ncfg.binding_layers = spec.binding_layers.clone();
    ncfg
}

#[async_trait]
impl LoopSubstepRunner for WorkerExecutorLoopSubstepRunner {
    async fn run_substep(&self, req: LoopSubstepRequest) -> Result<LoopSubstepResult, String> {
        let started = Instant::now();
        let before_task = get_teamwork_task(&self.db, &req.parent_task.id).await?;

        let default_role = match req.phase {
            LoopSubstepPhase::Evaluator => DEFAULT_REVIEWER_ROLE,
            LoopSubstepPhase::Optimizer => DEFAULT_IMPLEMENTER_ROLE,
        };
        let sub_role = req
            .spec
            .role
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_role_key)
            .unwrap_or_else(|| default_role.to_string());
        let sub_title = req
            .spec
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|t| format!("{} ({}/{})", t, req.iteration, req.max_iterations))
            .unwrap_or_else(|| {
                format!(
                    "{} — {} ({}/{})",
                    req.parent_task.title,
                    req.phase.label(),
                    req.iteration,
                    req.max_iterations
                )
            });
        let clean_opt = |raw: Option<&str>| {
            raw.map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        };
        let parent_target = clean_opt(before_task.target_node_id.as_deref());
        let parent_agent = clean_opt(before_task.agent_connection_id.as_deref());
        let sub_target_node = clean_opt(req.spec.target_node_id.as_deref())
            .or_else(|| parent_target.clone());
        // Only fall back to the parent loop task's agent when the substep runs on the
        // same target as the parent: a remote-targeted substep must never inherit the
        // local parent's resolved runtime default agent (remote dispatch should reach
        // the remote mapping/node default instead).
        let inherit_parent_agent = sub_target_node == parent_target;
        let sub_agent = clean_opt(req.spec.agent_connection_id.as_deref())
            .or_else(|| inherit_parent_agent.then_some(parent_agent).flatten());
        // The compiler resolves the substep's full layered config (parent step layer + its own
        // spec > workflow role > preset role > run/team defaults). Do not copy the parent
        // loop-task's merged options here: that map also carries the parent task's role-level
        // options, which must never leak into a substep with a different role.
        let mut sub_config_opts: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in &req.spec.config_options {
            let key = k.trim();
            let value = v.trim();
            if !key.is_empty() && !value.is_empty() {
                sub_config_opts.insert(key.to_string(), value.to_string());
            }
        }
        // First-class spec.model wins over any legacy configOptions model key in the same layer.
        if let Some(model) = clean_opt(req.spec.model.as_deref()) {
            if let Some(existing_key) = sub_config_opts
                .keys()
                .find(|key| is_model_config_key(key))
                .cloned()
            {
                sub_config_opts.insert(existing_key, model);
            } else {
                sub_config_opts.insert("model".to_string(), model);
            }
        }
        let sub_config_opts_json = if sub_config_opts.is_empty() {
            "{}".to_string()
        } else {
            serde_json::to_string(&sub_config_opts).unwrap_or_else(|_| "{}".to_string())
        };
        let sub_is_remote = sub_target_node.is_some();
        let sub_node_cfg_json = {
            let mut sub_ncfg = WorkflowNodeConfig::default();
            sub_ncfg.skills = req.spec.skills.clone();
            if sub_is_remote {
                // Remote loop substeps carry the loop spec's logical refs + full declared
                // binding chain so the remote worker resolves lower layers under fallback.
                sub_ncfg = build_remote_loop_substep_node_config(
                    &req.spec,
                    sub_agent.as_deref(),
                    effective_run_binding_policy(&req.cfg),
                );
            }
            if sub_ncfg == WorkflowNodeConfig::default() {
                None
            } else {
                serde_json::to_string(&sub_ncfg).ok()
            }
        };

        let mut sub_task = before_task.clone();
        sub_task.title = sub_title;
        sub_task.description = req.interpolated_prompt.clone();
        sub_task.acceptance_criteria = String::new();
        sub_task.assigned_role = sub_role.clone();
        sub_task.agent_connection_id = sub_agent.clone();
        sub_task.config_options_json = sub_config_opts_json.clone();
        sub_task.target_node_id = sub_target_node.clone();
        sub_task.use_worktree = req.use_worktree;
        sub_task.worktree_branch = req.worktree_branch.clone();
        sub_task.output_schema_json = req.output_schema_json.clone();
        sub_task.node_kind = "loop_substep".to_string();
        sub_task.node_config_json = sub_node_cfg_json;
        sub_task.rework_feedback = None;

        let run_cancelled = get_teamwork_run(&self.db, &req.run.id)
            .await
            .is_ok_and(|r| r.status == "cancelled");
        if run_cancelled || before_task.status == "cancelled" {
            return Ok(LoopSubstepResult {
                status: "cancelled".to_string(),
                summary: format!("{} cancelled before execution", req.phase.label()),
                outputs: None,
                error: None,
                worker_session_id: None,
                worktree_branch: None,
                worktree_path: None,
                duration_ms: started.elapsed().as_millis() as u64,
                telemetry: LoopSubstepTelemetry::default(),
            });
        }

        // Prepare DB row for the substep so `teamwork_report_task_result` validates against
        // this substep's schema and worktree settings while preserving `node_kind = 'loop'`,
        // `loop_iteration`, `loop_max_iterations`, and `outputs_json`.
        let now = Utc::now();
        query(
            "UPDATE teamwork_tasks SET status = 'in_progress', assigned_role = ?, agent_connection_id = ?, config_options_json = ?, target_node_id = ?, use_worktree = ?, worktree_branch = ?, output_schema_json = ?, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'failed')",
        )
        .bind(&sub_role)
        .bind(&sub_agent)
        .bind(&sub_config_opts_json)
        .bind(&sub_target_node)
        .bind(req.use_worktree)
        .bind(&req.worktree_branch)
        .bind(&req.output_schema_json)
        .bind(&now)
        .bind(&before_task.id)
        .execute(&self.db)
        .await
        .map_err(|e| format!("Failed to prepare loop substep task row: {}", e))?;

        let executor = select_worker_executor_for_task(&self.db, &sub_task, &req.cfg).await;
        let outcome = executor
            .execute(WorkerExecContext {
                sink: self.sink.clone(),
                db: self.db.clone(),
                acp_manager: self.acp_manager.clone(),
                run: req.run.clone(),
                cfg: req.cfg.clone(),
                task: sub_task.clone(),
            })
            .await;

        let after_task = get_teamwork_task(&self.db, &before_task.id)
            .await
            .unwrap_or_else(|_| before_task.clone());

        let reported_outputs = if after_task.outputs_json != before_task.outputs_json {
            after_task
                .outputs_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        } else {
            None
        };

        let worker_session_id = after_task.worker_session_id.clone();
        let telemetry = match worker_session_id.as_deref() {
            Some(wsid) => load_session_telemetry(&self.db, wsid).await,
            None => LoopSubstepTelemetry::default(),
        };

        let worktree_branch = if req.use_worktree {
            after_task
                .worktree_branch
                .clone()
                .or_else(|| req.worktree_branch.clone())
        } else {
            None
        };
        let worktree_path = if req.use_worktree {
            resolve_task_session_worktree_path(&self.db, &after_task).await
        } else {
            None
        };

        let summary = after_task
            .result_summary
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| outcome.error.clone())
            .unwrap_or_else(|| format!("{} finished with status {}", req.phase.label(), outcome.status));
        let error = outcome.error.clone().or_else(|| {
            if outcome.status == "failed" || outcome.status == "needs_rework" {
                after_task.rework_feedback.clone()
            } else {
                None
            }
        });

        let run_cancelled = get_teamwork_run(&self.db, &req.run.id)
            .await
            .is_ok_and(|r| r.status == "cancelled");
        let task_stopped = run_cancelled
            || matches!(after_task.status.as_str(), "cancelled" | "failed")
            || matches!(outcome.status.as_str(), "cancelled" | "failed");

        // Restore parent loop task metadata immediately so SQLite stays consistent,
        // without clobbering a cancelled or failed task back to `in_progress`.
        let restore_now = Utc::now();
        if task_stopped {
            let _ = query(
                "UPDATE teamwork_tasks SET assigned_role = ?, agent_connection_id = ?, config_options_json = ?, target_node_id = ?, use_worktree = ?, worktree_branch = NULL, output_schema_json = ?, outputs_json = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&before_task.assigned_role)
            .bind(&before_task.agent_connection_id)
            .bind(&before_task.config_options_json)
            .bind(&before_task.target_node_id)
            .bind(before_task.use_worktree)
            .bind(&before_task.output_schema_json)
            .bind(&before_task.outputs_json)
            .bind(&restore_now)
            .bind(&before_task.id)
            .execute(&self.db)
            .await;
        } else {
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'in_progress', assigned_role = ?, agent_connection_id = ?, config_options_json = ?, target_node_id = ?, use_worktree = ?, worktree_branch = NULL, output_schema_json = ?, outputs_json = ?, rework_feedback = NULL, completed_at = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'failed')",
            )
            .bind(&before_task.assigned_role)
            .bind(&before_task.agent_connection_id)
            .bind(&before_task.config_options_json)
            .bind(&before_task.target_node_id)
            .bind(before_task.use_worktree)
            .bind(&before_task.output_schema_json)
            .bind(&before_task.outputs_json)
            .bind(&restore_now)
            .bind(&before_task.id)
            .execute(&self.db)
            .await;
        }
        // Substep completion must never be surfaced as the parent loop task
        // completing: emit the restored parent row so UI status stays in_progress
        // between iterations.
        if let Ok(restored) = get_teamwork_task(&self.db, &before_task.id).await {
            emit_task_updated(self.sink.as_ref(), &restored);
        }

        let effective_status = if run_cancelled || after_task.status == "cancelled" {
            "cancelled".to_string()
        } else {
            outcome.status
        };

        Ok(LoopSubstepResult {
            status: effective_status,
            summary,
            outputs: reported_outputs,
            error,
            worker_session_id,
            worktree_branch,
            worktree_path,
            duration_ms: started.elapsed().as_millis() as u64,
            telemetry,
        })
    }
}

/// Strictly enforces the hard `1..=10` loop iteration cap (default `3`),
/// regardless of any tampered DB `loop_max_iterations` or `node_config_json` value.
pub fn resolve_effective_loop_max_iterations(
    task: &TeamworkTask,
    node_cfg: &WorkflowNodeConfig,
) -> u32 {
    if let Some(db_max) = task.loop_max_iterations {
        return db_max.clamp(MIN_LOOP_ITERATIONS as i64, MAX_LOOP_ITERATIONS as i64) as u32;
    }
    clamp_loop_max_iterations(node_cfg.max_iterations)
}

/// Normalizes evaluator verdicts case-insensitively.
/// Returns `Some(true)` for pass/approve verdicts, `Some(false)` for needs-fix/rework verdicts,
/// and `None` for unrecognized values.
pub fn parse_loop_verdict_pass(verdict: &str) -> Option<bool> {
    match verdict.trim().to_ascii_lowercase().as_str() {
        "pass" | "approve" | "approved" => Some(true),
        "needs_rework" | "needs_fix" | "reject" | "rejected" | "fail" | "failed" => Some(false),
        _ => None,
    }
}

fn extract_loop_findings(outputs: &BTreeMap<String, Value>) -> Vec<String> {
    let Some(val) = outputs.get("findings") else {
        return Vec::new();
    };
    match val {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_string())
                    }
                }
                Value::Null => None,
                other => Some(other.to_string()),
            })
            .collect(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Vec::new()
            } else {
                vec![trimmed.to_string()]
            }
        }
        _ => Vec::new(),
    }
}

fn post_fix_record_to_map(rec: &LoopPostFixCheckRecord) -> BTreeMap<String, Value> {
    let mut map = BTreeMap::new();
    map.insert("command".to_string(), json!(rec.command));
    map.insert("expect".to_string(), json!(rec.expect));
    map.insert("exit_code".to_string(), json!(rec.exit_code));
    map.insert("exitCode".to_string(), json!(rec.exit_code));
    map.insert("passed".to_string(), json!(rec.passed));
    map.insert("timed_out".to_string(), json!(rec.timed_out));
    map.insert("timedOut".to_string(), json!(rec.timed_out));
    map.insert("duration_ms".to_string(), json!(rec.duration_ms));
    map.insert("durationMs".to_string(), json!(rec.duration_ms));
    map.insert("stdout_tail".to_string(), json!(rec.stdout_tail));
    map.insert("stdout".to_string(), json!(rec.stdout_tail));
    map.insert("stderr_tail".to_string(), json!(rec.stderr_tail));
    map.insert("stderr".to_string(), json!(rec.stderr_tail));
    map.insert("detail".to_string(), json!(rec.detail));
    map
}

fn restore_loop_history_from_outputs(outputs_json: Option<&str>) -> Vec<LoopIterationRecord> {
    let Some(raw) = outputs_json.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    val.get("history")
        .cloned()
        .and_then(|h| serde_json::from_value::<Vec<LoopIterationRecord>>(h).ok())
        .unwrap_or_default()
}

/// Every ACP session a loop task ever dispatched: its current worker session plus
/// the evaluator/optimizer child sessions recorded in the iteration history. Used
/// for best-effort wakeup cleanup when the loop reaches a terminal or paused state.
fn loop_child_session_ids(task: &TeamworkTask, history: &[LoopIterationRecord]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(wsid) = task
        .worker_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ids.push(wsid.to_string());
    }
    let mut push_history = |records: &[LoopIterationRecord]| {
        for rec in records {
            for sid in [rec.evaluator_session_id.clone(), rec.optimizer_session_id.clone()]
                .into_iter()
                .flatten()
            {
                let trimmed = sid.trim().to_string();
                if !trimmed.is_empty() && !ids.contains(&trimmed) {
                    ids.push(trimmed);
                }
            }
        }
    };
    push_history(history);
    push_history(&restore_loop_history_from_outputs(task.outputs_json.as_deref()));
    ids
}

/// Best-effort: cancels pending scheduled wakeups on every session a loop task
/// dispatched (current worker session + iteration-history children) so a child's
/// self-scheduled wakeup can never resume a loop that already completed, failed,
/// was skipped, or was cancelled. Non-loop tasks are ignored.
async fn cancel_loop_child_wakeups(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    task: &TeamworkTask,
    history: &[LoopIterationRecord],
) {
    if task.node_kind != "loop" {
        return;
    }
    let session_ids = loop_child_session_ids(task, history);
    if session_ids.is_empty() {
        return;
    }
    let _ =
        crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(db, sink, &session_ids)
            .await;
}

fn build_loop_context_from_history(
    iteration: u32,
    max_iterations: u32,
    history: &[LoopIterationRecord],
) -> TemplateLoopContext {
    let mut ctx = TemplateLoopContext {
        iteration,
        max_iterations,
        ..Default::default()
    };
    if let Some(last) = history.last() {
        ctx.last_evaluator_outputs = last.evaluator_outputs.clone();
        ctx.previous_findings = last.findings.clone();
    }
    if let Some(last_check) = history
        .iter()
        .rev()
        .find_map(|entry| entry.post_fix_check.as_ref())
    {
        ctx.last_post_fix_check = post_fix_record_to_map(last_check);
        ctx.previous_check_stderr = if !last_check.stderr_tail.trim().is_empty() {
            last_check.stderr_tail.clone()
        } else if !last_check.passed {
            if !last_check.stdout_tail.trim().is_empty() {
                last_check.stdout_tail.clone()
            } else {
                last_check.detail.clone()
            }
        } else {
            String::new()
        };
        ctx.last_check_exit_code = Some(last_check.exit_code as i64);
    }
    ctx
}

fn aggregate_loop_telemetry(history: &[LoopIterationRecord]) -> (LoopSubstepTelemetry, u64) {
    let mut total = LoopSubstepTelemetry::default();
    let mut total_duration_ms: u64 = 0;
    for entry in history {
        total.accumulate(&entry.evaluator_telemetry);
        if let Some(ref opt_tel) = entry.optimizer_telemetry {
            total.accumulate(opt_tel);
        }
        if let Some(ref check) = entry.post_fix_check {
            total.tool_ms += check.duration_ms as i64;
        }
        total_duration_ms = total_duration_ms.saturating_add(entry.duration_ms);
    }
    (total, total_duration_ms)
}

fn loop_spec_actor_meta(spec: &LoopAgentSpec) -> (Option<String>, Option<String>, Option<String>) {
    let clean = |raw: Option<&str>| {
        raw.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let model = clean(spec.model.as_deref())
        .or_else(|| clean(spec.config_options.get("model").map(String::as_str)));
    (
        clean(spec.agent_connection_id.as_deref()),
        clean(spec.agent_name.as_deref()),
        model,
    )
}

fn set_loop_live_phase(
    obj: &mut serde_json::Map<String, Value>,
    phase: &str,
    started_at: &str,
    iteration: u32,
) {
    obj.insert("currentPhase".to_string(), json!(phase));
    obj.insert("phaseStartedAt".to_string(), json!(started_at));
    obj.insert("phaseIteration".to_string(), json!(iteration));
}

/// Re-reads the persisted `node_config_json` before each loop substep so
/// role-scoped agent/model switches apply to subsequent passes without
/// resetting loop progress.
async fn refresh_loop_runtime_specs(
    db: &Db,
    task_id: &str,
    evaluator_spec: &mut LoopAgentSpec,
    optimizer_spec: &mut Option<LoopAgentSpec>,
    pass_when: &mut Option<String>,
    post_fix_check: &mut Option<LoopCheckSpec>,
) {
    let Ok(fresh_task) = get_teamwork_task(db, task_id).await else {
        return;
    };
    let Some(fresh_cfg) = parse_workflow_node_config(fresh_task.node_config_json.as_deref())
    else {
        return;
    };
    if let Some(spec) = fresh_cfg.evaluator {
        *evaluator_spec = spec;
    }
    if let Some(spec) = fresh_cfg.optimizer {
        *optimizer_spec = Some(spec);
    }
    *pass_when = fresh_cfg.pass_when;
    *post_fix_check = fresh_cfg.post_fix_check;
}

fn build_loop_outputs_value(
    verdict: &str,
    passed: bool,
    exhausted: bool,
    iterations_used: u32,
    max_iterations: u32,
    findings: &[String],
    latest_evaluator_outputs: &BTreeMap<String, Value>,
    history: &[LoopIterationRecord],
) -> Value {
    let (telemetry, total_duration_ms) = aggregate_loop_telemetry(history);
    let last_post_fix_check = history
        .iter()
        .rev()
        .find_map(|entry| entry.post_fix_check.as_ref())
        .cloned();

    let mut map = serde_json::Map::new();
    for (k, v) in latest_evaluator_outputs {
        map.insert(k.clone(), v.clone());
    }
    map.insert("verdict".to_string(), json!(verdict));
    map.insert("passed".to_string(), json!(passed));
    map.insert("exhausted".to_string(), json!(exhausted));
    map.insert("findings".to_string(), json!(findings));
    map.insert("iterations".to_string(), json!(iterations_used));
    map.insert("iterationsUsed".to_string(), json!(iterations_used));
    map.insert("iterations_used".to_string(), json!(iterations_used));
    map.insert("maxIterations".to_string(), json!(max_iterations));
    map.insert("history".to_string(), json!(history));
    map.insert("telemetry".to_string(), json!(telemetry));
    map.insert("totalDurationMs".to_string(), json!(total_duration_ms));
    // Always expose `lastPostFixCheck`: validator and template seeding allow it for every
    // loop step, so a loop that never ran a post-fix check must resolve to `null` instead
    // of leaving downstream `${{ steps.<loop>.outputs.lastPostFixCheck }}` unresolved.
    map.insert("lastPostFixCheck".to_string(), json!(last_post_fix_check));
    Value::Object(map)
}

fn humanize_loop_workflow_slug(slug: &str) -> String {
    slug.split(['-', '_'])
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

#[allow(clippy::too_many_arguments)]
fn build_loop_exhausted_gate_payload(
    run: &TeamworkRun,
    task: &TeamworkTask,
    node_cfg: &WorkflowNodeConfig,
    iterations_used: u32,
    max_iterations: u32,
    last_verdict: &str,
    remaining_findings: &[String],
    latest_evaluator_outputs: &BTreeMap<String, Value>,
    history: &[LoopIterationRecord],
    created_at: chrono::DateTime<Utc>,
) -> Value {
    let last_post_fix_check = history
        .iter()
        .rev()
        .find_map(|entry| entry.post_fix_check.as_ref())
        .cloned();
    let reason = format!(
        "Review ⇄ Fix Loop reached maximum iterations ({}/{}) with last verdict '{}'.",
        iterations_used, max_iterations, last_verdict
    );
    let summary = format!(
        "Review ⇄ Fix Loop exhausted ({}/{} iterations; last verdict: {})",
        iterations_used, max_iterations, last_verdict
    );
    let prompt = format!(
        "Review ⇄ Fix Loop '{}' ({}) exhausted {}/{} iteration(s) (last verdict: '{}'). Inspect the remaining findings and iteration history, then choose Approve & Continue or Abort.",
        task.task_key, task.title, iterations_used, max_iterations, last_verdict
    );
    let workflow_name = task
        .node_config_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| {
            v.get("workflowName")
                .and_then(|n| n.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .or_else(|| {
            run.workflow_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(humanize_loop_workflow_slug)
        })
        .or_else(|| {
            let trimmed = run.goal_prompt.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.chars().take(80).collect())
            }
        });
    let stage_id = (!node_cfg.stage_id.trim().is_empty()).then(|| node_cfg.stage_id.clone());
    let stage_name = (!node_cfg.stage_name.trim().is_empty()).then(|| node_cfg.stage_name.clone());

    let mut upstream_outputs = serde_json::Map::new();
    for (k, v) in latest_evaluator_outputs {
        upstream_outputs.insert(k.clone(), v.clone());
    }
    upstream_outputs.insert("verdict".to_string(), json!(last_verdict));
    upstream_outputs.insert("findings".to_string(), json!(remaining_findings));
    upstream_outputs.insert("iterationsUsed".to_string(), json!(iterations_used));
    upstream_outputs.insert("maxIterations".to_string(), json!(max_iterations));
    upstream_outputs.insert(
        "lastPostFixCheck".to_string(),
        match &last_post_fix_check {
            Some(check) => json!(check),
            None => Value::Null,
        },
    );

    let mut summary_pills = vec![json!({
        "stepId": task.task_key,
        "kind": "loop",
        "label": format!("Review ⇄ Fix Loop ({}/{})", iterations_used, max_iterations),
        "tone": "warning",
        "detail": reason,
        "verdict": last_verdict,
        "iteration": iterations_used as i64,
        "maxIterations": max_iterations as i64,
    })];
    if let Some(ref check) = last_post_fix_check {
        summary_pills.push(json!({
            "stepId": format!("{}:postFixCheck", task.task_key),
            "kind": "check",
            "label": if check.passed {
                format!("Post-Fix Shell Check · Exit {}", check.exit_code)
            } else {
                format!("Post-Fix Shell Check failed · Exit {}", check.exit_code)
            },
            "tone": if check.passed { "passed" } else { "failed" },
            "detail": check.detail,
            "exitCode": check.exit_code,
        }));
    }

    json!({
        // #368 / WorkflowGatePayload contract fields (camelCase)
        "runId": run.id,
        "taskId": task.id,
        "taskKey": task.task_key,
        "sessionId": run.session_id,
        "workflowId": run.workflow_id,
        "workflowSlug": run.workflow_slug,
        "workflowName": workflow_name,
        "stageId": stage_id,
        "stageName": stage_name,
        "title": format!("Human Gate: {} (Loop Exhausted)", task.title),
        "prompt": prompt,
        "summary": summary,
        "previewArtifacts": [],
        "upstreamOutputs": Value::Object(upstream_outputs),
        "summaryPills": summary_pills,
        "availableActions": {
            "approve": {
                "enabled": true,
                "label": "Approve & Continue"
            },
            "requestChanges": {
                "enabled": false,
                "label": "Request Changes"
            },
            "abort": {
                "enabled": true,
                "label": "Abort"
            }
        },
        "createdAt": created_at.to_rfc3339(),
        // Additive loop-specific metadata for Wave 4 Loop Inspector & telemetry
        "kind": "loop_exhausted",
        "stepId": task.task_key,
        "reason": reason,
        "iteration": iterations_used,
        "maxIterations": max_iterations,
        "lastVerdict": last_verdict,
        "remainingFindings": remaining_findings,
        "lastPostFixCheck": last_post_fix_check,
        "history": history,
        "options": [
            {
                "id": "approve",
                "label": "Approve & Continue",
                "next": "continue",
                "description": "Accept the current integration worktree state and unblock downstream stages."
            },
            {
                "id": "abort",
                "label": "Abort",
                "next": "cancel",
                "description": "Stop this workflow run without continuing downstream stages."
            }
        ],
        "actions": {
            "approve": {
                "label": "Approve & Continue",
                "next": "continue"
            },
            "reject": {
                "label": "Abort",
                "next": "cancel"
            },
            "abort": {
                "label": "Abort",
                "next": "cancel"
            }
        }
    })
}

fn sanitize_loop_branch_segment(raw: &str) -> String {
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
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "loop".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Grace added to a `postFixCheck` timeout before its lock file is treated as
/// stale: a live holder is always killed by the check timeout itself and
/// releases via `Drop`, so an older lock belongs to a dead or crashed holder.
pub const POST_FIX_CHECK_LOCK_STALE_GRACE_SECS: u64 = 60;

/// Path of the exclusive `postFixCheck` lease for a loop task, scoped to the run's
/// artifact directory so two post-fix renders can never share canonical paths.
pub fn post_fix_check_lease_path(run_id: &str, task_key: &str) -> PathBuf {
    teamwork_run_artifacts_dir(run_id)
        .join("locks")
        .join(format!(
            "{}.postfix-check.lock",
            sanitize_loop_branch_segment(task_key)
        ))
}

/// Exclusive on-disk lease around a loop `postFixCheck` shell command.
///
/// Promo-run failure mode this prevents: the engine's `postFixCheck` render and a
/// fixer-started detached render writing the same canonical artifact paths
/// concurrently (truncated MP4, `moov atom not found`). The lease is released on
/// drop (success, error, panic, or timeout) and stale locks left by crashed
/// holders are stolen after `timeout_secs + grace`.
#[derive(Debug)]
pub struct PostFixCheckLease {
    path: PathBuf,
}

impl PostFixCheckLease {
    /// Acquires the lease, failing with a clear message when another live run holds it.
    pub fn acquire(run_id: &str, task_key: &str, timeout_secs: u64) -> Result<Self, String> {
        let path = post_fix_check_lease_path(run_id, task_key);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create postFixCheck lease directory: {}", e))?;
        }
        let stale_after =
            Duration::from_secs(timeout_secs.saturating_add(POST_FIX_CHECK_LOCK_STALE_GRACE_SECS));
        for _attempt in 0..2 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => {
                    let holder = json!({
                        "pid": std::process::id(),
                        "runId": run_id,
                        "taskId": task_key,
                        "acquiredAt": Utc::now().to_rfc3339(),
                    });
                    let _ = std::io::Write::write_all(
                        &mut file,
                        serde_json::to_string(&holder)
                            .unwrap_or_default()
                            .as_bytes(),
                    );
                    return Ok(Self { path });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if is_stale_post_fix_check_lease(&path, stale_after) {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                    let holder = std::fs::read_to_string(&path).unwrap_or_default();
                    let holder = holder.trim();
                    return Err(format!(
                        "postFixCheck lease for loop task '{}' is held by another live run ({}); concurrent post-fix checks are not allowed. Holder: {}",
                        task_key,
                        path.display(),
                        if holder.is_empty() {
                            "unknown".to_string()
                        } else {
                            holder.to_string()
                        }
                    ));
                }
                Err(err) => {
                    return Err(format!(
                        "Failed to acquire postFixCheck lease for loop task '{}': {}",
                        task_key, err
                    ));
                }
            }
        }
        Err(format!(
            "postFixCheck lease for loop task '{}' could not be acquired",
            task_key
        ))
    }
}

impl Drop for PostFixCheckLease {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn is_stale_post_fix_check_lease(path: &Path, stale_after: Duration) -> bool {
    std::fs::metadata(path)
        .map(|meta| {
            meta.modified()
                .map(|modified| {
                    modified
                        .elapsed()
                        .map(|age| age > stale_after)
                        .unwrap_or(true)
                })
                .unwrap_or(true)
        })
        .unwrap_or(false)
}

/// Standard engine guidance appended to loop optimizer (fixer) prompts whenever the
/// loop declares a `postFixCheck`. The engine owns the post-turn verification run,
/// so the fixer must not compete with it (detached renders, canonical artifact
/// paths, wakeup-based waiting on long renders). Additive: authored prompts keep
/// working unchanged.
pub const LOOP_OPTIMIZER_POST_FIX_CHECK_GUIDANCE: &str = "[Helix Workflow Engine] This loop runs a `postFixCheck` verification command after your turn ends, and the engine owns that final verification run. Do not start detached or background processes (no Start-Process, nohup, Windows Scheduled Task, or trailing `&`), do not write the postFixCheck's canonical output paths, and do not schedule wakeups to wait on long renders. Run only quick synchronous checks needed to develop your fix, then call `teamwork_report_task_result`; the engine re-runs the canonical verification itself.";

/// Appends [`LOOP_OPTIMIZER_POST_FIX_CHECK_GUIDANCE`] to an interpolated optimizer
/// prompt when (and only when) the loop has a non-empty `postFixCheck` command.
pub fn with_post_fix_check_optimizer_guidance(
    prompt: String,
    check: Option<&LoopCheckSpec>,
) -> String {
    let Some(check) = check else {
        return prompt;
    };
    if check.command.trim().is_empty() {
        return prompt;
    }
    format!(
        "{}\n\n{}",
        prompt, LOOP_OPTIMIZER_POST_FIX_CHECK_GUIDANCE
    )
}

async fn auto_commit_and_merge_loop_fixer_worktree(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    run: &TeamworkRun,
    task: &TeamworkTask,
    iteration: u32,
    branch: &str,
    worktree_path_hint: Option<&str>,
    worker_session_id: Option<&str>,
) -> Result<bool, String> {
    let target_dir = resolve_run_working_dir(db, run).await?;
    let mut resolved_wt_path = worktree_path_hint
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).exists())
        .map(str::to_string);

    if resolved_wt_path.is_none() {
        let td = target_dir.clone();
        let br = branch.to_string();
        resolved_wt_path = tokio::task::spawn_blocking(move || {
            find_worktree_path_for_branch(&td, &br).filter(|p| Path::new(p).exists())
        })
        .await
        .ok()
        .flatten();
    }

    if let Some(wt_dir) = resolved_wt_path.clone() {
        let commit_msg = format!(
            "chore(teamwork): auto-commit {} fix iteration {} ({})",
            task.task_key,
            iteration,
            task.title.trim()
        );
        let committed =
            tokio::task::spawn_blocking(move || auto_commit_worktree_dir(&wt_dir, &commit_msg))
                .await
                .map_err(|e| format!("Fixer worktree auto-commit task join error: {}", e))??;
        if committed {
            let _ = add_teamwork_note(
                db,
                sink,
                run.id.clone(),
                Some(task.id.clone()),
                "system".to_string(),
                "Orchestrator".to_string(),
                "status".to_string(),
                format!(
                    "Auto-committed fixer worktree edits for {} (iteration {}) onto branch `{}`.",
                    task.task_key, iteration, branch
                ),
            )
            .await;
        }
    }

    let commit_msg = format!(
        "Merge Review ⇄ Fix Loop {} iteration {} ({})",
        task.task_key, iteration, branch
    );
    let resolver = acp_manager
        .map(|mgr| AcpMergeConflictResolver::new(sink.cloned(), db.clone(), mgr.clone(), run.clone()));
    let max_attempts = if resolver.is_some() {
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS
    } else {
        0
    };

    let (outcome, resolved_conflicts) = merge_branch_with_optional_conflict_resolution(
        &target_dir,
        &run.id,
        task,
        branch,
        &commit_msg,
        resolver.as_ref().map(|r| r as &dyn MergeConflictResolver),
        max_attempts,
    )
    .await?;

    match outcome {
        WorktreeMergeOutcome::Merged { already_merged } => {
            verify_merged_and_clean_before_persisting(
                &target_dir,
                branch,
                resolved_wt_path.as_deref(),
            )
            .await?;

            if let Some(wt_path) = resolved_wt_path {
                let td = target_dir.clone();
                let br = branch.to_string();
                let cleanup_res = tokio::task::spawn_blocking(move || {
                    crate::worktree::cleanup_worktree_if_safe(&td, &wt_path, Some(&br), true, true)
                })
                .await
                .ok()
                .and_then(Result::ok);
                if matches!(
                    cleanup_res,
                    Some(
                        crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                            | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
                    )
                ) {
                    if let Some(wsid) = worker_session_id.filter(|s| !s.trim().is_empty()) {
                        let _ = query(
                            "UPDATE sessions SET worktree_path = NULL, updated_at = ? WHERE id = ?",
                        )
                        .bind(&Utc::now())
                        .bind(wsid)
                        .execute(db)
                        .await;
                    }
                }
            }

            let note_msg = if already_merged {
                format!(
                    "Fixer worktree branch `{}` for {} (iteration {}) had no new commits to merge.",
                    branch, task.task_key, iteration
                )
            } else if resolved_conflicts {
                format!(
                    "Resolved merge conflicts and merged fixer worktree branch `{}` for {} (iteration {}) into integration worktree.",
                    branch, task.task_key, iteration
                )
            } else {
                format!(
                    "Merged fixer worktree branch `{}` for {} (iteration {}) into integration worktree.",
                    branch, task.task_key, iteration
                )
            };
            let _ = add_teamwork_note(
                db,
                sink,
                run.id.clone(),
                Some(task.id.clone()),
                "loop".to_string(),
                format!("Review ⇄ Fix Loop ({})", task.task_key),
                "status".to_string(),
                note_msg,
            )
            .await;
            Ok(!already_merged)
        }
        WorktreeMergeOutcome::Conflict { message, .. } => Err(message),
    }
}

async fn fail_loop_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    task_id: &str,
    task_key: &str,
    loop_iteration: u32,
    max_iterations: u32,
    outputs_json: Option<String>,
    summary: String,
    feedback: String,
) -> String {
    let now = Utc::now();
    let _ = query(
        "UPDATE teamwork_tasks SET status = 'failed', loop_iteration = ?, loop_max_iterations = ?, outputs_json = COALESCE(?, outputs_json), gate_payload_json = NULL, result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(loop_iteration as i64)
    .bind(max_iterations as i64)
    .bind(&outputs_json)
    .bind(&summary)
    .bind(&feedback)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .bind(task_id)
    .execute(db)
    .await;
    if let Ok(updated) = get_teamwork_task(db, task_id).await {
        emit_task_updated(sink, &updated);
        cancel_loop_child_wakeups(db, sink, &updated, &[]).await;
    }
    let _ = add_teamwork_note(
        db,
        sink,
        run_id.to_string(),
        Some(task_id.to_string()),
        "loop".to_string(),
        format!("Review ⇄ Fix Loop ({})", task_key),
        "status".to_string(),
        feedback,
    )
    .await;
    task_id.to_string()
}

#[allow(clippy::too_many_arguments)]
async fn trigger_loop_exhausted(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    run: &TeamworkRun,
    task: &TeamworkTask,
    node_cfg: &WorkflowNodeConfig,
    policy: LoopExhaustedPolicy,
    iterations_used: u32,
    max_iterations: u32,
    last_verdict: &str,
    remaining_findings: &[String],
    latest_evaluator_outputs: &BTreeMap<String, Value>,
    history: &[LoopIterationRecord],
) -> String {
    let outputs_val = build_loop_outputs_value(
        last_verdict,
        false,
        true,
        iterations_used,
        max_iterations,
        remaining_findings,
        latest_evaluator_outputs,
        history,
    );
    let outputs_json = serde_json::to_string(&outputs_val).ok();
    let now = Utc::now();

    match policy {
        LoopExhaustedPolicy::HumanGate => {
            let gate_payload = build_loop_exhausted_gate_payload(
                run,
                task,
                node_cfg,
                iterations_used,
                max_iterations,
                last_verdict,
                remaining_findings,
                latest_evaluator_outputs,
                history,
                now,
            );
            let gate_payload_json = serde_json::to_string(&gate_payload).ok();
            let summary = format!(
                "Human Gate required: Review ⇄ Fix Loop exhausted ({}/{} iterations; last verdict: {})",
                iterations_used, max_iterations, last_verdict
            );
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'awaiting_gate', loop_iteration = ?, loop_max_iterations = ?, outputs_json = ?, gate_payload_json = ?, result_summary = ?, rework_feedback = NULL, started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(iterations_used as i64)
            .bind(max_iterations as i64)
            .bind(&outputs_json)
            .bind(&gate_payload_json)
            .bind(&summary)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .execute(db)
            .await;

            if let Ok(updated) = get_teamwork_task(db, &task.id).await {
                emit_task_updated(sink, &updated);
                cancel_loop_child_wakeups(db, sink, &updated, history).await;
            }
            let findings_note = if remaining_findings.is_empty() {
                "none reported".to_string()
            } else {
                remaining_findings.join("; ")
            };
            let _ = add_teamwork_note(
                db,
                sink,
                run.id.clone(),
                Some(task.id.clone()),
                "loop".to_string(),
                format!("Review ⇄ Fix Loop ({})", task.task_key),
                "status".to_string(),
                format!(
                    "Review ⇄ Fix Loop `{}` reached max iterations ({}/{}) with verdict `{}` and escalated to Human Gate. Remaining findings: {}",
                    task.task_key, iterations_used, max_iterations, last_verdict, findings_note
                ),
            )
            .await;

            let project_id = resolve_session_project_id(db, &run.session_id).await;
            if let Ok(typed_payload) =
                serde_json::from_value::<WorkflowGatePayload>(gate_payload)
            {
                emit_workflow_gate_awaiting(sink, &typed_payload, project_id.as_deref());
                if let Some(acp) = acp_manager {
                    crate::workflows::webhooks::spawn_workflow_outbound_event(
                        db.clone(),
                        Arc::clone(&acp.secret_store),
                        crate::workflows::webhooks::WORKFLOW_EVENT_GATE_AWAITING,
                        run.clone(),
                        Some(task.id.clone()),
                        serde_json::to_value(&typed_payload).unwrap_or_else(|_| json!({})),
                    );
                }
            }
            crate::notifications::emit_inbox_updated(
                sink,
                "workflow_gate_awaiting",
                project_id.as_deref(),
                Some(&run.session_id),
            );
            if let Some(acp) = acp_manager {
                emit_project_activity_for_session(db, acp, sink, &run.session_id).await;
            }
            task.id.clone()
        }
        LoopExhaustedPolicy::Fail => {
            let findings_preview = if remaining_findings.is_empty() {
                "none reported".to_string()
            } else {
                remaining_findings.join("; ")
            };
            let summary = format!(
                "Review ⇄ Fix Loop exhausted ({}/{} iterations; last verdict: {})",
                iterations_used, max_iterations, last_verdict
            );
            let diagnostic = format!(
                "Review ⇄ Fix Loop `{}` exhausted maximum iterations ({}/{}); last verdict: {}; remaining findings: {}",
                task.task_key, iterations_used, max_iterations, last_verdict, findings_preview
            );
            let already_failed = get_teamwork_task(db, &task.id)
                .await
                .is_ok_and(|t| t.status == "failed");
            let failed_task_id = fail_loop_task(
                db,
                sink,
                &run.id,
                &task.id,
                &task.task_key,
                iterations_used,
                max_iterations,
                outputs_json,
                summary.clone(),
                diagnostic.clone(),
            )
            .await;
            if !already_failed {
                if let Some(acp) = acp_manager {
                    crate::captain::notify_captain_teamwork_step_failure(
                        db,
                        acp,
                        sink,
                        &crate::captain::CaptainStepFailure {
                            child_session_id: &run.session_id,
                            run_id: &run.id,
                            task_id: &task.id,
                            task_key: &task.task_key,
                            title: &task.title,
                            node_kind: &task.node_kind,
                            headline: &summary,
                            detail: &diagnostic,
                            exit_code: None,
                            retry_count: task.retry_count,
                            max_retries: task.max_retries,
                        },
                    )
                    .await;
                }
            }
            failed_task_id
        }
    }
}

fn collect_loop_output_search_roots(
    run: &TeamworkRun,
    working_dir: Option<&str>,
    substep_worktree_path: Option<&str>,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_if_exists = |candidate: Option<&str>| {
        if let Some(p) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
            let pb = PathBuf::from(p);
            if pb.exists() && !roots.contains(&pb) {
                roots.push(pb);
            }
        }
    };
    push_if_exists(substep_worktree_path);
    push_if_exists(run.integration_worktree_path.as_deref());
    push_if_exists(working_dir);
    let artifacts_dir = teamwork_run_artifacts_dir(&run.id);
    if artifacts_dir.exists() && !roots.contains(&artifacts_dir) {
        roots.push(artifacts_dir);
    }
    roots
}

async fn wait_for_cancel_signal(cancel_rx: &mut watch::Receiver<bool>) {
    loop {
        if *cancel_rx.borrow() {
            return;
        }
        if cancel_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn is_loop_cancelled(
    db: &Db,
    run_id: &str,
    task_id: &str,
    cancel_rx: Option<&watch::Receiver<bool>>,
) -> bool {
    if cancel_rx.is_some_and(|rx| *rx.borrow()) {
        return true;
    }
    if get_teamwork_run(db, run_id)
        .await
        .is_ok_and(|r| r.status == "cancelled")
    {
        return true;
    }
    get_teamwork_task(db, task_id)
        .await
        .is_ok_and(|t| t.status == "cancelled")
}

async fn await_or_cancel<T, F>(
    fut: F,
    cancel_rx: Option<&mut watch::Receiver<bool>>,
) -> Option<T>
where
    F: std::future::Future<Output = T>,
{
    match cancel_rx {
        Some(rx) => {
            if *rx.borrow() {
                return None;
            }
            tokio::select! {
                biased;
                _ = wait_for_cancel_signal(rx) => None,
                res = fut => Some(res),
            }
        }
        None => Some(fut.await),
    }
}

/// Executes a bounded Evaluator-Optimizer (`Review ⇄ Fix`) loop task using an injectable
/// `LoopSubstepRunner`. Uses real SQLite persistence, real template interpolation, real
/// `postFixCheck` execution via `run_shell_check_command`, and real git worktree auto-commit
/// and auto-merge.
#[allow(clippy::too_many_arguments)]
pub async fn execute_loop_task_with_runner(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Option<Arc<AcpSessionManager>>,
    run: TeamworkRun,
    cfg: TeamworkRunConfig,
    initial_task: TeamworkTask,
    runner: Arc<dyn LoopSubstepRunner>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
) -> String {
    let task_id = initial_task.id.clone();
    if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
        return task_id;
    }
    let task = get_teamwork_task(&db, &task_id)
        .await
        .unwrap_or(initial_task);

    let Some(node_cfg) = parse_workflow_node_config(task.node_config_json.as_deref()) else {
        let msg = format!(
            "Review ⇄ Fix Loop '{}' is missing valid workflow node configuration.",
            task.task_key
        );
        return fail_loop_task(
            &db,
            sink.as_ref(),
            &run.id,
            &task_id,
            &task.task_key,
            task.loop_iteration.max(0) as u32,
            clamp_loop_max_iterations(None),
            None,
            msg.clone(),
            msg,
        )
        .await;
    };

    let max_iterations = resolve_effective_loop_max_iterations(&task, &node_cfg);
    let on_exhausted = node_cfg
        .on_exhausted
        .unwrap_or(LoopExhaustedPolicy::HumanGate);

    let Some(mut evaluator_spec) = node_cfg.evaluator.clone() else {
        let msg = format!(
            "Review ⇄ Fix Loop '{}' is missing its `evaluator` step configuration.",
            task.task_key
        );
        return fail_loop_task(
            &db,
            sink.as_ref(),
            &run.id,
            &task_id,
            &task.task_key,
            task.loop_iteration.max(0) as u32,
            max_iterations,
            None,
            msg.clone(),
            msg,
        )
        .await;
    };

    if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
        return task_id;
    }

    // Persist clamped `loop_max_iterations` and `in_progress` status immediately.
    let start_now = Utc::now();
    let _ = query(
        "UPDATE teamwork_tasks SET status = 'in_progress', loop_max_iterations = ?, started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ? AND status != 'cancelled'",
    )
    .bind(max_iterations as i64)
    .bind(&start_now)
    .bind(&start_now)
    .bind(&task_id)
    .execute(&db)
    .await;

    // Restore persisted iteration count and history from SQLite so restarts never reset
    // `loop_iteration` to 0 or exceed `max_iterations`.
    let persisted_iter = u32::try_from(task.loop_iteration.max(0)).unwrap_or(u32::MAX);
    let mut history = restore_loop_history_from_outputs(task.outputs_json.as_deref());

    if persisted_iter >= max_iterations {
        let (last_verdict, remaining_findings, latest_eval_outputs) = match history.last() {
            Some(last) => (
                last.verdict.clone(),
                last.findings.clone(),
                last.evaluator_outputs.clone(),
            ),
            None => (
                "needs_rework".to_string(),
                Vec::new(),
                BTreeMap::new(),
            ),
        };
        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }
        return trigger_loop_exhausted(
            &db,
            sink.as_ref(),
            acp_manager.as_ref(),
            &run,
            &task,
            &node_cfg,
            on_exhausted,
            persisted_iter.min(max_iterations),
            max_iterations,
            &last_verdict,
            &remaining_findings,
            &latest_eval_outputs,
            &history,
        )
        .await;
    }

    let start_iter = persisted_iter.saturating_add(1).max(MIN_LOOP_ITERATIONS);
    let mut loop_ctx = build_loop_context_from_history(start_iter, max_iterations, &history);
    let mut optimizer_spec: Option<LoopAgentSpec> = node_cfg.optimizer.clone();
    let mut pass_when: Option<String> = node_cfg.pass_when.clone();
    let mut post_fix_check_spec: Option<LoopCheckSpec> = node_cfg.post_fix_check.clone();

    for iter in start_iter..=max_iterations {
        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        let iter_started_at = Utc::now();
        let iter_started_instant = Instant::now();
        loop_ctx.iteration = iter;
        loop_ctx.max_iterations = max_iterations;

        // Pick up role-scoped agent/model switches before each pass without
        // resetting loop progress.
        refresh_loop_runtime_specs(
            &db,
            &task_id,
            &mut evaluator_spec,
            &mut optimizer_spec,
            &mut pass_when,
            &mut post_fix_check_spec,
        )
        .await;

        // Persist `loop_iteration` AND the live evaluator phase before running the
        // evaluator so crashes never lose progress and the UI never shows stale
        // pass/verdict data from the previous iteration while pass N is starting.
        let phase_started_at = iter_started_at.to_rfc3339();
        let mut live_start_outputs = build_loop_outputs_value(
            "",
            false,
            false,
            iter,
            max_iterations,
            &[],
            &BTreeMap::new(),
            &history,
        );
        if let Some(obj) = live_start_outputs.as_object_mut() {
            obj.insert("verdict".to_string(), Value::Null);
            obj.insert("passed".to_string(), Value::Null);
            obj.insert("findings".to_string(), json!([]));
            set_loop_live_phase(obj, "evaluator", &phase_started_at, iter);
        }
        let live_start_outputs_json = serde_json::to_string(&live_start_outputs).ok();
        let _ = query(
            "UPDATE teamwork_tasks SET status = 'in_progress', loop_iteration = ?, loop_max_iterations = ?, outputs_json = ?, completed_at = NULL, updated_at = ? WHERE id = ? AND status != 'cancelled'",
        )
        .bind(iter as i64)
        .bind(max_iterations as i64)
        .bind(&live_start_outputs_json)
        .bind(&iter_started_at)
        .bind(&task_id)
        .execute(&db)
        .await;
        if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
            emit_task_updated(sink.as_ref(), &updated);
        }

        let all_tasks = list_teamwork_tasks(&db, &run.id).await.unwrap_or_default();
        let working_dir = resolve_check_working_dir(&db, &run).await.ok().flatten();
        let mut eval_template_ctx =
            TemplateContext::from_run_and_tasks(&run, &all_tasks, working_dir.as_deref());
        eval_template_ctx.loop_ctx = Some(loop_ctx.clone());

        let evaluator_prompt = match interpolate_template(&evaluator_spec.prompt, &eval_template_ctx)
        {
            Ok(p) => p,
            Err(err) => {
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' evaluator prompt interpolation failed (iteration {}/{}): {}",
                    task.task_key, iter, max_iterations, err
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    "failed",
                    false,
                    false,
                    iter,
                    max_iterations,
                    &loop_ctx.previous_findings,
                    &loop_ctx.last_evaluator_outputs,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        };

        let eval_schema_json = if evaluator_spec.outputs.is_empty() {
            None
        } else {
            serde_json::to_string(&evaluator_spec.outputs).ok()
        };
        let eval_use_worktree = evaluator_spec.use_worktree.unwrap_or(false);
        let eval_branch = if eval_use_worktree {
            let short_run = &run.id[..8.min(run.id.len())];
            Some(format!(
                "helix/tw-{}-{}-eval-{}",
                short_run,
                sanitize_loop_branch_segment(&task.task_key),
                iter
            ))
        } else {
            None
        };

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        let Some(eval_substep_outcome) = await_or_cancel(
            runner.run_substep(LoopSubstepRequest {
                run: run.clone(),
                cfg: cfg.clone(),
                parent_task: task.clone(),
                phase: LoopSubstepPhase::Evaluator,
                iteration: iter,
                max_iterations,
                spec: evaluator_spec.clone(),
                interpolated_prompt: evaluator_prompt,
                loop_context: loop_ctx.clone(),
                working_dir: working_dir.clone(),
                output_schema_json: eval_schema_json,
                use_worktree: eval_use_worktree,
                worktree_branch: eval_branch,
            }),
            cancel_rx.as_mut(),
        )
        .await
        else {
            return task_id;
        };

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        let eval_res = match eval_substep_outcome {
            Ok(r) => r,
            Err(err) => {
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' evaluator execution failed (iteration {}/{}): {}",
                    task.task_key, iter, max_iterations, err
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    "failed",
                    false,
                    false,
                    iter,
                    max_iterations,
                    &loop_ctx.previous_findings,
                    &loop_ctx.last_evaluator_outputs,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        };

        if eval_res.status == "cancelled" {
            if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
                return task_id;
            }
            let detail = eval_res
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&eval_res.summary);
            let msg = format!(
                "Review ⇄ Fix Loop '{}' evaluator cancelled (iteration {}/{}): {}",
                task.task_key, iter, max_iterations, detail
            );
            let out_json = serde_json::to_string(&build_loop_outputs_value(
                "cancelled",
                false,
                false,
                iter,
                max_iterations,
                &loop_ctx.previous_findings,
                &loop_ctx.last_evaluator_outputs,
                &history,
            ))
            .ok();
            return fail_loop_task(
                &db,
                sink.as_ref(),
                &run.id,
                &task_id,
                &task.task_key,
                iter,
                max_iterations,
                out_json,
                msg.clone(),
                msg,
            )
            .await;
        }

        if eval_res.status == "failed" {
            let detail = eval_res
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&eval_res.summary);
            let msg = format!(
                "Review ⇄ Fix Loop '{}' evaluator failed (iteration {}/{}): {}",
                task.task_key, iter, max_iterations, detail
            );
            let out_json = serde_json::to_string(&build_loop_outputs_value(
                "failed",
                false,
                false,
                iter,
                max_iterations,
                &loop_ctx.previous_findings,
                &loop_ctx.last_evaluator_outputs,
                &history,
            ))
            .ok();
            return fail_loop_task(
                &db,
                sink.as_ref(),
                &run.id,
                &task_id,
                &task.task_key,
                iter,
                max_iterations,
                out_json,
                msg.clone(),
                msg,
            )
            .await;
        }

        // Normalize evaluator outputs; if an agent called `needs_rework` without an explicit
        // `verdict`, synthesize `verdict = "needs_rework"` and findings from its feedback/summary.
        let mut raw_eval_outputs = eval_res
            .outputs
            .clone()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
        if eval_res.status == "needs_rework" {
            if let Some(obj) = raw_eval_outputs.as_object_mut() {
                obj.entry("verdict".to_string())
                    .or_insert_with(|| json!("needs_rework"));
                if !obj.contains_key("findings") {
                    let fb = eval_res
                        .error
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(eval_res.summary.trim());
                    if !fb.is_empty() {
                        obj.insert("findings".to_string(), json!([fb]));
                    }
                }
            }
        }

        if !evaluator_spec.outputs.is_empty() {
            let search_roots = collect_loop_output_search_roots(
                &run,
                working_dir.as_deref(),
                eval_res.worktree_path.as_deref(),
            );
            if let Err(violations) =
                validate_step_outputs(&raw_eval_outputs, &evaluator_spec.outputs, &search_roots)
            {
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' evaluator outputs failed schema validation (iteration {}/{}): {}",
                    task.task_key,
                    iter,
                    max_iterations,
                    violations.join("; ")
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    "failed",
                    false,
                    false,
                    iter,
                    max_iterations,
                    &loop_ctx.previous_findings,
                    &loop_ctx.last_evaluator_outputs,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        }

        let eval_outputs_map: BTreeMap<String, Value> = match raw_eval_outputs.as_object() {
            Some(obj) => obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            None => {
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' evaluator outputs must be a JSON object (iteration {}/{}).",
                    task.task_key, iter, max_iterations
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    "failed",
                    false,
                    false,
                    iter,
                    max_iterations,
                    &loop_ctx.previous_findings,
                    &loop_ctx.last_evaluator_outputs,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        };

        let findings = extract_loop_findings(&eval_outputs_map);
        let raw_verdict = eval_outputs_map
            .get("verdict")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // Update loop_ctx with the latest evaluator outputs before evaluating `passWhen` or fixer prompt.
        loop_ctx.last_evaluator_outputs = eval_outputs_map.clone();
        loop_ctx.previous_findings = findings.clone();

        let (passed, verdict_label) = if let Some(pass_expr) = pass_when
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut pass_ctx = eval_template_ctx.clone();
            pass_ctx.loop_ctx = Some(loop_ctx.clone());
            match evaluate_when_expr(pass_expr, &pass_ctx) {
                Ok(is_pass) => {
                    let label = raw_verdict.unwrap_or_else(|| {
                        if is_pass {
                            "pass".to_string()
                        } else {
                            "needs_rework".to_string()
                        }
                    });
                    (is_pass, label)
                }
                Err(err) => {
                    let msg = format!(
                        "Review ⇄ Fix Loop '{}' passWhen expression `{}` failed (iteration {}/{}): {}",
                        task.task_key, pass_expr, iter, max_iterations, err
                    );
                    let out_json = serde_json::to_string(&build_loop_outputs_value(
                        "failed",
                        false,
                        false,
                        iter,
                        max_iterations,
                        &findings,
                        &eval_outputs_map,
                        &history,
                    ))
                    .ok();
                    return fail_loop_task(
                        &db,
                        sink.as_ref(),
                        &run.id,
                        &task_id,
                        &task.task_key,
                        iter,
                        max_iterations,
                        out_json,
                        msg.clone(),
                        msg,
                    )
                    .await;
                }
            }
        } else {
            let Some(ref v) = raw_verdict else {
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' evaluator must return a structured `verdict` output (pass/approve or needs_rework/needs_fix) on iteration {}/{}.",
                    task.task_key, iter, max_iterations
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    "failed",
                    false,
                    false,
                    iter,
                    max_iterations,
                    &findings,
                    &eval_outputs_map,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            };
            match parse_loop_verdict_pass(v) {
                Some(is_pass) => (is_pass, v.clone()),
                None => {
                    let msg = format!(
                        "Review ⇄ Fix Loop '{}' evaluator returned unrecognized verdict '{}' (expected pass, approve, approved, needs_rework, needs_fix, reject, or fail) on iteration {}/{}.",
                        task.task_key, v, iter, max_iterations
                    );
                    let out_json = serde_json::to_string(&build_loop_outputs_value(
                        "failed",
                        false,
                        false,
                        iter,
                        max_iterations,
                        &findings,
                        &eval_outputs_map,
                        &history,
                    ))
                    .ok();
                    return fail_loop_task(
                        &db,
                        sink.as_ref(),
                        &run.id,
                        &task_id,
                        &task.task_key,
                        iter,
                        max_iterations,
                        out_json,
                        msg.clone(),
                        msg,
                    )
                    .await;
                }
            }
        };

        let (eval_agent_id, eval_agent_name, eval_model) = loop_spec_actor_meta(&evaluator_spec);
        let mut iter_record = LoopIterationRecord {
            iteration: iter,
            started_at: iter_started_at.to_rfc3339(),
            completed_at: Utc::now().to_rfc3339(),
            verdict: verdict_label.clone(),
            passed,
            findings: findings.clone(),
            evaluator_summary: eval_res.summary.clone(),
            evaluator_outputs: eval_outputs_map.clone(),
            evaluator_session_id: eval_res.worker_session_id.clone(),
            evaluator_agent_connection_id: eval_agent_id,
            evaluator_agent_name: eval_agent_name,
            evaluator_model: eval_model,
            evaluator_duration_ms: eval_res.duration_ms,
            evaluator_telemetry: eval_res.telemetry.clone(),
            optimizer_summary: None,
            optimizer_session_id: None,
            optimizer_agent_connection_id: None,
            optimizer_agent_name: None,
            optimizer_model: None,
            optimizer_worktree_branch: None,
            optimizer_duration_ms: None,
            optimizer_telemetry: None,
            post_fix_check: None,
            duration_ms: iter_started_instant.elapsed().as_millis() as u64,
            total_tokens: eval_res.telemetry.total_tokens,
        };

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        // Pass -> finalize loop cleanly and unblock downstream DAG stages!
        if passed {
            history.push(iter_record);
            let final_outputs = build_loop_outputs_value(
                &verdict_label,
                true,
                false,
                iter,
                max_iterations,
                &findings,
                &eval_outputs_map,
                &history,
            );
            let final_outputs_json = serde_json::to_string(&final_outputs).ok();
            let now = Utc::now();
            let summary = format!(
                "Review ⇄ Fix Loop passed on iteration {}/{} (verdict: {})",
                iter, max_iterations, verdict_label
            );
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'completed', loop_iteration = ?, loop_max_iterations = ?, outputs_json = ?, gate_payload_json = NULL, result_summary = ?, rework_feedback = NULL, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(iter as i64)
            .bind(max_iterations as i64)
            .bind(&final_outputs_json)
            .bind(&summary)
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .bind(&task_id)
            .execute(&db)
            .await;

            if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                emit_task_updated(sink.as_ref(), &updated);
                cancel_loop_child_wakeups(&db, sink.as_ref(), &updated, &history).await;
            }
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(task_id.clone()),
                "loop".to_string(),
                format!("Review ⇄ Fix Loop ({})", task.task_key),
                "status".to_string(),
                format!(
                    "Review ⇄ Fix Loop `{}` passed on iteration {}/{} (verdict: `{}`).",
                    task.task_key, iter, max_iterations, verdict_label
                ),
            )
            .await;
            return task_id;
        }

        // Needs fix AND iteration cap reached -> DO NOT run fixer; escalate deterministically.
        if iter >= max_iterations {
            if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
                return task_id;
            }
            history.push(iter_record);
            return trigger_loop_exhausted(
                &db,
                sink.as_ref(),
                acp_manager.as_ref(),
                &run,
                &task,
                &node_cfg,
                on_exhausted,
                iter,
                max_iterations,
                &verdict_label,
                &findings,
                &eval_outputs_map,
                &history,
            )
            .await;
        }

        // Persist incremental evaluator result + live optimizer phase before running
        // fixer so mid-iteration crashes keep findings and the UI shows the current step.
        {
            let mut preview_history = history.clone();
            preview_history.push(iter_record.clone());
            let interim_now = Utc::now();
            let mut interim_outputs_val = build_loop_outputs_value(
                &verdict_label,
                false,
                false,
                iter,
                max_iterations,
                &findings,
                &eval_outputs_map,
                &preview_history,
            );
            if let Some(obj) = interim_outputs_val.as_object_mut() {
                set_loop_live_phase(obj, "optimizer", &interim_now.to_rfc3339(), iter);
            }
            let interim_outputs = serde_json::to_string(&interim_outputs_val).ok();
            let _ = query(
                "UPDATE teamwork_tasks SET outputs_json = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&interim_outputs)
            .bind(&interim_now)
            .bind(&task_id)
            .execute(&db)
            .await;
            if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                emit_task_updated(sink.as_ref(), &updated);
            }
        }

        let _ = add_teamwork_note(
            &db,
            sink.as_ref(),
            run.id.clone(),
            Some(task_id.clone()),
            "loop".to_string(),
            format!("Review ⇄ Fix Loop ({})", task.task_key),
            "finding".to_string(),
            format!(
                "Iteration {}/{} returned `{}` ({} finding(s)); dispatching fixer.",
                iter,
                max_iterations,
                verdict_label,
                findings.len()
            ),
        )
        .await;

        // Re-read node config before the fixer so a role switch made while the
        // evaluator was running applies to this pass.
        refresh_loop_runtime_specs(
            &db,
            &task_id,
            &mut evaluator_spec,
            &mut optimizer_spec,
            &mut pass_when,
            &mut post_fix_check_spec,
        )
        .await;

        // Run optimizer / fixer substep
        let Some(optimizer_spec) = optimizer_spec.clone() else {
            history.push(iter_record);
            let msg = format!(
                "Review ⇄ Fix Loop '{}' returned `{}` on iteration {}/{}, but has no `optimizer`/`fixer` step configured.",
                task.task_key, verdict_label, iter, max_iterations
            );
            let out_json = serde_json::to_string(&build_loop_outputs_value(
                &verdict_label,
                false,
                false,
                iter,
                max_iterations,
                &findings,
                &eval_outputs_map,
                &history,
            ))
            .ok();
            return fail_loop_task(
                &db,
                sink.as_ref(),
                &run.id,
                &task_id,
                &task.task_key,
                iter,
                max_iterations,
                out_json,
                msg.clone(),
                msg,
            )
            .await;
        };

        let mut opt_template_ctx = eval_template_ctx.clone();
        opt_template_ctx.loop_ctx = Some(loop_ctx.clone());
        let optimizer_prompt = match interpolate_template(&optimizer_spec.prompt, &opt_template_ctx)
        {
            Ok(p) => with_post_fix_check_optimizer_guidance(p, post_fix_check_spec.as_ref()),
            Err(err) => {
                history.push(iter_record);
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' fixer prompt interpolation failed (iteration {}/{}): {}",
                    task.task_key, iter, max_iterations, err
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    &verdict_label,
                    false,
                    false,
                    iter,
                    max_iterations,
                    &findings,
                    &eval_outputs_map,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        };

        let opt_schema_json = if optimizer_spec.outputs.is_empty() {
            None
        } else {
            serde_json::to_string(&optimizer_spec.outputs).ok()
        };
        let opt_use_worktree = optimizer_spec.use_worktree.unwrap_or(true);
        let opt_branch = if opt_use_worktree {
            let short_run = &run.id[..8.min(run.id.len())];
            Some(format!(
                "helix/tw-{}-{}-fix-{}",
                short_run,
                sanitize_loop_branch_segment(&task.task_key),
                iter
            ))
        } else {
            None
        };

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        let Some(opt_substep_outcome) = await_or_cancel(
            runner.run_substep(LoopSubstepRequest {
                run: run.clone(),
                cfg: cfg.clone(),
                parent_task: task.clone(),
                phase: LoopSubstepPhase::Optimizer,
                iteration: iter,
                max_iterations,
                spec: optimizer_spec.clone(),
                interpolated_prompt: optimizer_prompt,
                loop_context: loop_ctx.clone(),
                working_dir: working_dir.clone(),
                output_schema_json: opt_schema_json,
                use_worktree: opt_use_worktree,
                worktree_branch: opt_branch.clone(),
            }),
            cancel_rx.as_mut(),
        )
        .await
        else {
            return task_id;
        };

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        let opt_res = match opt_substep_outcome {
            Ok(r) => r,
            Err(err) => {
                history.push(iter_record);
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' fixer execution failed (iteration {}/{}): {}",
                    task.task_key, iter, max_iterations, err
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    &verdict_label,
                    false,
                    false,
                    iter,
                    max_iterations,
                    &findings,
                    &eval_outputs_map,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        };

        let (opt_agent_id, opt_agent_name, opt_model) = loop_spec_actor_meta(&optimizer_spec);
        iter_record.optimizer_agent_connection_id = opt_agent_id;
        iter_record.optimizer_agent_name = opt_agent_name;
        iter_record.optimizer_model = opt_model;
        iter_record.optimizer_summary = Some(opt_res.summary.clone());
        iter_record.optimizer_session_id = opt_res.worker_session_id.clone();
        iter_record.optimizer_worktree_branch = opt_res.worktree_branch.clone();
        iter_record.optimizer_duration_ms = Some(opt_res.duration_ms);
        iter_record.optimizer_telemetry = Some(opt_res.telemetry.clone());
        iter_record.total_tokens += opt_res.telemetry.total_tokens;

        if opt_res.status == "cancelled" {
            if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
                return task_id;
            }
            iter_record.completed_at = Utc::now().to_rfc3339();
            iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
            history.push(iter_record);
            let detail = opt_res
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&opt_res.summary);
            let msg = format!(
                "Review ⇄ Fix Loop '{}' fixer cancelled (iteration {}/{}): {}",
                task.task_key, iter, max_iterations, detail
            );
            let out_json = serde_json::to_string(&build_loop_outputs_value(
                &verdict_label,
                false,
                false,
                iter,
                max_iterations,
                &findings,
                &eval_outputs_map,
                &history,
            ))
            .ok();
            return fail_loop_task(
                &db,
                sink.as_ref(),
                &run.id,
                &task_id,
                &task.task_key,
                iter,
                max_iterations,
                out_json,
                msg.clone(),
                msg,
            )
            .await;
        }

        if opt_res.status == "failed" {
            iter_record.completed_at = Utc::now().to_rfc3339();
            iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
            history.push(iter_record);
            let detail = opt_res
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&opt_res.summary);
            let msg = format!(
                "Review ⇄ Fix Loop '{}' fixer failed (iteration {}/{}): {}",
                task.task_key, iter, max_iterations, detail
            );
            let out_json = serde_json::to_string(&build_loop_outputs_value(
                &verdict_label,
                false,
                false,
                iter,
                max_iterations,
                &findings,
                &eval_outputs_map,
                &history,
            ))
            .ok();
            return fail_loop_task(
                &db,
                sink.as_ref(),
                &run.id,
                &task_id,
                &task.task_key,
                iter,
                max_iterations,
                out_json,
                msg.clone(),
                msg,
            )
            .await;
        }

        if !optimizer_spec.outputs.is_empty() {
            let opt_out = opt_res
                .outputs
                .clone()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
            let search_roots = collect_loop_output_search_roots(
                &run,
                working_dir.as_deref(),
                opt_res.worktree_path.as_deref(),
            );
            if let Err(violations) =
                validate_step_outputs(&opt_out, &optimizer_spec.outputs, &search_roots)
            {
                iter_record.completed_at = Utc::now().to_rfc3339();
                iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
                history.push(iter_record);
                let msg = format!(
                    "Review ⇄ Fix Loop '{}' fixer outputs failed schema validation (iteration {}/{}): {}",
                    task.task_key,
                    iter,
                    max_iterations,
                    violations.join("; ")
                );
                let out_json = serde_json::to_string(&build_loop_outputs_value(
                    &verdict_label,
                    false,
                    false,
                    iter,
                    max_iterations,
                    &findings,
                    &eval_outputs_map,
                    &history,
                ))
                .ok();
                return fail_loop_task(
                    &db,
                    sink.as_ref(),
                    &run.id,
                    &task_id,
                    &task.task_key,
                    iter,
                    max_iterations,
                    out_json,
                    msg.clone(),
                    msg,
                )
                .await;
            }
        }

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        // Auto-commit and auto-merge fixer worktree edits into the integration worktree
        if opt_use_worktree {
            if let Some(ref merge_branch) = opt_res.worktree_branch {
                if let Err(merge_err) = auto_commit_and_merge_loop_fixer_worktree(
                    &db,
                    sink.as_ref(),
                    acp_manager.as_ref(),
                    &run,
                    &task,
                    iter,
                    merge_branch,
                    opt_res.worktree_path.as_deref(),
                    opt_res.worker_session_id.as_deref(),
                )
                .await
                {
                    iter_record.completed_at = Utc::now().to_rfc3339();
                    iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
                    history.push(iter_record);
                    let out_json = serde_json::to_string(&build_loop_outputs_value(
                        &verdict_label,
                        false,
                        false,
                        iter,
                        max_iterations,
                        &findings,
                        &eval_outputs_map,
                        &history,
                    ))
                    .ok();
                    let block_msg = format!(
                        "Blocked waiting for fixer worktree merge resolution on {} (iteration {}/{}): {}",
                        task.task_key, iter, max_iterations, merge_err
                    );
                    let now = Utc::now();
                    let _ = query(
                        "UPDATE teamwork_tasks SET status = 'blocked', loop_iteration = ?, loop_max_iterations = ?, outputs_json = ?, worktree_branch = ?, worktree_merged = 0, worktree_merge_error = ?, result_summary = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(iter as i64)
                    .bind(max_iterations as i64)
                    .bind(&out_json)
                    .bind(merge_branch)
                    .bind(&merge_err)
                    .bind(&block_msg)
                    .bind(&block_msg)
                    .bind(&now)
                    .bind(&task_id)
                    .execute(&db)
                    .await;
                    if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                        emit_task_updated(sink.as_ref(), &updated);
                        cancel_loop_child_wakeups(&db, sink.as_ref(), &updated, &history).await;
                    }
                    let _ = add_teamwork_note(
                        &db,
                        sink.as_ref(),
                        run.id.clone(),
                        Some(task_id.clone()),
                        "loop".to_string(),
                        format!("Review ⇄ Fix Loop ({})", task.task_key),
                        "status".to_string(),
                        block_msg,
                    )
                    .await;
                    return task_id;
                }
            }
        }

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        // Optional deterministic `postFixCheck` Shell Check in integration worktree
        if let Some(check_spec) = &post_fix_check_spec {
            let raw_cmd = check_spec.command.trim();
            if !raw_cmd.is_empty() {
                // Emit the live post-fix check phase before running the shell check.
                let check_phase_now = Utc::now();
                let mut preview_history = history.clone();
                preview_history.push(iter_record.clone());
                let mut check_phase_outputs = build_loop_outputs_value(
                    &verdict_label,
                    false,
                    false,
                    iter,
                    max_iterations,
                    &findings,
                    &eval_outputs_map,
                    &preview_history,
                );
                if let Some(obj) = check_phase_outputs.as_object_mut() {
                    set_loop_live_phase(
                        obj,
                        "post_fix_check",
                        &check_phase_now.to_rfc3339(),
                        iter,
                    );
                }
                if let Ok(check_phase_json) = serde_json::to_string(&check_phase_outputs) {
                    let _ = query(
                        "UPDATE teamwork_tasks SET outputs_json = ?, updated_at = ? WHERE id = ?",
                    )
                    .bind(&check_phase_json)
                    .bind(&check_phase_now)
                    .bind(&task_id)
                    .execute(&db)
                    .await;
                    if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
                        emit_task_updated(sink.as_ref(), &updated);
                    }
                }
                let mut check_template_ctx = eval_template_ctx.clone();
                check_template_ctx.loop_ctx = Some(loop_ctx.clone());
                let check_cmd = match interpolate_template(raw_cmd, &check_template_ctx) {
                    Ok(c) => c,
                    Err(err) => {
                        iter_record.completed_at = Utc::now().to_rfc3339();
                        iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
                        history.push(iter_record);
                        let msg = format!(
                            "Review ⇄ Fix Loop '{}' postFixCheck command interpolation failed (iteration {}/{}): {}",
                            task.task_key, iter, max_iterations, err
                        );
                        let out_json = serde_json::to_string(&build_loop_outputs_value(
                            &verdict_label,
                            false,
                            false,
                            iter,
                            max_iterations,
                            &findings,
                            &eval_outputs_map,
                            &history,
                        ))
                        .ok();
                        return fail_loop_task(
                            &db,
                            sink.as_ref(),
                            &run.id,
                            &task_id,
                            &task.task_key,
                            iter,
                            max_iterations,
                            out_json,
                            msg.clone(),
                            msg,
                        )
                        .await;
                    }
                };
                let check_pattern = match check_spec
                    .pattern
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw_pat) => match interpolate_template(raw_pat, &check_template_ctx) {
                        Ok(p) => Some(p),
                        Err(err) => {
                            iter_record.completed_at = Utc::now().to_rfc3339();
                            iter_record.duration_ms =
                                iter_started_instant.elapsed().as_millis() as u64;
                            history.push(iter_record);
                            let msg = format!(
                                "Review ⇄ Fix Loop '{}' postFixCheck pattern interpolation failed (iteration {}/{}): {}",
                                task.task_key, iter, max_iterations, err
                            );
                            let out_json = serde_json::to_string(&build_loop_outputs_value(
                                &verdict_label,
                                false,
                                false,
                                iter,
                                max_iterations,
                                &findings,
                                &eval_outputs_map,
                                &history,
                            ))
                            .ok();
                            return fail_loop_task(
                                &db,
                                sink.as_ref(),
                                &run.id,
                                &task_id,
                                &task.task_key,
                                iter,
                                max_iterations,
                                out_json,
                                msg.clone(),
                                msg,
                            )
                            .await;
                        }
                    },
                    None => None,
                };

                let check_timeout = check_spec
                    .timeout_seconds
                    .unwrap_or(DEFAULT_CHECK_TIMEOUT_SECONDS)
                    .max(1);
                let check_expect = check_spec.expect.unwrap_or(CheckExpectation::Exit0);
                let check_cwd = match resolve_check_working_dir(&db, &run).await {
                    Ok(cwd) => cwd,
                    Err(err) => {
                        iter_record.completed_at = Utc::now().to_rfc3339();
                        iter_record.duration_ms =
                            iter_started_instant.elapsed().as_millis() as u64;
                        history.push(iter_record);
                        let msg = format!(
                            "Review ⇄ Fix Loop '{}' postFixCheck cannot run (iteration {}/{}): {}",
                            task.task_key, iter, max_iterations, err
                        );
                        let out_json = serde_json::to_string(&build_loop_outputs_value(
                            &verdict_label,
                            false,
                            false,
                            iter,
                            max_iterations,
                            &findings,
                            &eval_outputs_map,
                            &history,
                        ))
                        .ok();
                        return fail_loop_task(
                            &db,
                            sink.as_ref(),
                            &run.id,
                            &task_id,
                            &task.task_key,
                            iter,
                            max_iterations,
                            out_json,
                            msg.clone(),
                            msg,
                        )
                        .await;
                    }
                };

                let lease =
                    match PostFixCheckLease::acquire(&run.id, &task.task_key, check_timeout) {
                        Ok(lease) => lease,
                        Err(err) => {
                            iter_record.completed_at = Utc::now().to_rfc3339();
                            iter_record.duration_ms =
                                iter_started_instant.elapsed().as_millis() as u64;
                            history.push(iter_record);
                            let out_json = serde_json::to_string(&build_loop_outputs_value(
                                &verdict_label,
                                false,
                                false,
                                iter,
                                max_iterations,
                                &findings,
                                &eval_outputs_map,
                                &history,
                            ))
                            .ok();
                            return fail_loop_task(
                                &db,
                                sink.as_ref(),
                                &run.id,
                                &task_id,
                                &task.task_key,
                                iter,
                                max_iterations,
                                out_json,
                                err.clone(),
                                err,
                            )
                            .await;
                        }
                    };
                let Some(exec) = await_or_cancel(
                    run_shell_check_command(&check_cmd, check_cwd.as_deref(), check_timeout),
                    cancel_rx.as_mut(),
                )
                .await
                else {
                    // Lease drops here, releasing the lock on cancellation.
                    return task_id;
                };
                // The check process has exited and its stdout/stderr were read to EOF
                // inside `run_shell_check_command`; release the lease before the next
                // iteration's evaluator starts.
                drop(lease);
                if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
                    return task_id;
                }
                let (check_passed, check_detail) = evaluate_shell_check_expectation(
                    check_expect,
                    check_pattern.as_deref(),
                    &exec,
                );
                let exit_code_num = exec.exit_code.unwrap_or(-1);

                let check_record = LoopPostFixCheckRecord {
                    command: check_cmd.clone(),
                    expect: check_expect.as_str().to_string(),
                    exit_code: exit_code_num,
                    passed: check_passed,
                    timed_out: exec.timed_out,
                    duration_ms: exec.duration_ms,
                    stdout_tail: exec.stdout_tail.clone(),
                    stderr_tail: exec.stderr_tail.clone(),
                    detail: check_detail.clone(),
                };

                loop_ctx.last_post_fix_check = post_fix_record_to_map(&check_record);
                loop_ctx.previous_check_stderr = if !exec.stderr_tail.trim().is_empty() {
                    exec.stderr_tail.clone()
                } else if !check_passed {
                    if !exec.stdout_tail.trim().is_empty() {
                        exec.stdout_tail.clone()
                    } else {
                        check_detail.clone()
                    }
                } else {
                    String::new()
                };
                loop_ctx.last_check_exit_code = Some(exit_code_num as i64);

                let note_kind = if check_passed { "status" } else { "finding" };
                let note_msg = if check_passed {
                    format!(
                        "Post-Fix Shell Check passed on iteration {}/{} ({}, {}ms): `{}`",
                        iter, max_iterations, check_detail, exec.duration_ms, check_cmd
                    )
                } else {
                    let stderr_suffix = if exec.stderr_tail.trim().is_empty() {
                        String::new()
                    } else {
                        format!("\nstderr:\n{}", exec.stderr_tail.trim())
                    };
                    format!(
                        "Post-Fix Shell Check failed on iteration {}/{} ({}, {}ms): `{}`{}",
                        iter, max_iterations, check_detail, exec.duration_ms, check_cmd, stderr_suffix
                    )
                };
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run.id.clone(),
                    Some(task_id.clone()),
                    "check".to_string(),
                    format!("Shell Check ({} postFixCheck)", task.task_key),
                    note_kind.to_string(),
                    note_msg,
                )
                .await;

                iter_record.post_fix_check = Some(check_record);
            }
        }

        if is_loop_cancelled(&db, &run.id, &task_id, cancel_rx.as_ref()).await {
            return task_id;
        }

        // Persist completed iteration record into SQLite `outputs_json` before next iteration.
        iter_record.completed_at = Utc::now().to_rfc3339();
        iter_record.duration_ms = iter_started_instant.elapsed().as_millis() as u64;
        history.push(iter_record);

        let updated_outputs = serde_json::to_string(&build_loop_outputs_value(
            &verdict_label,
            false,
            false,
            iter,
            max_iterations,
            &findings,
            &eval_outputs_map,
            &history,
        ))
        .ok();
        let _ = query(
            "UPDATE teamwork_tasks SET loop_iteration = ?, loop_max_iterations = ?, outputs_json = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'failed')",
        )
        .bind(iter as i64)
        .bind(max_iterations as i64)
        .bind(&updated_outputs)
        .bind(&Utc::now())
        .bind(&task_id)
        .execute(&db)
        .await;
        if let Ok(updated) = get_teamwork_task(&db, &task_id).await {
            emit_task_updated(sink.as_ref(), &updated);
        }
    }

    task_id
}

#[allow(clippy::too_many_arguments)]
async fn run_single_loop_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: TeamworkRun,
    cfg: TeamworkRunConfig,
    initial_task: TeamworkTask,
    custom_runner: Option<Arc<dyn LoopSubstepRunner>>,
    cancel_rx: Option<watch::Receiver<bool>>,
) -> String {
    let runner = custom_runner.unwrap_or_else(|| {
        Arc::new(WorkerExecutorLoopSubstepRunner::new(
            sink.clone(),
            db.clone(),
            acp_manager.clone(),
        ))
    });
    execute_loop_task_with_runner(
        sink,
        db,
        Some(acp_manager),
        run,
        cfg,
        initial_task,
        runner,
        cancel_rx,
    )
    .await
}

fn output_type_display(ty: WorkflowOutputType) -> &'static str {
    match ty {
        WorkflowOutputType::String => "string",
        WorkflowOutputType::Number => "number",
        WorkflowOutputType::Boolean => "boolean",
        WorkflowOutputType::Enum => "enum",
        WorkflowOutputType::Url => "url",
        WorkflowOutputType::FilePath => "file_path",
        WorkflowOutputType::StringArray => "string_array",
        WorkflowOutputType::FilePathArray => "file_path_array",
        WorkflowOutputType::Json => "json",
    }
}

async fn render_attached_skills_section(
    db: &Db,
    run: &TeamworkRun,
    skill_names: &[String],
    working_dir: Option<&str>,
) -> String {
    if skill_names.is_empty() {
        return String::new();
    }

    let project_id = service::get_session(db, run.session_id.clone())
        .await
        .ok()
        .and_then(|s| s.project_id);
    let wd_path = working_dir.map(Path::new);
    let discovered = crate::skills::list_agent_skills_for_dir(
        db,
        project_id.as_deref(),
        wd_path,
        None,
    )
    .await
    .unwrap_or_default();

    let mut blocks = Vec::new();
    let mut seen = HashSet::new();
    for raw_name in skill_names {
        let needle = raw_name.trim().trim_start_matches('$').trim();
        if needle.is_empty() || !seen.insert(needle.to_ascii_lowercase()) {
            continue;
        }
        let matched = discovered
            .iter()
            .find(|s| {
                s.shadowed_by.is_none()
                    && (s.name.eq_ignore_ascii_case(needle)
                        || s.skill_key.eq_ignore_ascii_case(needle))
            })
            .or_else(|| {
                discovered.iter().find(|s| {
                    s.name.eq_ignore_ascii_case(needle) || s.skill_key.eq_ignore_ascii_case(needle)
                })
            });

        match matched {
            Some(skill) => match crate::skills::load_skill_body(&skill.file_path) {
                Ok(body) => {
                    blocks.push(format!(
                        "<attached_skill name=\"{}\" location=\"{}\" base_dir=\"{}\">\n{}\n</attached_skill>",
                        skill.name,
                        skill.file_path,
                        skill.base_dir,
                        body.trim_end()
                    ));
                }
                Err(err) => {
                    blocks.push(format!(
                        "- Skill `{}` ({}) could not be loaded: {}",
                        skill.name, skill.file_path, err
                    ));
                }
            },
            None => {
                blocks.push(format!(
                    "- Requested skill `{}` was not found in project or global skill roots.",
                    needle
                ));
            }
        }
    }

    if blocks.is_empty() {
        String::new()
    } else {
        format!("\nAttached Skills:\n{}\n", blocks.join("\n\n"))
    }
}

fn render_output_schema_contract(output_schema_json: Option<&str>) -> String {
    let Some(raw) = output_schema_json.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let Ok(schema) = parse_output_schema_json(raw) else {
        return String::new();
    };
    if schema.is_empty() {
        return String::new();
    }

    let mut lines = Vec::with_capacity(schema.len());
    for (field_name, spec) in &schema {
        let req_label = if spec.required { "required" } else { "optional" };
        let mut type_desc = output_type_display(spec.output_type).to_string();
        if spec.output_type == WorkflowOutputType::Enum && !spec.values.is_empty() {
            type_desc = format!("enum [{}]", spec.values.join(" | "));
        }
        let extra_desc = spec
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|d| format!(" — {}", d))
            .unwrap_or_default();
        lines.push(format!(
            "- `{}` ({}, {}){}",
            field_name, type_desc, req_label, extra_desc
        ));
    }

    format!(
        "\nStructured Output Contract (REQUIRED when reporting outcome `completed`):\nPass an `outputs` JSON object (and optional `artifacts` array of `{{\"name\", \"path\", \"kind\"}}`) to `teamwork_report_task_result` matching these fields (note: any `file_path` / `file_path_array` paths MUST exist on disk):\n{}\n",
        lines.join("\n")
    )
}

pub async fn build_worker_prompt_checked(
    db: &Db,
    run: &TeamworkRun,
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
) -> Result<String, String> {
    let all_tasks = list_teamwork_tasks(db, &run.id).await.unwrap_or_default();
    let working_dir = resolve_run_working_dir(db, run).await.ok();
    let template_ctx = TemplateContext::from_run_and_tasks(run, &all_tasks, working_dir.as_deref());

    let (effective_title, effective_desc, effective_criteria) =
        resolve_task_prompt_fields(run, task, &template_ctx)?;

    let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
    let skills_section = match node_cfg.as_ref() {
        Some(cfg) if !cfg.skills.is_empty() => {
            render_attached_skills_section(db, run, &cfg.skills, working_dir.as_deref()).await
        }
        _ => String::new(),
    };

    let output_contract_section =
        render_output_schema_contract(task.output_schema_json.as_deref());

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
            let mut line = format!("- {} ({}){}: {}", t.task_key, t.title, wt, summary);
            if let Some(raw_out) = t.outputs_json.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let bounded_out: String = raw_out.chars().take(4000).collect();
                line.push_str(&format!("\n  Structured Outputs: {}", bounded_out));
            }
            line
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

    let report_instruction = if output_contract_section.is_empty() {
        "- You MUST call `teamwork_report_task_result` once all deliverables and checks are finished (outcome `completed`, `needs_rework` with `targetTaskKey` and `feedback`, or `failed`)."
    } else {
        "- You MUST call `teamwork_report_task_result` once all deliverables and checks are finished (outcome `completed` WITH validated `outputs` matching the Structured Output Contract above, `needs_rework` with `targetTaskKey` and `feedback`, or `failed`)."
    };

    Ok(format!(
        r#"[Helix Agent Teamwork — Worker Assignment]
Role: {role}
Role Instructions: {role_instr}
Overall Goal: {goal}{integration_section}

Assigned Task [{key}]: {title}
Description:
{desc}

Acceptance Criteria:
{criteria}
{skills_section}{output_contract_section}{rework_section}
Dependency Outputs:
{deps_block}

Shared Board Notes:
{notes_block}

Shared Run Artifacts Dir: {artifacts_dir}
(Save screenshots, HTML captures, or intermediate reports here and cite their paths in your handoff note so downstream tasks can inspect them directly without re-running captures.)

Coordination Instructions:
- Never busy-poll long-running background builds, test suites, or external checks in repeated turns. When waiting on a long-running command or external condition, schedule a wakeup with `app_schedule_wakeup` (passing a local `checkCommand`, `wakeOn`, `intervalSeconds`, and `validate: true`) — and inspect or clear wakeups with `app_list_wakeups` / `app_cancel_wakeup` — then end your turn cleanly. Helix will evaluate the check locally, keep your session alive, and resume you automatically when the condition is met so you can verify results and call `teamwork_report_task_result`.
- Do NOT write long-term memory from worker sessions (memory tools are read-only for workers; the planner records run-level memory).
- Use `teamwork_post_note` to share important handoffs or findings.
{report_instruction}"#,
        role = task.assigned_role,
        role_instr = role_instr,
        goal = run.goal_prompt,
        key = task.task_key,
        title = effective_title,
        desc = effective_desc,
        criteria = if effective_criteria.trim().is_empty() {
            "None specified"
        } else {
            effective_criteria.trim()
        },
        skills_section = skills_section,
        output_contract_section = output_contract_section,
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
        report_instruction = report_instruction,
    ))
}

pub async fn build_worker_prompt(
    db: &Db,
    run: &TeamworkRun,
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
) -> String {
    match build_worker_prompt_checked(db, run, task, role_cfg).await {
        Ok(prompt) => prompt,
        Err(err) => format!(
            "[Template Interpolation Error for {}]: {}\n\nRaw description:\n{}",
            task.task_key, err, task.description
        ),
    }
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
    execute_teamwork_dag_inner_with_loop_runner(
        sink,
        db,
        acp_manager,
        run_id,
        run_notify,
        cancel_rx,
        None,
    )
    .await;
}

/// Executes a teamwork/workflow DAG with an injected `LoopSubstepRunner` for `loop` steps.
/// Used by integration tests to verify full multi-stage DAG execution, downstream unblocking,
/// real SQLite state, real `postFixCheck` shell execution, and `awaiting_gate` escalation
/// without requiring an external LLM process.
pub async fn execute_teamwork_dag_with_loop_runner(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    loop_runner: Arc<dyn LoopSubstepRunner>,
) {
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let run_notify = Arc::new(tokio::sync::Notify::new());
    {
        let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
        let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
        notifiers.insert(run_id.clone(), run_notify.clone());
        cancels.insert(run_id.clone(), cancel_tx);
    }
    execute_teamwork_dag_inner_with_loop_runner(
        sink,
        db,
        acp_manager,
        run_id,
        run_notify,
        cancel_rx,
        Some(loop_runner),
    )
    .await;
}

async fn execute_teamwork_dag_inner(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    run_notify: Arc<tokio::sync::Notify>,
    cancel_rx: watch::Receiver<bool>,
) {
    execute_teamwork_dag_inner_with_loop_runner(
        sink,
        db,
        acp_manager,
        run_id,
        run_notify,
        cancel_rx,
        None,
    )
    .await;
}

async fn execute_teamwork_dag_inner_with_loop_runner(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
    run_notify: Arc<tokio::sync::Notify>,
    mut cancel_rx: watch::Receiver<bool>,
    loop_runner: Option<Arc<dyn LoopSubstepRunner>>,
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
            while join_set.join_next().await.is_some() {}
            if get_teamwork_run(&db, &run_id)
                .await
                .is_ok_and(|r| r.status != "cancelled")
            {
                let _ = set_terminal_run_status(
                    &db,
                    sink.as_ref(),
                    Some(acp_manager.as_ref()),
                    &run_id,
                    "cancelled",
                    None,
                )
                .await;
            }
            break;
        }

        let Ok(run) = get_teamwork_run(&db, &run_id).await else {
            break;
        };
        if run.status == "cancelled" {
            join_set.abort_all();
            while join_set.join_next().await.is_some() {}
            break;
        }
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
        let run_working_dir = resolve_run_working_dir(&db, &run).await.ok();
        let mut rescan_dag = false;
        for task in ready {
            if active_task_runs.contains_key(&task.id) {
                continue;
            }

            // Evaluate optional runtime `when:` guard before allocating a worker slot or merging worktrees.
            if let Some(node_cfg) = parse_workflow_node_config(task.node_config_json.as_deref()) {
                if let Some(when_expr) = node_cfg
                    .when
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let template_ctx = TemplateContext::from_run_and_tasks(
                        &run,
                        &tasks,
                        run_working_dir.as_deref(),
                    );
                    match evaluate_when_expr(when_expr, &template_ctx) {
                        Ok(true) => {}
                        Ok(false) => {
                            let now = Utc::now();
                            let summary = format!(
                                "Skipped (condition `{}` evaluated to false)",
                                when_expr
                            );
                            let _ = query(
                                "UPDATE teamwork_tasks SET status = 'skipped', result_summary = ?, completed_at = ?, updated_at = ? WHERE id = ?",
                            )
                            .bind(&summary)
                            .bind(&now)
                            .bind(&now)
                            .bind(&task.id)
                            .execute(&db)
                            .await;
                            if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
                                emit_task_updated(sink.as_ref(), &updated);
                            }
                            let _ = add_teamwork_note(
                                &db,
                                sink.as_ref(),
                                run_id.clone(),
                                Some(task.id.clone()),
                                "system".to_string(),
                                "Orchestrator".to_string(),
                                "status".to_string(),
                                format!(
                                    "Skipped {} ({}): condition `{}` evaluated to false.",
                                    task.task_key, task.title, when_expr
                                ),
                            )
                            .await;
                            rescan_dag = true;
                            break;
                        }
                        Err(err) => {
                            let msg = format!(
                                "Failed to evaluate `when` guard `{}` for {}: {}",
                                when_expr, task.task_key, err
                            );
                            let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                            let _ = add_teamwork_note(
                                &db,
                                sink.as_ref(),
                                run_id.clone(),
                                Some(task.id.clone()),
                                "system".to_string(),
                                "Orchestrator".to_string(),
                                "status".to_string(),
                                msg,
                            )
                            .await;
                            rescan_dag = true;
                            break;
                        }
                    }
                }
            }

            // Gracefully handle any unknown future node kinds instead of running them as blank agent tasks.
            if !matches!(task.node_kind.as_str(), "agent" | "check" | "human_gate" | "loop" | "") {
                let now = Utc::now();
                let kind_label = task.node_kind.as_str();
                let block_msg = format!(
                    "{} step '{}' ({}) is not yet executable in this runtime stage. Use Skip or Cancel to proceed.",
                    kind_label, task.task_key, task.title
                );
                let _ = query(
                    "UPDATE teamwork_tasks SET status = 'blocked', result_summary = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(&block_msg)
                .bind(&block_msg)
                .bind(&now)
                .bind(&task.id)
                .execute(&db)
                .await;
                if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run_id.clone(),
                    Some(task.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    block_msg,
                )
                .await;
                rescan_dag = true;
                break;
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

            // Durable Human Approval Gate: persist resolved gate payload, mark task `awaiting_gate`,
            // emit realtime events, and do not spawn any worker or consume LLM/CPU resources.
            if task.node_kind == "human_gate" {
                match pause_human_gate_task(
                    sink.as_ref(),
                    &db,
                    &acp_manager,
                    &run,
                    &tasks,
                    &task,
                    run_working_dir.as_deref(),
                )
                .await
                {
                    Ok(_) => {
                        // Refresh local task status snapshot so subsequent checks in this wave see `awaiting_gate`.
                        if let Some(t) = tasks.iter_mut().find(|t| t.id == task.id) {
                            t.status = "awaiting_gate".to_string();
                        }
                        continue;
                    }
                    Err(err) => {
                        let msg = format!(
                            "Human gate '{}' failed to prepare approval payload: {}",
                            task.task_key, err
                        );
                        let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                        let _ = add_teamwork_note(
                            &db,
                            sink.as_ref(),
                            run_id.clone(),
                            Some(task.id.clone()),
                            "system".to_string(),
                            "Orchestrator".to_string(),
                            "status".to_string(),
                            msg,
                        )
                        .await;
                        rescan_dag = true;
                        break;
                    }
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
            let r = run.clone();
            let handle = if task.node_kind == "check" {
                let m = acp_manager.clone();
                join_set.spawn(async move {
                    let id = run_single_check_task(s, d, m, r, task).await;
                    (id, seq)
                })
            } else if task.node_kind == "loop" {
                let m = acp_manager.clone();
                let c = cfg.clone();
                let lr = loop_runner.clone();
                let crx = cancel_rx.clone();
                join_set.spawn(async move {
                    let id = run_single_loop_task(s, d, m, r, c, task, lr, Some(crx)).await;
                    (id, seq)
                })
            } else {
                let m = acp_manager.clone();
                let c = cfg.clone();
                join_set.spawn(async move {
                    let id = run_single_worker_task(s, d, m, r, c, task).await;
                    (id, seq)
                })
            };
            acp_manager
                .teamwork_task_abort_handles
                .lock()
                .await
                .insert(tid, handle);
        }

        if rescan_dag {
            continue;
        }

        if join_set.is_empty() {
            active_task_runs.clear();

            // Drain any stale permit on `run_notify` BEFORE reading DB state so any
            // `resume_or_notify_workflow_dag` notification that arrives after this point
            // will be observed atomically while holding `(notifiers, cancels)` below.
            let _ = tokio::select! {
                biased;
                _ = run_notify.notified() => true,
                _ = std::future::ready(()) => false,
            };

            let tasks_after = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
            let all_done = tasks_after
                .iter()
                .all(|t| t.status == "completed" || t.status == "skipped");
            let has_ready =
                !select_ready_tasks(&tasks_after, cfg.max_parallel_workers.max(1) as usize)
                    .is_empty();

            if all_done || has_ready {
                let is_still_owner = acp_manager
                    .teamwork_run_notifiers
                    .lock()
                    .await
                    .get(&run_id)
                    .is_some_and(|existing| Arc::ptr_eq(existing, &run_notify));
                if is_still_owner {
                    continue;
                }
                break;
            }

            let newer_loop_active = acp_manager
                .teamwork_run_notifiers
                .lock()
                .await
                .get(&run_id)
                .is_some_and(|existing| !Arc::ptr_eq(existing, &run_notify));
            if newer_loop_active {
                break;
            }

            let awaiting_gate_keys: Vec<String> = tasks_after
                .iter()
                .filter(|t| t.status == "awaiting_gate")
                .map(|t| t.task_key.clone())
                .collect();

            if !awaiting_gate_keys.is_empty()
                && !tasks_after
                    .iter()
                    .any(|t| t.status == "blocked" || t.status == "failed")
            {
                if set_run_status_if_awaiting_gate(&db, sink.as_ref(), &run_id)
                    .await
                    .unwrap_or(false)
                {
                    let gate_msg = format!(
                        "Awaiting Human Gate decision on {}. Review gate details to approve or abort.",
                        awaiting_gate_keys.join(", ")
                    );
                    emit_project_activity_for_session(
                        &db,
                        &acp_manager,
                        sink.as_ref(),
                        &run.session_id,
                    )
                    .await;
                    crate::captain::notify_captain_teamwork_run_event(
                        &db,
                        &acp_manager,
                        sink.as_ref(),
                        &run.session_id,
                        &run_id,
                        "awaiting_gate",
                        Some(gate_msg),
                    )
                    .await;
                }
            } else if tasks_after
                .iter()
                .any(|t| t.status == "blocked" || t.status == "failed")
            {
                let explicit_failed_checks: Vec<&TeamworkTask> = tasks_after
                    .iter()
                    .filter(|t| {
                        t.status == "failed"
                            && t.node_kind == "check"
                            && effective_check_on_fail_action(t).as_deref() == Some("fail")
                    })
                    .collect();
                let explicit_failed_loops: Vec<&TeamworkTask> = tasks_after
                    .iter()
                    .filter(|t| loop_failed_by_exhausted_fail_policy(t))
                    .collect();
                if !explicit_failed_checks.is_empty() || !explicit_failed_loops.is_empty() {
                    let check_keys: Vec<String> = explicit_failed_checks
                        .iter()
                        .map(|t| t.task_key.clone())
                        .collect();
                    let loop_keys: Vec<String> = explicit_failed_loops
                        .iter()
                        .map(|t| t.task_key.clone())
                        .collect();
                    let mut failure_sections: Vec<String> = Vec::new();
                    if !explicit_failed_checks.is_empty() {
                        let check_details: Vec<String> = explicit_failed_checks
                            .iter()
                            .map(|t| {
                                t.rework_feedback
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .or(t.result_summary.as_deref())
                                    .unwrap_or("Shell Check failed")
                                    .trim()
                                    .to_string()
                            })
                            .collect();
                        failure_sections.push(format!(
                            "Shell Check failed on {} (onFail.action=fail).\n\n{}",
                            check_keys.join(", "),
                            check_details.join("\n\n")
                        ));
                    }
                    if !explicit_failed_loops.is_empty() {
                        let loop_details: Vec<String> = explicit_failed_loops
                            .iter()
                            .map(|t| {
                                t.rework_feedback
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .or(t.result_summary.as_deref())
                                    .unwrap_or("Review ⇄ Fix Loop exhausted")
                                    .trim()
                                    .to_string()
                            })
                            .collect();
                        failure_sections.push(format!(
                            "Review ⇄ Fix Loop exhausted on {} (onExhausted=fail).\n\n{}",
                            loop_keys.join(", "),
                            loop_details.join("\n\n")
                        ));
                    }
                    let fail_err = failure_sections.join("\n\n");
                    if let Ok(failed_run) = set_terminal_run_status(
                        &db,
                        sink.as_ref(),
                        Some(acp_manager.as_ref()),
                        &run_id,
                        "failed",
                        Some(fail_err.clone()),
                    )
                    .await
                    {
                        let failed_task_keys: Vec<String> = tasks_after
                            .iter()
                            .filter(|t| t.status == "failed")
                            .map(|t| t.task_key.clone())
                            .collect();
                        crate::workflows::webhooks::spawn_workflow_outbound_event(
                            db.clone(),
                            Arc::clone(&acp_manager.secret_store),
                            crate::workflows::webhooks::WORKFLOW_EVENT_RUN_FAILED,
                            failed_run,
                            None,
                            json!({
                                "status": "failed",
                                "error": fail_err,
                                "failedTaskKeys": failed_task_keys,
                                "failedCheckKeys": check_keys,
                                "failedLoopKeys": loop_keys,
                            }),
                        );
                    }
                    crate::captain::notify_captain_teamwork_run_event(
                        &db,
                        &acp_manager,
                        sink.as_ref(),
                        &run.session_id,
                        &run_id,
                        "failed",
                        Some(fail_err),
                    )
                    .await;
                    emit_project_activity_for_session(
                        &db,
                        &acp_manager,
                        sink.as_ref(),
                        &run.session_id,
                    )
                    .await;
                } else {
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
                        let failed_checks: Vec<String> = tasks_after
                            .iter()
                            .filter(|t| t.status == "failed" && t.node_kind == "check")
                            .map(|t| t.task_key.clone())
                            .collect();
                        let failed_loops: Vec<String> = tasks_after
                            .iter()
                            .filter(|t| t.status == "failed" && t.node_kind == "loop")
                            .map(|t| t.task_key.clone())
                            .collect();
                        if !failed_checks.is_empty() {
                            Some(format!(
                                "Paused: Shell Check failed on {}. Inspect check output and click Retry or Skip.",
                                failed_checks.join(", ")
                            ))
                        } else if !failed_loops.is_empty() {
                            Some(format!(
                                "Paused: Review ⇄ Fix Loop exhausted or failed on {}. Inspect iteration history and click Retry or Skip.",
                                failed_loops.join(", ")
                            ))
                        } else {
                            None
                        }
                    } else {
                        Some(format!(
                            "Paused due to worktree merge conflict on {}. Resolve conflicts and merge, then click Resume.",
                            conflict_keys.join(", ")
                        ))
                    };
                    let paused_run =
                        set_run_status(&db, sink.as_ref(), &run_id, "paused", pause_err.clone())
                            .await
                            .ok();
                    let failed_task_keys: Vec<String> = tasks_after
                        .iter()
                        .filter(|t| t.status == "failed")
                        .map(|t| t.task_key.clone())
                        .collect();
                    if !failed_task_keys.is_empty() {
                        if let Some(halted_run) = paused_run.as_ref() {
                            crate::workflows::webhooks::spawn_workflow_outbound_event(
                                db.clone(),
                                Arc::clone(&acp_manager.secret_store),
                                crate::workflows::webhooks::WORKFLOW_EVENT_RUN_FAILED,
                                halted_run.clone(),
                                None,
                                json!({
                                    "status": halted_run.status,
                                    "error": pause_err,
                                    "failedTaskKeys": failed_task_keys,
                                }),
                            );
                        }
                    }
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
                }
            } else {
                let blocking_tasks: Vec<String> = tasks_after
                    .iter()
                    .filter(|t| t.status != "completed" && t.status != "skipped")
                    .map(|t| {
                        let deps: Vec<String> =
                            serde_json::from_str(&t.depends_on_json).unwrap_or_default();
                        let dep_states: Vec<String> = deps
                            .iter()
                            .map(|dep_key| {
                                let dep_status = tasks_after
                                    .iter()
                                    .find(|x| &x.task_key == dep_key)
                                    .map(|x| x.status.as_str())
                                    .unwrap_or("missing");
                                format!("{}={}", dep_key, dep_status)
                            })
                            .collect();
                        let deps_text = if dep_states.is_empty() {
                            "none".to_string()
                        } else {
                            dep_states.join(", ")
                        };
                        format!(
                            "{} (status={}, dependsOn=[{}])",
                            t.task_key, t.status, deps_text
                        )
                    })
                    .collect();
                let deadlock_err = if blocking_tasks.is_empty() {
                    "No runnable tasks remaining (dependency deadlock).".to_string()
                } else {
                    format!(
                        "No runnable tasks remaining (dependency deadlock). Blocking tasks: {}",
                        blocking_tasks.join("; ")
                    )
                };
                if let Ok(failed_run) = set_terminal_run_status(
                    &db,
                    sink.as_ref(),
                    Some(acp_manager.as_ref()),
                    &run_id,
                    "failed",
                    Some(deadlock_err.clone()),
                )
                .await
                {
                    crate::workflows::webhooks::spawn_workflow_outbound_event(
                        db.clone(),
                        Arc::clone(&acp_manager.secret_store),
                        crate::workflows::webhooks::WORKFLOW_EVENT_RUN_FAILED,
                        failed_run,
                        None,
                        json!({
                            "status": "failed",
                            "error": deadlock_err,
                        }),
                    );
                }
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

            // Re-check DB state before releasing locks: if a fast `resolve_workflow_gate`
            // or retry landed while we awaited above, immediately resume instead of exiting.
            let latest_run = get_teamwork_run(&db, &run_id).await.ok();
            let latest_tasks = list_teamwork_tasks(&db, &run_id).await.unwrap_or_default();
            let latest_all_done = !latest_tasks.is_empty()
                && latest_tasks
                    .iter()
                    .all(|t| t.status == "completed" || t.status == "skipped");
            let latest_has_ready =
                !select_ready_tasks(&latest_tasks, cfg.max_parallel_workers.max(1) as usize)
                    .is_empty();
            if latest_run
                .as_ref()
                .is_some_and(|r| !is_terminal_run_status(&r.status))
                && (latest_all_done || latest_has_ready)
            {
                if latest_run
                    .as_ref()
                    .is_some_and(|r| r.status == "awaiting_gate")
                {
                    let _ = set_run_status(&db, sink.as_ref(), &run_id, "running", None).await;
                }
                continue;
            }

            // Atomically check for an in-flight wakeup permit and release both maps together.
            let should_continue = {
                let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
                let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
                let is_owner = notifiers
                    .get(&run_id)
                    .is_some_and(|existing| Arc::ptr_eq(existing, &run_notify));
                if !is_owner {
                    false
                } else {
                    let woken_in_flight = tokio::select! {
                        biased;
                        _ = run_notify.notified() => true,
                        _ = std::future::ready(()) => false,
                    };
                    if woken_in_flight {
                        true
                    } else {
                        notifiers.remove(&run_id);
                        cancels.remove(&run_id);
                        false
                    }
                }
            };

            if should_continue {
                continue;
            }

            acp_manager.workstream_governor.trigger_drain(
                sink.clone(),
                db.clone(),
                Arc::clone(&acp_manager),
            );
            break;
        }

        tokio::select! {
            biased;
            _ = wait_for_cancel_signal(&mut cancel_rx) => {
                join_set.abort_all();
                while join_set.join_next().await.is_some() {}
                let mut handles = acp_manager.teamwork_task_abort_handles.lock().await;
                for tid in active_task_runs.keys() {
                    handles.remove(tid);
                }
                drop(handles);
                active_task_runs.clear();
                if get_teamwork_run(&db, &run_id)
                    .await
                    .is_ok_and(|r| r.status != "cancelled")
                {
                    let _ = set_terminal_run_status(
                        &db,
                        sink.as_ref(),
                        Some(acp_manager.as_ref()),
                        &run_id,
                        "cancelled",
                        None,
                    )
                    .await;
                }
                break;
            }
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
                                // Terminal worker failure after retries are exhausted (task moved to
                                // `blocked`, which pauses the run at settle): notify the Captain
                                // immediately instead of waiting for sibling branches to finish.
                                if let Ok(handled_task) = get_teamwork_task(&db, &finished_task_id).await {
                                    if handled_task.status == "blocked" {
                                        let headline = handled_task
                                            .result_summary
                                            .as_deref()
                                            .filter(|s| !s.trim().is_empty())
                                            .unwrap_or("Task blocked after retries exhausted");
                                        let detail = handled_task
                                            .rework_feedback
                                            .as_deref()
                                            .filter(|s| !s.trim().is_empty())
                                            .or(handled_task.result_summary.as_deref())
                                            .unwrap_or("");
                                        crate::captain::notify_captain_teamwork_step_failure(
                                            &db,
                                            &acp_manager,
                                            sink.as_ref(),
                                            &crate::captain::CaptainStepFailure {
                                                child_session_id: &run.session_id,
                                                run_id: &run_id,
                                                task_id: &handled_task.id,
                                                task_key: &handled_task.task_key,
                                                title: &handled_task.title,
                                                node_kind: &handled_task.node_kind,
                                                headline,
                                                detail,
                                                exit_code: None,
                                                retry_count: handled_task.retry_count,
                                                max_retries: handled_task.max_retries,
                                            },
                                        )
                                        .await;
                                    }
                                }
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

    release_active_run(&acp_manager, &run_id, &run_notify).await;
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

    let is_workflow_run = matches!(
        run.execution_mode.as_str(),
        EXECUTION_MODE_STRICT_WORKFLOW | EXECUTION_MODE_GUIDED_WORKFLOW
    );
    let has_executed_agent_task = tasks
        .iter()
        .any(|t| matches!(t.node_kind.as_str(), "agent" | "loop") && t.status != "skipped");

    let write_deterministic_workflow_summary = async |reason_note: Option<&str>| {
        let completed_count = tasks.iter().filter(|t| t.status == "completed").count();
        let skipped_count = tasks.iter().filter(|t| t.status == "skipped").count();
        let label = run
            .workflow_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&run.goal_prompt);
        let mut summary = format!(
            "Workflow `{}` completed ({} completed, {} skipped).\n\nStep Results:\n{}{}{}",
            label,
            completed_count,
            skipped_count,
            task_lines,
            integration_summary_section,
            artifacts_section
        );
        if let Some(extra) = reason_note {
            summary.push_str(&format!("\n\n_{}_", extra));
        }
        let _ = add_teamwork_note(
            db,
            sink,
            run.id.clone(),
            None,
            "system".to_string(),
            "Orchestrator".to_string(),
            "status".to_string(),
            summary.clone(),
        )
        .await;
        let now = Utc::now();
        let msg_id = Uuid::new_v4().to_string();
        let _ = query(
            "INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, 'assistant', ?, '[]', ?)",
        )
        .bind(&msg_id)
        .bind(&run.session_id)
        .bind(&summary)
        .bind(&now)
        .execute(db)
        .await;
    };

    if is_workflow_run && !has_executed_agent_task {
        // Pure deterministic Shell Check / skipped workflow: synthesize summary deterministically
        // without spawning an ACP session or consuming LLM tokens.
        write_deterministic_workflow_summary(None).await;
    } else if is_workflow_run {
        if service::send_local_prompt(
            sink.cloned(),
            db,
            acp_manager,
            run.session_id.clone(),
            synth_prompt,
            None,
        )
        .await
        .is_err()
        {
            write_deterministic_workflow_summary(Some(
                "Deterministic completion summary generated because no host ACP agent session was available.",
            ))
            .await;
        }
    } else {
        let _ = service::send_local_prompt(
            sink.cloned(),
            db,
            acp_manager,
            run.session_id.clone(),
            synth_prompt,
            None,
        )
        .await;
    }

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
        if let Ok(completed_run) = set_terminal_run_status(
            db,
            sink,
            Some(acp_manager.as_ref()),
            &run.id,
            "completed",
            None,
        )
        .await
        {
            crate::workflows::webhooks::spawn_workflow_outbound_event(
                db.clone(),
                Arc::clone(&acp_manager.secret_store),
                crate::workflows::webhooks::WORKFLOW_EVENT_RUN_COMPLETED,
                completed_run.clone(),
                None,
                json!({
                    "status": completed_run.status,
                    "completedAt": completed_run.completed_at,
                }),
            );
        }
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

    let mut cancelled_gates: Vec<TeamworkTask> = Vec::new();
    let tasks = list_teamwork_tasks(&db, &run_id).await?;
    let mut worker_session_ids: Vec<String> = tasks
        .iter()
        .filter_map(|t| t.worker_session_id.clone())
        .collect();
    for t in &tasks {
        if t.node_kind == "loop" {
            for sid in loop_child_session_ids(t, &[]) {
                if !worker_session_ids.contains(&sid) {
                    worker_session_ids.push(sid);
                }
            }
        }
    }
    let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
        &db,
        sink.as_ref(),
        &worker_session_ids,
    )
    .await;
    for wsid in &worker_session_ids {
        acp_manager.notify_session_wakeup(wsid);
    }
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
        } else if t.status == "awaiting_gate" {
            let now = Utc::now();
            let outputs_json = json!({
                "decision": "abort",
                "note": "Run cancelled",
                "resolvedAt": now.to_rfc3339(),
            })
            .to_string();
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'cancelled', outputs_json = ?, result_summary = 'Cancelled with teamwork run', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_gate'",
            )
            .bind(&outputs_json)
            .bind(&now)
            .bind(&now)
            .bind(&t.id)
            .execute(&db)
            .await;
            if let Ok(updated) = get_teamwork_task(&db, &t.id).await {
                emit_task_updated(sink.as_ref(), &updated);
                cancelled_gates.push(updated);
            }
        }
    }
    acp_manager.task_tokens.revoke_for_run(&run_id).await;

    let run = set_terminal_run_status(
        &db,
        sink.as_ref(),
        Some(acp_manager.as_ref()),
        &run_id,
        "cancelled",
        None,
    )
    .await?;
    let project_id = resolve_session_project_id(&db, &run.session_id).await;
    for gate in &cancelled_gates {
        emit_workflow_gate_resolved(
            sink.as_ref(),
            &run.id,
            &gate.id,
            &gate.task_key,
            "abort",
            Some("Run cancelled"),
            None,
            &gate.status,
            &run.status,
            Some(&run.session_id),
            project_id.as_deref(),
        );
    }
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
    let mut cancelled_gates: Vec<TeamworkTask> = Vec::new();
    let tasks = list_teamwork_tasks(db, run_id).await?;
    let mut worker_session_ids: Vec<String> = tasks
        .iter()
        .filter_map(|t| t.worker_session_id.clone())
        .collect();
    for t in &tasks {
        if t.node_kind == "loop" {
            for sid in loop_child_session_ids(t, &[]) {
                if !worker_session_ids.contains(&sid) {
                    worker_session_ids.push(sid);
                }
            }
        }
    }
    let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
        db,
        sink,
        &worker_session_ids,
    )
    .await;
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
        } else if t.status == "awaiting_gate" {
            let outputs_json = json!({
                "decision": "abort",
                "note": "Run cancelled",
                "resolvedAt": now.to_rfc3339(),
            })
            .to_string();
            let _ = query(
                "UPDATE teamwork_tasks SET status = 'cancelled', outputs_json = ?, result_summary = 'Cancelled with teamwork run', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_gate'",
            )
            .bind(&outputs_json)
            .bind(&now)
            .bind(&now)
            .bind(&t.id)
            .execute(db)
            .await;
            if let Ok(updated) = get_teamwork_task(db, &t.id).await {
                emit_task_updated(sink, &updated);
                cancelled_gates.push(updated);
            }
        }
    }
    let run = set_terminal_run_status(db, sink, None, run_id, "cancelled", None).await?;
    let project_id = resolve_session_project_id(db, &run.session_id).await;
    for gate in &cancelled_gates {
        emit_workflow_gate_resolved(
            sink,
            &run.id,
            &gate.id,
            &gate.task_key,
            "abort",
            Some("Run cancelled"),
            None,
            &gate.status,
            &run.status,
            Some(&run.session_id),
            project_id.as_deref(),
        );
    }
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
    role_overrides: Option<UpdateTeamworkRoleOverrides>,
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
                role_overrides,
            )
            .await;
        }
    }
    let node_config_json = if let Some(overrides) = role_overrides.as_ref() {
        if existing.node_kind != "loop" {
            return Err(format!(
                "Role overrides are only supported for loop tasks (task '{}' has node_kind '{}').",
                existing.task_key, existing.node_kind
            ));
        }
        Some(apply_loop_role_overrides(&db, existing.node_config_json.as_deref(), overrides).await?)
    } else {
        existing.node_config_json.clone()
    };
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
    if existing.node_kind == "loop" {
        query(
            "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, loop_iteration = 0, outputs_json = NULL, result_summary = NULL, gate_payload_json = NULL, worktree_merged = 0, worktree_merge_error = NULL, completed_at = NULL, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, node_config_json = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&role)
        .bind(&agent)
        .bind(&config_options_json)
        .bind(&node_config_json)
        .bind(&Utc::now())
        .bind(&task_id)
        .execute(&db)
        .await
        .map_err(|e| e.to_string())?;
    } else {
        query(
            "UPDATE teamwork_tasks SET status = 'pending', retry_count = 0, loop_iteration = 0, outputs_json = NULL, result_summary = NULL, gate_payload_json = NULL, worktree_merged = 0, worktree_merge_error = NULL, completed_at = NULL, assigned_role = ?, agent_connection_id = ?, config_options_json = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&role)
        .bind(&agent)
        .bind(&config_options_json)
        .bind(&Utc::now())
        .bind(&task_id)
        .execute(&db)
        .await
        .map_err(|e| e.to_string())?;
    }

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
                let _ = service::cancel_prompt_for_session(
                    None,
                    Some(&cancel_db),
                    &cancel_mgr,
                    wsid.clone(),
                )
                .await;
                cancel_mgr.browser_pool.close_session(&wsid).await;
            }
        });
    }

    let run = get_teamwork_run(&db, &updated.run_id).await?;
    if run.status == "paused" || run.status == "failed" || run.status == "completed" {
        let _ = set_run_status(&db, sink.as_ref(), &run.id, "running", None).await;
        // Reuse the still-active DAG loop if one exists (e.g. a retry that lands while the
        // previous loop is still settling) instead of spawning a competing loop. Two loops
        // racing over the same run can leave one task in_progress and fail the run as a
        // dependency deadlock while the other loop is actually executing the task.
        resume_or_notify_workflow_dag(sink, db, acp_manager, run.id.clone()).await;
    } else if run.status == "running" {
        resume_or_notify_workflow_dag(sink, db, acp_manager, run.id.clone()).await;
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
    role_overrides: Option<UpdateTeamworkRoleOverrides>,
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
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, outputs_json = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
                    let cancel_db = db.clone();
                    let cancel_sink = sink.clone();
                    let cancel_mgr = acp_manager.clone();
                    tokio::spawn(async move {
                        let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
                            &cancel_db,
                            cancel_sink.as_ref(),
                            std::slice::from_ref(&wsid),
                        )
                        .await;
                        cancel_mgr.notify_session_wakeup(&wsid);
                        let _ = service::cancel_prompt_for_session(
                            cancel_sink,
                            Some(&cancel_db),
                            &cancel_mgr,
                            wsid.clone(),
                        )
                        .await;
                        cancel_mgr.browser_pool.close_session(&wsid).await;
                    });
                }
            } else if dt.status != "pending" {
                query(
                    "UPDATE teamwork_tasks SET status = 'pending', result_summary = NULL, rework_feedback = NULL, outputs_json = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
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
        role_overrides,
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

    let was_awaiting_gate = existing.status == "awaiting_gate";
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
    cancel_loop_child_wakeups(&db, sink.as_ref(), &updated, &[]).await;
    if let Ok(run) = get_teamwork_run(&db, &updated.run_id).await {
        if was_awaiting_gate {
            let project_id = resolve_session_project_id(&db, &run.session_id).await;
            emit_workflow_gate_resolved(
                sink.as_ref(),
                &run.id,
                &updated.id,
                &updated.task_key,
                "approve",
                Some("Skipped human gate"),
                None,
                &updated.status,
                &run.status,
                Some(&run.session_id),
                project_id.as_deref(),
            );
        }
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
                let _ = service::cancel_prompt_for_session(
                    None,
                    Some(&cancel_db),
                    &cancel_mgr,
                    wsid.clone(),
                )
                .await;
                cancel_mgr.browser_pool.close_session(&wsid).await;
            }
        });
    }

    let run = get_teamwork_run(&db, &updated.run_id).await?;
    if run.status == "paused" || run.status == "failed" || run.status == "awaiting_gate" {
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
// Durable Workflow `human_gate` pause, preview & atomic idempotent resolution
// ---------------------------------------------------------------------------

const MAX_GATE_ARTIFACT_PREVIEW_BYTES: usize = 4096;
const MAX_GATE_UPSTREAM_STRING_CHARS: usize = 2000;
const MAX_GATE_SUMMARY_CHARS: usize = 200;

fn truncate_chars_with_ellipsis(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", truncated.trim_end())
}

fn bound_json_value_for_gate(val: &Value) -> Value {
    match val {
        Value::String(s) => {
            if s.chars().count() > MAX_GATE_UPSTREAM_STRING_CHARS {
                Value::String(truncate_chars_with_ellipsis(s, MAX_GATE_UPSTREAM_STRING_CHARS))
            } else {
                Value::String(s.clone())
            }
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(50)
                .map(bound_json_value_for_gate)
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), bound_json_value_for_gate(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn humanize_workflow_slug(slug: &str) -> String {
    slug.split(['-', '_'])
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

fn build_gate_search_roots(run: &TeamworkRun, working_dir: Option<&str>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let artifacts_dir = teamwork_run_artifacts_dir(&run.id);
    if artifacts_dir.is_dir() {
        roots.push(artifacts_dir);
    }
    if let Some(wt) = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(wt);
        if p.is_dir() {
            roots.push(p);
        }
    }
    if let Some(wd) = working_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(wd);
        if p.is_dir() && !roots.iter().any(|existing| existing == &p) {
            roots.push(p);
        }
    }
    roots
}

fn resolve_contained_gate_artifact_file(raw_path: &str, search_roots: &[PathBuf]) -> Option<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || search_roots.is_empty() {
        return None;
    }

    let resolved_roots: Vec<(&PathBuf, PathBuf)> = search_roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok().map(|canon| (root, canon)))
        .collect();
    if resolved_roots.is_empty() {
        return None;
    }

    let path = Path::new(trimmed);
    if path.is_absolute() {
        let canon_candidate = std::fs::canonicalize(path).ok()?;
        if canon_candidate.is_file()
            && resolved_roots
                .iter()
                .any(|(_, canon_root)| canon_candidate.starts_with(canon_root))
        {
            return Some(canon_candidate);
        }
        return None;
    }

    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }

    for (root, canon_root) in &resolved_roots {
        let candidate = root.join(path);
        if let Ok(canon_candidate) = std::fs::canonicalize(&candidate) {
            if canon_candidate.is_file() && canon_candidate.starts_with(canon_root) {
                return Some(canon_candidate);
            }
        }
    }

    None
}

fn classify_artifact_extension(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" | "mdx" => Some("markdown"),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" => Some("image"),
        "txt" | "log" | "json" | "yaml" | "yml" | "toml" | "diff" | "patch" | "rs" | "ts"
        | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "html" | "htm" | "css" | "sql"
        | "sh" | "ps1" | "xml" | "csv" => Some("text"),
        _ => None,
    }
}

/// Builds a safe, path-contained artifact preview entry for a `human_gate` step.
/// Files outside `search_roots` (or containing `..` traversal segments) are never read.
pub fn build_safe_gate_artifact_preview(
    raw_path: &str,
    search_roots: &[PathBuf],
) -> WorkflowGateArtifactPreview {
    let display_path = raw_path.trim().to_string();
    let name = Path::new(&display_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| display_path.clone());

    let Some(contained) = resolve_contained_gate_artifact_file(&display_path, search_roots) else {
        return WorkflowGateArtifactPreview {
            path: display_path,
            name,
            kind: "missing".to_string(),
            size_bytes: None,
            snippet: None,
            truncated: false,
            exists: false,
        };
    };

    let size_bytes = std::fs::metadata(&contained).ok().map(|m| m.len());
    let ext_kind = classify_artifact_extension(&contained);

    if ext_kind == Some("image") {
        return WorkflowGateArtifactPreview {
            path: display_path,
            name,
            kind: "image".to_string(),
            size_bytes,
            snippet: None,
            truncated: false,
            exists: true,
        };
    }

    let mut raw_buf = Vec::new();
    let read_ok = std::fs::File::open(&contained)
        .and_then(|file| {
            file.take((MAX_GATE_ARTIFACT_PREVIEW_BYTES + 1) as u64)
                .read_to_end(&mut raw_buf)
        })
        .is_ok();

    if !read_ok {
        return WorkflowGateArtifactPreview {
            path: display_path,
            name,
            kind: ext_kind.unwrap_or("binary").to_string(),
            size_bytes,
            snippet: None,
            truncated: false,
            exists: true,
        };
    }

    let truncated = raw_buf.len() > MAX_GATE_ARTIFACT_PREVIEW_BYTES;
    if truncated {
        raw_buf.truncate(MAX_GATE_ARTIFACT_PREVIEW_BYTES);
    }

    let has_nul = raw_buf.contains(&0);
    let kind = match ext_kind {
        Some(k) if !has_nul => k,
        _ if !has_nul && std::str::from_utf8(&raw_buf).is_ok() => "text",
        _ => "binary",
    };

    let snippet = if matches!(kind, "markdown" | "text") {
        // Trim any trailing incomplete UTF-8 multi-byte sequence when truncated.
        let mut valid_len = raw_buf.len();
        while valid_len > 0 && std::str::from_utf8(&raw_buf[..valid_len]).is_err() {
            valid_len -= 1;
        }
        let text = String::from_utf8_lossy(&raw_buf[..valid_len]).to_string();
        Some(text)
    } else {
        None
    };

    let is_truncated = snippet.is_some() && truncated;

    WorkflowGateArtifactPreview {
        path: display_path,
        name,
        kind: kind.to_string(),
        size_bytes,
        snippet,
        truncated: is_truncated,
        exists: true,
    }
}

fn build_gate_upstream_context(
    gate_task: &TeamworkTask,
    all_tasks: &[TeamworkTask],
) -> (BTreeMap<String, Value>, Vec<WorkflowGateSummaryPill>) {
    let downstream = collect_downstream_keys(&gate_task.task_key, all_tasks);
    let mut upstream_outputs: BTreeMap<String, Value> = BTreeMap::new();
    let mut summary_pills: Vec<WorkflowGateSummaryPill> = Vec::new();

    for t in all_tasks {
        if t.id == gate_task.id || downstream.contains(&t.task_key) {
            continue;
        }
        if t.status != "completed" {
            continue;
        }

        let parsed_outputs: Option<Value> = t
            .outputs_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok());

        if let Some(ref val) = parsed_outputs {
            upstream_outputs.insert(t.task_key.clone(), bound_json_value_for_gate(val));
        }

        if t.node_kind == "check" {
            let exit_code = parsed_outputs
                .as_ref()
                .and_then(|v| v.get("exit_code").or_else(|| v.get("exitCode")))
                .and_then(|n| n.as_i64())
                .map(|n| n as i32);
            let passed = parsed_outputs
                .as_ref()
                .and_then(|v| v.get("passed"))
                .and_then(|b| b.as_bool())
                .unwrap_or(exit_code == Some(0));
            let exit_label = exit_code
                .map(|c| format!("Exit {}", c))
                .unwrap_or_else(|| if passed { "Passed".to_string() } else { "Failed".to_string() });
            let label = format!("{} · {}", t.title.trim(), exit_label);
            let detail = t
                .result_summary
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| truncate_chars_with_ellipsis(s, MAX_GATE_SUMMARY_CHARS));

            summary_pills.push(WorkflowGateSummaryPill {
                step_id: t.task_key.clone(),
                kind: "check".to_string(),
                label,
                tone: if passed {
                    "passed".to_string()
                } else {
                    "failed".to_string()
                },
                detail,
                exit_code,
                verdict: None,
                iteration: None,
                max_iterations: None,
            });
            continue;
        }

        let verdict = parsed_outputs
            .as_ref()
            .and_then(|v| v.get("verdict"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if t.node_kind == "loop" || verdict.is_some() {
            let iteration = if t.loop_iteration > 0 {
                Some(t.loop_iteration)
            } else {
                None
            };
            let max_iterations = t.loop_max_iterations;
            let tone = match verdict.as_deref().map(str::to_ascii_lowercase).as_deref() {
                Some("pass" | "passed" | "approve" | "approved") => "passed",
                Some("needs_rework" | "rework" | "fail" | "failed" | "reject" | "rejected") => {
                    "warning"
                }
                _ => "info",
            };
            let label = match (&verdict, iteration, max_iterations) {
                (Some(v), Some(it), Some(max)) => {
                    format!("Review: {} ({}/{})", v.to_ascii_uppercase(), it, max)
                }
                (Some(v), _, _) => format!("Review: {}", v.to_ascii_uppercase()),
                (None, Some(it), Some(max)) => format!("{} ({}/{})", t.title.trim(), it, max),
                _ => t.title.trim().to_string(),
            };
            let detail = t
                .result_summary
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| truncate_chars_with_ellipsis(s, MAX_GATE_SUMMARY_CHARS));

            summary_pills.push(WorkflowGateSummaryPill {
                step_id: t.task_key.clone(),
                kind: if t.node_kind == "loop" {
                    "loop".to_string()
                } else {
                    "review".to_string()
                },
                label,
                tone: tone.to_string(),
                detail,
                exit_code: None,
                verdict,
                iteration,
                max_iterations,
            });
        }
    }

    (upstream_outputs, summary_pills)
}

fn build_gate_available_actions(
    gate_task: &TeamworkTask,
    all_tasks: &[TeamworkTask],
    node_cfg: Option<&crate::workflows::WorkflowNodeConfig>,
) -> WorkflowGateAvailableActions {
    let actions = node_cfg.and_then(|c| c.actions.as_ref());

    let approve_label = actions
        .and_then(|a| a.approve.as_ref())
        .and_then(|a| a.label.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Approve")
        .to_string();

    let configured_route_to = actions
        .and_then(|a| a.rework.as_ref())
        .and_then(|r| r.route_to.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let fallback_route_to = configured_route_to.or_else(|| {
        find_default_rework_target(gate_task, all_tasks).map(|t| t.task_key.clone())
    });

    let rework_label = actions
        .and_then(|a| a.rework.as_ref())
        .and_then(|r| r.label.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Request Changes")
        .to_string();

    let abort_label = actions
        .and_then(|a| a.reject.as_ref())
        .and_then(|r| r.label.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Abort")
        .to_string();

    WorkflowGateAvailableActions {
        approve: WorkflowGateActionOption {
            enabled: true,
            label: approve_label,
            route_to: None,
        },
        request_changes: WorkflowGateActionOption {
            enabled: fallback_route_to.is_some(),
            label: rework_label,
            route_to: fallback_route_to,
        },
        abort: WorkflowGateActionOption {
            enabled: true,
            label: abort_label,
            route_to: None,
        },
    }
}

fn derive_gate_summary(prompt: &str, stage_name: Option<&str>) -> Option<String> {
    if let Some(first_line) = prompt.lines().map(str::trim).find(|l| !l.is_empty()) {
        return Some(truncate_chars_with_ellipsis(
            first_line,
            MAX_GATE_SUMMARY_CHARS,
        ));
    }
    stage_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("Waiting for approval at {}", s))
}

fn is_single_template_expr(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !trimmed.starts_with("${{") || !trimmed.ends_with("}}") {
        return false;
    }
    let inner = &trimmed[3..trimmed.len() - 2];
    !inner.contains("${{") && !inner.contains("}}")
}

fn resolve_preview_artifact_paths(
    raw_entries: &[String],
    ctx: &TemplateContext,
) -> Result<Vec<String>, String> {
    let mut paths = Vec::new();
    for entry in raw_entries {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_single_template_expr(trimmed) {
            let val = evaluate_template_value(trimmed, ctx)?;
            match val {
                Value::Null => {}
                Value::String(s) => {
                    let s = s.trim();
                    if !s.is_empty() {
                        paths.push(s.to_string());
                    }
                }
                Value::Array(items) => {
                    for item in items {
                        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            paths.push(s.to_string());
                        }
                    }
                }
                other => {
                    let s = other.to_string();
                    if !s.trim().is_empty() {
                        paths.push(s);
                    }
                }
            }
        } else if trimmed.contains("${{") {
            let rendered = interpolate_template(trimmed, ctx)?;
            let rendered = rendered.trim();
            if !rendered.is_empty() {
                paths.push(rendered.to_string());
            }
        } else {
            paths.push(trimmed.to_string());
        }
    }
    Ok(paths)
}

/// Builds a fallback `WorkflowGatePayload` directly from persisted `TeamworkRun` / `TeamworkTask`
/// rows when `teamwork_tasks.gate_payload_json` is absent or unreadable.
pub fn build_workflow_gate_payload_fallback(
    run: &TeamworkRun,
    task: &TeamworkTask,
    all_tasks: &[TeamworkTask],
    working_dir: Option<&str>,
) -> WorkflowGatePayload {
    let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
    let workflow_name = node_cfg
        .as_ref()
        .and_then(|c| c.workflow_name.clone())
        .or_else(|| {
            run.workflow_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(humanize_workflow_slug)
        })
        .or_else(|| {
            let goal = run.goal_prompt.trim();
            if goal.is_empty() {
                None
            } else {
                Some(truncate_chars_with_ellipsis(goal, 80))
            }
        });
    let stage_id = node_cfg
        .as_ref()
        .map(|c| c.stage_id.trim().to_string())
        .filter(|s| !s.is_empty());
    let stage_name = node_cfg
        .as_ref()
        .map(|c| c.stage_name.trim().to_string())
        .filter(|s| !s.is_empty());

    let search_roots = build_gate_search_roots(run, working_dir);
    let preview_artifacts = node_cfg
        .as_ref()
        .map(|cfg| {
            cfg.preview_artifacts
                .iter()
                .filter(|p| !p.trim().is_empty() && !p.contains("${{"))
                .map(|p| build_safe_gate_artifact_preview(p, &search_roots))
                .collect()
        })
        .unwrap_or_default();

    let (upstream_outputs, summary_pills) = build_gate_upstream_context(task, all_tasks);
    let available_actions = build_gate_available_actions(task, all_tasks, node_cfg.as_ref());
    let template_ctx = TemplateContext::from_run_and_tasks(run, all_tasks, working_dir);
    let gate_title = if task.title.contains("${{") {
        interpolate_template(&task.title, &template_ctx).unwrap_or_else(|_| task.title.clone())
    } else {
        task.title.clone()
    };
    let gate_prompt = if task.description.contains("${{") {
        interpolate_template(&task.description, &template_ctx)
            .unwrap_or_else(|_| task.description.clone())
    } else {
        task.description.clone()
    };
    let summary = derive_gate_summary(&gate_prompt, stage_name.as_deref());

    WorkflowGatePayload {
        run_id: run.id.clone(),
        task_id: task.id.clone(),
        task_key: task.task_key.clone(),
        session_id: Some(run.session_id.clone()),
        workflow_id: run.workflow_id.clone(),
        workflow_slug: run.workflow_slug.clone(),
        workflow_name,
        stage_id,
        stage_name,
        title: gate_title,
        prompt: gate_prompt,
        summary,
        preview_artifacts,
        upstream_outputs,
        summary_pills,
        available_actions,
        timeout_hours: node_cfg.as_ref().and_then(|c| c.timeout_hours),
        created_at: task.updated_at,
    }
}

async fn pause_human_gate_task(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    run: &TeamworkRun,
    all_tasks: &[TeamworkTask],
    task: &TeamworkTask,
    working_dir: Option<&str>,
) -> Result<WorkflowGatePayload, String> {
    let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
    let template_ctx = TemplateContext::from_run_and_tasks(run, all_tasks, working_dir);

    let interpolated_title = if task.title.contains("${{") {
        interpolate_template(&task.title, &template_ctx)?
    } else {
        task.title.clone()
    };
    let interpolated_prompt = if task.description.contains("${{") {
        interpolate_template(&task.description, &template_ctx)?
    } else {
        task.description.clone()
    };

    let raw_artifact_entries: Vec<String> = node_cfg
        .as_ref()
        .map(|c| c.preview_artifacts.clone())
        .unwrap_or_default();
    let interpolated_artifact_paths =
        resolve_preview_artifact_paths(&raw_artifact_entries, &template_ctx)?;
    let search_roots = build_gate_search_roots(run, working_dir);
    let preview_artifacts: Vec<WorkflowGateArtifactPreview> = interpolated_artifact_paths
        .iter()
        .map(|p| build_safe_gate_artifact_preview(p, &search_roots))
        .collect();

    let (upstream_outputs, summary_pills) = build_gate_upstream_context(task, all_tasks);
    let available_actions = build_gate_available_actions(task, all_tasks, node_cfg.as_ref());

    let workflow_name = node_cfg
        .as_ref()
        .and_then(|c| c.workflow_name.clone())
        .or_else(|| {
            run.workflow_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(humanize_workflow_slug)
        })
        .or_else(|| {
            let goal = run.goal_prompt.trim();
            if goal.is_empty() {
                None
            } else {
                Some(truncate_chars_with_ellipsis(goal, 80))
            }
        });
    let stage_id = node_cfg
        .as_ref()
        .map(|c| c.stage_id.trim().to_string())
        .filter(|s| !s.is_empty());
    let stage_name = node_cfg
        .as_ref()
        .map(|c| c.stage_name.trim().to_string())
        .filter(|s| !s.is_empty());
    let summary = derive_gate_summary(&interpolated_prompt, stage_name.as_deref());
    let now = Utc::now();

    let payload = WorkflowGatePayload {
        run_id: run.id.clone(),
        task_id: task.id.clone(),
        task_key: task.task_key.clone(),
        session_id: Some(run.session_id.clone()),
        workflow_id: run.workflow_id.clone(),
        workflow_slug: run.workflow_slug.clone(),
        workflow_name,
        stage_id,
        stage_name,
        title: interpolated_title.trim().to_string(),
        prompt: interpolated_prompt,
        summary,
        preview_artifacts,
        upstream_outputs,
        summary_pills,
        available_actions,
        timeout_hours: node_cfg.as_ref().and_then(|c| c.timeout_hours),
        created_at: now,
    };

    let payload_json = serde_json::to_string(&payload)
        .map_err(|e| format!("Failed to serialize human_gate payload: {}", e))?;

    query(
        "UPDATE teamwork_tasks
         SET status = 'awaiting_gate',
             gate_payload_json = ?,
             rework_feedback = NULL,
             started_at = COALESCE(started_at, ?),
             completed_at = NULL,
             updated_at = ?
         WHERE id = ?",
    )
    .bind(&payload_json)
    .bind(&now)
    .bind(&now)
    .bind(&task.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Ok(updated_task) = get_teamwork_task(db, &task.id).await {
        emit_task_updated(sink, &updated_task);
    }

    let _ = add_teamwork_note(
        db,
        sink,
        run.id.clone(),
        Some(task.id.clone()),
        "system".to_string(),
        "Orchestrator".to_string(),
        "status".to_string(),
        format!(
            "Paused at human approval gate '{}' ({}). Waiting for human decision.",
            task.task_key, payload.title
        ),
    )
    .await;

    let project_id = resolve_session_project_id(db, &run.session_id).await;
    emit_workflow_gate_awaiting(sink, &payload, project_id.as_deref());
    crate::workflows::webhooks::spawn_workflow_outbound_event(
        db.clone(),
        Arc::clone(&acp_manager.secret_store),
        crate::workflows::webhooks::WORKFLOW_EVENT_GATE_AWAITING,
        run.clone(),
        Some(task.id.clone()),
        serde_json::to_value(&payload).unwrap_or_else(|_| json!({})),
    );
    crate::notifications::emit_inbox_updated(
        sink,
        "workflow_gate_awaiting",
        project_id.as_deref(),
        Some(&run.session_id),
    );
    emit_project_activity_for_session(db, acp_manager, sink, &run.session_id).await;

    Ok(payload)
}

fn normalize_gate_decision(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "approve" | "approved" => Ok("approve"),
        "request_changes" | "request-changes" | "rework" | "steer" => Ok("request_changes"),
        "abort" | "reject" | "rejected" | "cancel" | "cancelled" | "canceled" => Ok("abort"),
        other => Err(format!(
            "Invalid workflow gate decision '{}'. Expected 'approve', 'request_changes' (or 'rework'), or 'abort'.",
            other
        )),
    }
}

fn extract_existing_gate_resolution(task: &TeamworkTask) -> (String, Option<String>) {
    if let Some(raw_out) = task.outputs_json.as_deref() {
        if let Ok(val) = serde_json::from_str::<Value>(raw_out) {
            let decision = val
                .get("decision")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let note = val
                .get("note")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(dec) = decision {
                return (dec, note);
            }
        }
    }
    let fallback_decision = match task.status.as_str() {
        "completed" | "skipped" => "approve",
        "cancelled" | "failed" => "abort",
        "pending" | "rework" | "in_progress" => "request_changes",
        other => other,
    };
    (fallback_decision.to_string(), None)
}

async fn resume_or_notify_workflow_dag(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run_id: String,
) {
    let claimed = {
        let mut notifiers = acp_manager.teamwork_run_notifiers.lock().await;
        let mut cancels = acp_manager.teamwork_cancel_tokens.lock().await;
        if let Some(existing) = notifiers.get(&run_id) {
            existing.notify_one();
            None
        } else if !cancels.contains_key(&run_id) {
            let run_notify = Arc::new(tokio::sync::Notify::new());
            let (cancel_tx, cancel_rx) = watch::channel(false);
            notifiers.insert(run_id.clone(), run_notify.clone());
            cancels.insert(run_id.clone(), cancel_tx);
            Some((run_notify, cancel_rx))
        } else {
            None
        }
    };

    if let Some((run_notify, cancel_rx)) = claimed {
        tokio::spawn(async move {
            execute_teamwork_dag_inner(sink, db, acp_manager, run_id, run_notify, cancel_rx).await;
        });
    }
}

/// Atomically and idempotently resolves a paused `human_gate` workflow task.
/// Guarded by `WHERE id = ? AND run_id = ? AND status = 'awaiting_gate'` so concurrent or
/// duplicate clicks/taps across Desktop Inbox, Mobile, Focus Deck, or Telegram safely return
/// `alreadyResolved: true` without error or duplicate DAG resumption.
pub async fn resolve_workflow_gate(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    input: ResolveWorkflowGateInput,
) -> Result<ResolveWorkflowGateResult, String> {
    let run_id = input.run_id.trim().to_string();
    let task_id = input.task_id.trim().to_string();
    if run_id.is_empty() {
        return Err("runId cannot be empty".to_string());
    }
    if task_id.is_empty() {
        return Err("taskId cannot be empty".to_string());
    }
    let decision = normalize_gate_decision(&input.decision)?;
    let note = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let route_to_override = input
        .route_to
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let run = get_teamwork_run(&db, &run_id).await?;
    let task = get_teamwork_task(&db, &task_id).await?;
    if task.run_id != run.id {
        return Err(format!(
            "Task '{}' does not belong to run '{}'",
            task.id, run.id
        ));
    }
    if !matches!(task.node_kind.as_str(), "human_gate" | "loop" | "check") {
        return Err(format!(
            "Task '{}' ({}) is not a human_gate, loop, or check step (node_kind='{}')",
            task.task_key, task.id, task.node_kind
        ));
    }

    // Unreached pending gate: fail explicitly rather than falsely reporting `alreadyResolved`.
    if task.status == "pending" && task.started_at.is_none() {
        return Err(format!(
            "Human gate '{}' ({}) is still pending and has not been reached yet.",
            task.task_key, task.id
        ));
    }

    // Fast-path idempotency: gate was already resolved by another surface or earlier click.
    if task.status != "awaiting_gate" {
        let (existing_decision, existing_note) = extract_existing_gate_resolution(&task);
        return Ok(ResolveWorkflowGateResult {
            run_id: run.id.clone(),
            task_id: task.id.clone(),
            task_key: task.task_key.clone(),
            decision: existing_decision,
            note: existing_note,
            routed_to_task_key: None,
            reset_task_keys: Vec::new(),
            already_resolved: true,
            task_status: task.status.clone(),
            run_status: run.status.clone(),
            run,
            task,
        });
    }

    let now = Utc::now();
    let project_id = resolve_session_project_id(&db, &run.session_id).await;

    match decision {
        "approve" => {
            let mut merged_outputs = if matches!(task.node_kind.as_str(), "loop" | "check") {
                task.outputs_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|val| val.as_object().cloned())
                    .unwrap_or_default()
            } else {
                serde_json::Map::new()
            };
            merged_outputs.insert("decision".to_string(), json!("approve"));
            merged_outputs.insert(
                "note".to_string(),
                note.clone().map(Value::String).unwrap_or(Value::Null),
            );
            merged_outputs.insert("resolvedAt".to_string(), json!(now.to_rfc3339()));
            if matches!(task.node_kind.as_str(), "loop" | "check") {
                merged_outputs.insert("approvedByHuman".to_string(), json!(true));
            }
            let outputs_json = Value::Object(merged_outputs).to_string();
            let result_summary = match note.as_deref() {
                Some(n) => format!("Approved: {}", truncate_chars_with_ellipsis(n, 240)),
                None => "Approved by user".to_string(),
            };

            let res = query(
                "UPDATE teamwork_tasks
                 SET status = 'completed',
                     outputs_json = ?,
                     result_summary = ?,
                     rework_feedback = NULL,
                     completed_at = ?,
                     updated_at = ?
                 WHERE id = ? AND run_id = ? AND status = 'awaiting_gate'",
            )
            .bind(&outputs_json)
            .bind(&result_summary)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(&run.id)
            .execute(&db)
            .await
            .map_err(|e| e.to_string())?;

            if res.rows_affected() == 0 {
                let latest_run = get_teamwork_run(&db, &run.id).await?;
                let latest_task = get_teamwork_task(&db, &task.id).await?;
                let (existing_decision, existing_note) =
                    extract_existing_gate_resolution(&latest_task);
                return Ok(ResolveWorkflowGateResult {
                    run_id: latest_run.id.clone(),
                    task_id: latest_task.id.clone(),
                    task_key: latest_task.task_key.clone(),
                    decision: existing_decision,
                    note: existing_note,
                    routed_to_task_key: None,
                    reset_task_keys: Vec::new(),
                    already_resolved: true,
                    task_status: latest_task.status.clone(),
                    run_status: latest_run.status.clone(),
                    run: latest_run,
                    task: latest_task,
                });
            }

            let updated_task = get_teamwork_task(&db, &task.id).await?;
            emit_task_updated(sink.as_ref(), &updated_task);

            let note_msg = match note.as_deref() {
                Some(n) => format!(
                    "Approved human gate '{}' ({}). Steering note: {}",
                    updated_task.task_key, updated_task.title, n
                ),
                None => format!(
                    "Approved human gate '{}' ({}). Resuming workflow.",
                    updated_task.task_key, updated_task.title
                ),
            };
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(updated_task.id.clone()),
                "user".to_string(),
                "User".to_string(),
                "status".to_string(),
                note_msg,
            )
            .await;

            let current_run = get_teamwork_run(&db, &run.id).await?;
            let updated_run = if matches!(current_run.status.as_str(), "awaiting_gate" | "paused") {
                set_run_status(&db, sink.as_ref(), &run.id, "running", None).await?
            } else {
                current_run
            };

            emit_workflow_gate_resolved(
                sink.as_ref(),
                &updated_run.id,
                &updated_task.id,
                &updated_task.task_key,
                "approve",
                note.as_deref(),
                None,
                &updated_task.status,
                &updated_run.status,
                Some(&updated_run.session_id),
                project_id.as_deref(),
            );
            crate::workflows::webhooks::spawn_workflow_outbound_event(
                db.clone(),
                Arc::clone(&acp_manager.secret_store),
                crate::workflows::webhooks::WORKFLOW_EVENT_GATE_RESOLVED,
                updated_run.clone(),
                Some(updated_task.id.clone()),
                json!({
                    "taskKey": updated_task.task_key,
                    "decision": "approve",
                    "note": note,
                    "routedToTaskKey": null,
                    "taskStatus": updated_task.status,
                    "runStatus": updated_run.status,
                }),
            );
            crate::notifications::emit_inbox_updated(
                sink.as_ref(),
                "workflow_gate_resolved",
                project_id.as_deref(),
                Some(&updated_run.session_id),
            );
            emit_project_activity_for_session(
                &db,
                &acp_manager,
                sink.as_ref(),
                &updated_run.session_id,
            )
            .await;

            if updated_run.status == "running" {
                resume_or_notify_workflow_dag(
                    sink,
                    db,
                    acp_manager,
                    updated_run.id.clone(),
                )
                .await;
            }

            Ok(ResolveWorkflowGateResult {
                run_id: updated_run.id.clone(),
                task_id: updated_task.id.clone(),
                task_key: updated_task.task_key.clone(),
                decision: "approve".to_string(),
                note,
                routed_to_task_key: None,
                reset_task_keys: Vec::new(),
                already_resolved: false,
                task_status: updated_task.status.clone(),
                run_status: updated_run.status.clone(),
                run: updated_run,
                task: updated_task,
            })
        }

        "request_changes" => {
            let all_tasks = list_teamwork_tasks(&db, &run.id).await?;
            let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
            let persisted_payload: Option<WorkflowGatePayload> = task
                .gate_payload_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<WorkflowGatePayload>(raw).ok());

            if task.node_kind == "loop"
                && route_to_override.is_none()
                && persisted_payload
                    .as_ref()
                    .is_some_and(|p| !p.available_actions.request_changes.enabled)
            {
                return Err(format!(
                    "Cannot request changes at exhausted loop gate '{}': choose 'approve' or 'abort'.",
                    task.task_key
                ));
            }
            if task.node_kind == "check"
                && route_to_override.is_none()
                && persisted_payload
                    .as_ref()
                    .is_some_and(|p| !p.available_actions.request_changes.enabled)
            {
                return Err(format!(
                    "Cannot request changes at failed shell check gate '{}': choose 'approve' or 'abort'.",
                    task.task_key
                ));
            }

            let target_key = route_to_override
                .or_else(|| {
                    node_cfg
                        .as_ref()
                        .and_then(|c| c.actions.as_ref())
                        .and_then(|a| a.rework.as_ref())
                        .and_then(|r| r.route_to.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    persisted_payload
                        .as_ref()
                        .and_then(|p| p.available_actions.request_changes.route_to.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    find_default_rework_target(&task, &all_tasks).map(|t| t.task_key.clone())
                })
                .ok_or_else(|| {
                    format!(
                        "Cannot request changes at human gate '{}': no upstream routeTo step is configured or available.",
                        task.task_key
                    )
                })?;

            let target_task = all_tasks
                .iter()
                .find(|t| t.task_key == target_key)
                .ok_or_else(|| {
                    format!(
                        "Cannot route human gate '{}' rework to unknown step '{}'.",
                        task.task_key, target_key
                    )
                })?
                .clone();

            if target_task.id == task.id {
                return Err(format!(
                    "Human gate '{}' cannot route changes back to itself.",
                    task.task_key
                ));
            }
            if dependency_would_cycle(&task.task_key, &target_task.task_key, &all_tasks) {
                return Err(format!(
                    "Cannot route human gate '{}' rework to downstream step '{}' (would create a cycle).",
                    task.task_key, target_task.task_key
                ));
            }

            let downstream = collect_downstream_keys(&target_task.task_key, &all_tasks);
            let feedback = note.clone().unwrap_or_else(|| {
                format!(
                    "Changes requested at human gate '{}' ({}).",
                    task.task_key, task.title
                )
            });

            // Ensure gate task depends on target_task if target was on a sibling branch so the
            // gate waits for target_task to complete before pausing again.
            let updated_gate_deps_json: Option<String> = if !downstream.contains(&task.task_key) {
                let mut gate_deps: Vec<String> =
                    serde_json::from_str(&task.depends_on_json).unwrap_or_default();
                if !gate_deps.iter().any(|d| d == &target_task.task_key) {
                    gate_deps.push(target_task.task_key.clone());
                    serde_json::to_string(&gate_deps).ok()
                } else {
                    None
                }
            } else {
                None
            };

            let mut reset_task_ids: Vec<String> = Vec::new();
            let mut reset_task_keys: Vec<String> = Vec::new();

            let mut tx = db.begin().await.map_err(|e| e.to_string())?;

            // Atomic guard on the gate task itself (also resets it cleanly to pending).
            let guard_res = if let Some(ref deps_json) = updated_gate_deps_json {
                query(
                    "UPDATE teamwork_tasks
                     SET status = 'pending',
                         depends_on_json = ?,
                         result_summary = NULL,
                         rework_feedback = NULL,
                         outputs_json = NULL,
                         gate_payload_json = NULL,
                         completed_at = NULL,
                         updated_at = ?
                     WHERE id = ? AND run_id = ? AND status = 'awaiting_gate'",
                )
                .bind(deps_json)
                .bind(&now)
                .bind(&task.id)
                .bind(&run.id)
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?
            } else {
                query(
                    "UPDATE teamwork_tasks
                     SET status = 'pending',
                         result_summary = NULL,
                         rework_feedback = NULL,
                         outputs_json = NULL,
                         gate_payload_json = NULL,
                         completed_at = NULL,
                         updated_at = ?
                     WHERE id = ? AND run_id = ? AND status = 'awaiting_gate'",
                )
                .bind(&now)
                .bind(&task.id)
                .bind(&run.id)
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?
            };

            if guard_res.rows_affected() == 0 {
                drop(tx);
                let latest_run = get_teamwork_run(&db, &run.id).await?;
                let latest_task = get_teamwork_task(&db, &task.id).await?;
                let (existing_decision, existing_note) =
                    extract_existing_gate_resolution(&latest_task);
                return Ok(ResolveWorkflowGateResult {
                    run_id: latest_run.id.clone(),
                    task_id: latest_task.id.clone(),
                    task_key: latest_task.task_key.clone(),
                    decision: existing_decision,
                    note: existing_note,
                    routed_to_task_key: None,
                    reset_task_keys: Vec::new(),
                    already_resolved: true,
                    task_status: latest_task.status.clone(),
                    run_status: latest_run.status.clone(),
                    run: latest_run,
                    task: latest_task,
                });
            }

            // Reset target step to pending with the human's steering feedback injected.
            query(
                "UPDATE teamwork_tasks
                 SET status = 'pending',
                     rework_feedback = ?,
                     result_summary = NULL,
                     outputs_json = NULL,
                     gate_payload_json = NULL,
                     worktree_merged = 0,
                     worktree_merge_error = NULL,
                     loop_iteration = 0,
                     completed_at = NULL,
                     updated_at = ?
                 WHERE id = ?",
            )
            .bind(&feedback)
            .bind(&now)
            .bind(&target_task.id)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;

            // Reset all other transitive downstream dependents of target_task to pending.
            for t in &all_tasks {
                if t.id == target_task.id {
                    reset_task_ids.push(t.id.clone());
                    reset_task_keys.push(t.task_key.clone());
                    continue;
                }
                if t.id == task.id {
                    reset_task_ids.push(t.id.clone());
                    reset_task_keys.push(t.task_key.clone());
                    continue;
                }
                if downstream.contains(&t.task_key) {
                    query(
                        "UPDATE teamwork_tasks
                         SET status = 'pending',
                             rework_feedback = NULL,
                             result_summary = NULL,
                             outputs_json = NULL,
                             gate_payload_json = NULL,
                             worktree_merged = 0,
                             worktree_merge_error = NULL,
                             loop_iteration = 0,
                             completed_at = NULL,
                             updated_at = ?
                         WHERE id = ?",
                    )
                    .bind(&now)
                    .bind(&t.id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
                    reset_task_ids.push(t.id.clone());
                    reset_task_keys.push(t.task_key.clone());
                }
            }

            tx.commit().await.map_err(|e| e.to_string())?;

            // Emit task updates for every reset task.
            for tid in &reset_task_ids {
                if let Ok(updated) = get_teamwork_task(&db, tid).await {
                    emit_task_updated(sink.as_ref(), &updated);
                }
            }

            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(target_task.id.clone()),
                "user".to_string(),
                "User".to_string(),
                "rework_request".to_string(),
                format!(
                    "Human gate '{}' routed changes back to '{}' (reset: {}): {}",
                    task.task_key,
                    target_task.task_key,
                    reset_task_keys.join(", "),
                    feedback
                ),
            )
            .await;

            let updated_task = get_teamwork_task(&db, &task.id).await?;
            let current_run = get_teamwork_run(&db, &run.id).await?;
            let updated_run = if matches!(current_run.status.as_str(), "awaiting_gate" | "paused") {
                set_run_status(&db, sink.as_ref(), &run.id, "running", None).await?
            } else {
                current_run
            };

            emit_workflow_gate_resolved(
                sink.as_ref(),
                &updated_run.id,
                &updated_task.id,
                &updated_task.task_key,
                "request_changes",
                Some(&feedback),
                Some(&target_task.task_key),
                &updated_task.status,
                &updated_run.status,
                Some(&updated_run.session_id),
                project_id.as_deref(),
            );
            crate::workflows::webhooks::spawn_workflow_outbound_event(
                db.clone(),
                Arc::clone(&acp_manager.secret_store),
                crate::workflows::webhooks::WORKFLOW_EVENT_GATE_RESOLVED,
                updated_run.clone(),
                Some(updated_task.id.clone()),
                json!({
                    "taskKey": updated_task.task_key,
                    "decision": "request_changes",
                    "note": feedback,
                    "routedToTaskKey": target_task.task_key,
                    "taskStatus": updated_task.status,
                    "runStatus": updated_run.status,
                }),
            );
            crate::notifications::emit_inbox_updated(
                sink.as_ref(),
                "workflow_gate_resolved",
                project_id.as_deref(),
                Some(&updated_run.session_id),
            );
            emit_project_activity_for_session(
                &db,
                &acp_manager,
                sink.as_ref(),
                &updated_run.session_id,
            )
            .await;

            if updated_run.status == "running" {
                resume_or_notify_workflow_dag(
                    sink,
                    db,
                    acp_manager,
                    updated_run.id.clone(),
                )
                .await;
            }

            Ok(ResolveWorkflowGateResult {
                run_id: updated_run.id.clone(),
                task_id: updated_task.id.clone(),
                task_key: updated_task.task_key.clone(),
                decision: "request_changes".to_string(),
                note: Some(feedback),
                routed_to_task_key: Some(target_task.task_key),
                reset_task_keys,
                already_resolved: false,
                task_status: updated_task.status.clone(),
                run_status: updated_run.status.clone(),
                run: updated_run,
                task: updated_task,
            })
        }

        "abort" => {
            let mut merged_outputs = if matches!(task.node_kind.as_str(), "loop" | "check") {
                task.outputs_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|val| val.as_object().cloned())
                    .unwrap_or_default()
            } else {
                serde_json::Map::new()
            };
            merged_outputs.insert("decision".to_string(), json!("abort"));
            merged_outputs.insert(
                "note".to_string(),
                note.clone().map(Value::String).unwrap_or(Value::Null),
            );
            merged_outputs.insert("resolvedAt".to_string(), json!(now.to_rfc3339()));
            let outputs_json = Value::Object(merged_outputs).to_string();
            let result_summary = match note.as_deref() {
                Some(n) => format!("Aborted: {}", truncate_chars_with_ellipsis(n, 240)),
                None => "Aborted by user at human gate".to_string(),
            };

            let res = query(
                "UPDATE teamwork_tasks
                 SET status = 'cancelled',
                     outputs_json = ?,
                     result_summary = ?,
                     completed_at = ?,
                     updated_at = ?
                 WHERE id = ? AND run_id = ? AND status = 'awaiting_gate'",
            )
            .bind(&outputs_json)
            .bind(&result_summary)
            .bind(&now)
            .bind(&now)
            .bind(&task.id)
            .bind(&run.id)
            .execute(&db)
            .await
            .map_err(|e| e.to_string())?;

            if res.rows_affected() == 0 {
                let latest_run = get_teamwork_run(&db, &run.id).await?;
                let latest_task = get_teamwork_task(&db, &task.id).await?;
                let (existing_decision, existing_note) =
                    extract_existing_gate_resolution(&latest_task);
                return Ok(ResolveWorkflowGateResult {
                    run_id: latest_run.id.clone(),
                    task_id: latest_task.id.clone(),
                    task_key: latest_task.task_key.clone(),
                    decision: existing_decision,
                    note: existing_note,
                    routed_to_task_key: None,
                    reset_task_keys: Vec::new(),
                    already_resolved: true,
                    task_status: latest_task.status.clone(),
                    run_status: latest_run.status.clone(),
                    run: latest_run,
                    task: latest_task,
                });
            }

            let updated_task = get_teamwork_task(&db, &task.id).await?;
            emit_task_updated(sink.as_ref(), &updated_task);

            let note_msg = match note.as_deref() {
                Some(n) => format!(
                    "Aborted workflow at human gate '{}' ({}): {}",
                    updated_task.task_key, updated_task.title, n
                ),
                None => format!(
                    "Aborted workflow at human gate '{}' ({}).",
                    updated_task.task_key, updated_task.title
                ),
            };
            let _ = add_teamwork_note(
                &db,
                sink.as_ref(),
                run.id.clone(),
                Some(updated_task.id.clone()),
                "user".to_string(),
                "User".to_string(),
                "status".to_string(),
                note_msg,
            )
            .await;

            // Cancel any remaining active tasks & transition run cleanly to `cancelled`.
            let updated_run =
                cancel_teamwork_run(sink.clone(), db.clone(), acp_manager.clone(), run.id.clone())
                    .await?;

            emit_workflow_gate_resolved(
                sink.as_ref(),
                &updated_run.id,
                &updated_task.id,
                &updated_task.task_key,
                "abort",
                note.as_deref(),
                None,
                &updated_task.status,
                &updated_run.status,
                Some(&updated_run.session_id),
                project_id.as_deref(),
            );
            crate::workflows::webhooks::spawn_workflow_outbound_event(
                db.clone(),
                Arc::clone(&acp_manager.secret_store),
                crate::workflows::webhooks::WORKFLOW_EVENT_GATE_RESOLVED,
                updated_run.clone(),
                Some(updated_task.id.clone()),
                json!({
                    "taskKey": updated_task.task_key,
                    "decision": "abort",
                    "note": &note,
                    "routedToTaskKey": null,
                    "taskStatus": updated_task.status,
                    "runStatus": updated_run.status,
                }),
            );
            crate::workflows::webhooks::spawn_workflow_outbound_event(
                db.clone(),
                Arc::clone(&acp_manager.secret_store),
                crate::workflows::webhooks::WORKFLOW_EVENT_RUN_FAILED,
                updated_run.clone(),
                Some(updated_task.id.clone()),
                json!({
                    "reason": "aborted_at_gate",
                    "taskKey": updated_task.task_key,
                    "decision": "abort",
                    "note": &note,
                    "runStatus": updated_run.status,
                }),
            );
            crate::notifications::emit_inbox_updated(
                sink.as_ref(),
                "workflow_gate_resolved",
                project_id.as_deref(),
                Some(&updated_run.session_id),
            );
            emit_project_activity_for_session(
                &db,
                &acp_manager,
                sink.as_ref(),
                &updated_run.session_id,
            )
            .await;

            Ok(ResolveWorkflowGateResult {
                run_id: updated_run.id.clone(),
                task_id: updated_task.id.clone(),
                task_key: updated_task.task_key.clone(),
                decision: "abort".to_string(),
                note,
                routed_to_task_key: None,
                reset_task_keys: Vec::new(),
                already_resolved: false,
                task_status: updated_task.status.clone(),
                run_status: updated_run.status.clone(),
                run: updated_run,
                task: updated_task,
            })
        }

        _ => unreachable!(),
    }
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

pub fn is_repo_scoped_workflow_id(workflow_id: &str) -> bool {
    workflow_id.trim().starts_with("repo:")
}

pub fn repo_workflow_label(workflow_id: &str, slug: Option<&str>) -> String {
    if let Some(slug) = slug.map(str::trim).filter(|s| !s.is_empty()) {
        return slug.to_string();
    }
    let trimmed = workflow_id.trim();
    match crate::workflows::parse_repo_workflow_id(trimmed) {
        Some((_, key)) => key.to_string(),
        None => trimmed
            .strip_prefix("repo:")
            .unwrap_or(trimmed)
            .to_string(),
    }
}

pub fn current_dir_display() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".to_string())
}

pub fn repo_workflow_binding_error(workflow_label: &str, working_dir: &str) -> String {
    format!(
        "Repository workflow '{}' requires a project or git worktree; bind a project before launching (refusing to run in {})",
        workflow_label, working_dir
    )
}

pub async fn path_is_inside_git_worktree(dir: &str) -> bool {
    let dir = dir.to_string();
    tokio::task::spawn_blocking(move || {
        let Ok(out) = git_command(&dir)
            .args(["rev-parse", "--is-inside-work-tree"])
            .output()
        else {
            return false;
        };
        out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "true"
    })
    .await
    .unwrap_or(false)
}

pub async fn resolve_run_working_dir(db: &Db, run: &TeamworkRun) -> Result<String, String> {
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
    let parent_project_id = parent_session
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let run_config = serde_json::from_str::<TeamworkRunConfig>(&run.config_json).ok();
    let effective_project_id = match parent_project_id {
        Some(pid) => Some(pid.to_string()),
        None => run_config
            .as_ref()
            .and_then(|cfg| clean_opt_owned(cfg.project_id.clone())),
    };
    let project_dir = match effective_project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .ok()
            .map(|p| p.working_dir.trim().to_string())
            .filter(|s| !s.is_empty()),
        None => None,
    };
    if let Some(dir) = project_dir {
        return Ok(dir);
    }
    if let Some(dir) = run_config
        .as_ref()
        .and_then(|cfg| clean_opt_owned(cfg.working_dir.clone()))
    {
        return Ok(dir);
    }
    if run
        .workflow_id
        .as_deref()
        .is_some_and(is_repo_scoped_workflow_id)
    {
        let label = repo_workflow_label(
            run.workflow_id.as_deref().unwrap_or_default(),
            run.workflow_slug.as_deref(),
        );
        return Err(repo_workflow_binding_error(&label, &current_dir_display()));
    }
    Ok(".".to_string())
}

fn clean_opt_owned(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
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

fn auto_commit_worktree_dir(wt_dir: &str, commit_msg: &str) -> Result<bool, String> {
    let status_out = git_command(wt_dir)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("Failed to check git status in worktree: {}", e))?;
    if !status_out.status.success() {
        return Err(String::from_utf8_lossy(&status_out.stderr).trim().to_string());
    }
    if String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
        return Ok(false);
    }

    let add_out = git_command(wt_dir)
        .args(["add", "-A"])
        .output()
        .map_err(|e| format!("Failed to stage worktree changes: {}", e))?;
    if !add_out.status.success() {
        return Err(String::from_utf8_lossy(&add_out.stderr).trim().to_string());
    }

    // Verify something is actually staged after `git add -A`
    let cached_out = git_command(wt_dir)
        .args(["diff", "--cached", "--quiet"])
        .output()
        .map_err(|e| format!("Failed to inspect staged worktree diff: {}", e))?;
    if cached_out.status.success() {
        return Ok(false);
    }

    let commit_out = git_command(wt_dir)
        .args(["commit", "-m", commit_msg])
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
        let retry_out = git_command(wt_dir)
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
    let committed =
        tokio::task::spawn_blocking(move || auto_commit_worktree_dir(&wt_dir, &commit_msg))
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
            .and_then(|t| find_role_config(&cfg.roles, &t.assigned_role));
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
    auto_merge_remaining_completed_worktrees_for_run_inner(
        db,
        sink,
        run,
        Some(&resolver),
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS,
        Some(acp_manager.as_ref()),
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
    auto_merge_remaining_completed_worktrees_for_run_inner(
        db,
        sink,
        run,
        resolver,
        max_attempts,
        None,
    )
    .await
}

async fn auto_merge_remaining_completed_worktrees_for_run_inner(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
    acp_manager: Option<&AcpSessionManager>,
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

                cleanup_merged_teamwork_task_worktree(
                    db,
                    acp_manager,
                    &working_dir,
                    &up,
                    &branch,
                )
                .await;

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
    auto_merge_upstream_worktrees_for_task_inner(
        db,
        sink,
        run,
        downstream_task,
        Some(&resolver),
        DEFAULT_CONFLICT_RESOLUTION_MAX_ATTEMPTS,
        Some(acp_manager.as_ref()),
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
    auto_merge_upstream_worktrees_for_task_inner(
        db,
        sink,
        run,
        downstream_task,
        resolver,
        max_attempts,
        None,
    )
    .await
}

async fn auto_merge_upstream_worktrees_for_task_inner(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run: &TeamworkRun,
    downstream_task: &TeamworkTask,
    resolver: Option<&dyn MergeConflictResolver>,
    max_attempts: usize,
    acp_manager: Option<&AcpSessionManager>,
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

                cleanup_merged_teamwork_task_worktree(
                    db,
                    acp_manager,
                    &working_dir,
                    &up,
                    &branch,
                )
                .await;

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
/// Evicts idle referencing ACP clients before removal and retries transient Windows sharing
/// violations with bounded backoff.
async fn cleanup_merged_teamwork_task_worktree(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    working_dir: &str,
    task: &TeamworkTask,
    branch: &str,
) {
    let mut worktree_path: Option<String> = None;
    if let Some(wsid) = &task.worker_session_id {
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
        worktree_path = tokio::task::spawn_blocking(move || {
            find_worktree_path_for_branch(&wd, &br)
        })
        .await
        .ok()
        .flatten();
    }
    let Some(wt_path) = worktree_path else {
        return;
    };

    let pre = worktree_cleanup_precheck(Some(working_dir), &wt_path, Some(branch)).await;
    match pre {
        WorktreeCleanupPrecheck::Ineligible => return,
        WorktreeCleanupPrecheck::NoRepo => {
            eprintln!(
                "[helix] Warning: could not resolve repository for task worktree '{}' of task {}; leaving worktree untouched",
                wt_path, task.task_key
            );
            return;
        }
        WorktreeCleanupPrecheck::Eligible | WorktreeCleanupPrecheck::Missing => {}
    }

    if let Some(mgr) = acp_manager {
        if service::has_active_session_in_worktree(db, Some(mgr), &wt_path).await {
            eprintln!(
                "[helix] Warning: task worktree '{}' for task {} still has an active session; deferring cleanup",
                wt_path, task.task_key
            );
            return;
        }
        evict_sessions_referencing_worktree(db, mgr, &wt_path).await;
    }

    match cleanup_worktree_with_retry(working_dir, &wt_path, Some(branch)).await {
        Ok(
            crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
            | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. },
        ) => {
            if let Some(wsid) = &task.worker_session_id {
                let _ = crate::worktree::prune_checkpoints_for_sessions(
                    db,
                    &[wsid.clone()],
                )
                .await;
                let session_wt_matches = service::get_session(db, wsid.clone())
                    .await
                    .ok()
                    .and_then(|sess| sess.worktree_path)
                    .is_some_and(|p| {
                        service::normalize_worktree_path_for_compare(&p)
                            == service::normalize_worktree_path_for_compare(&wt_path)
                    });
                if session_wt_matches {
                    let now = Utc::now();
                    let _ = query(
                        "UPDATE sessions SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(&now)
                    .bind(wsid)
                    .execute(db)
                    .await;
                }
            }
        }
        Ok(_skipped) => {}
        Err(err) => {
            eprintln!(
                "[helix] Warning: failed to clean task worktree '{}' for task {}: {}",
                wt_path, task.task_key, err
            );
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

            cleanup_merged_teamwork_task_worktree(
                db,
                acp_manager.map(|mgr| mgr.as_ref()),
                &working_dir,
                &task,
                &branch,
            )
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
