use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sqlx::query;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::models::AgentConnection;
use crate::service::{self, AcpSessionManager};
use crate::workflows::{
    parse_workflow_node_config, runtime_config_apply_warning, sanitize_remote_agent_fields,
    BindingWarning, DeclaredBindingLayer, WorkflowBindingPolicy, CODE_MODEL_APPLY_FAILED,
};
use crate::worker::{
    self, sanitize_container_name, ActiveWorkerContainer, CliContainerRuntime,
    ContainerLaunchRequest, ContainerProfileConfig, ContainerRuntime, RemoteSyncSpec,
    RemoteTaskAccepted, RemoteTaskSpec, SshTunnelManager, SshWorkerConfig,
};
use crate::worker_nodes::{
    self, clamp_permission_mode, pin_worker_node_environment_id, verify_environment_id,
    ProjectNodeMapping, PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK, SYNC_STRATEGY_GIT_BUNDLE,
    SYNC_STRATEGY_NONE, WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_REMOTE_HELIX,
    WORKER_KIND_SSH_REMOTE,
};

use super::engine::{build_worker_prompt_checked, mark_task_failed};
use super::{
    add_teamwork_note, emit_stats_updated, emit_task_updated, emit_worker_stream,
    find_role_config, get_teamwork_run, get_teamwork_run_stats, get_teamwork_task, TeamRoleConfig,
    TeamworkRun, TeamworkRunConfig, TeamworkSessionBinding, TeamworkTask,
};

#[derive(Clone)]
pub struct WorkerExecContext {
    pub sink: Option<Arc<dyn EventSink>>,
    pub db: Db,
    pub acp_manager: Arc<AcpSessionManager>,
    pub run: TeamworkRun,
    pub cfg: TeamworkRunConfig,
    pub task: TeamworkTask,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerExecOutcome {
    pub task_id: String,
    pub status: String,
    pub error: Option<String>,
}

#[async_trait]
pub trait WorkerExecutor: Send + Sync {
    async fn execute(&self, ctx: WorkerExecContext) -> WorkerExecOutcome;
    async fn cancel(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        task_id: &str,
    ) -> Result<(), String>;
}

/// Resolve the effective `target_node_id` for a task, falling back to the role config.
pub fn resolve_effective_target_node_id(
    task: &TeamworkTask,
    cfg: &TeamworkRunConfig,
) -> Option<String> {
    if let Some(id) = task
        .target_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(id.to_string());
    }
    find_role_config(&cfg.roles, &task.assigned_role)
        .and_then(|r| r.target_node_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// Resolve the effective remote `agent_connection_id` for a task dispatched to a remote worker node:
/// 1. `task.agent_connection_id` (non-empty)
/// 2. `role_cfg.agent_connection_id` (non-empty)
/// 3. `mapping_remote_agent_connection_id` (non-empty)
/// 4. `node_default_agent_connection_id` (non-empty)
pub fn resolve_remote_agent_connection_id(
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
    mapping_remote_agent_connection_id: Option<&str>,
    node_default_agent_connection_id: Option<&str>,
) -> Option<String> {
    let clean = |opt: Option<&str>| {
        opt.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    };
    clean(task.agent_connection_id.as_deref())
        .or_else(|| clean(role_cfg.and_then(|r| r.agent_connection_id.as_deref())))
        .or_else(|| clean(mapping_remote_agent_connection_id))
        .or_else(|| clean(node_default_agent_connection_id))
}

/// Select the appropriate `WorkerExecutor` for a task (`LocalWorkerExecutor` or `RemoteHelixWorkerExecutor`).
pub fn select_worker_executor(
    task: &TeamworkTask,
    cfg: &TeamworkRunConfig,
) -> Arc<dyn WorkerExecutor> {
    match resolve_effective_target_node_id(task, cfg) {
        Some(node_id) => Arc::new(RemoteHelixWorkerExecutor::new(node_id)),
        None => Arc::new(LocalWorkerExecutor),
    }
}

/// Select the appropriate `WorkerExecutor` for a task, inspecting `worker_nodes.kind` in the DB
/// so `container_profile` nodes dispatch via `EphemeralContainerExecutor` and `remote_helix`
/// nodes dispatch via `RemoteHelixWorkerExecutor`.
pub async fn select_worker_executor_for_task(
    db: &Db,
    task: &TeamworkTask,
    cfg: &TeamworkRunConfig,
) -> Arc<dyn WorkerExecutor> {
    match resolve_effective_target_node_id(task, cfg) {
        Some(node_id) => match worker_nodes::get_worker_node(db, &node_id).await {
            Ok(node) if node.kind == WORKER_KIND_CONTAINER_PROFILE => {
                Arc::new(EphemeralContainerExecutor::new(node_id))
            }
            Ok(node) if node.kind == WORKER_KIND_SSH_REMOTE => {
                Arc::new(SshRemoteWorkerExecutor::new(node_id))
            }
            _ => Arc::new(RemoteHelixWorkerExecutor::new(node_id)),
        },
        None => Arc::new(LocalWorkerExecutor),
    }
}

fn resolve_effective_config_options(
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
) -> HashMap<String, String> {
    let mut effective_config_options: HashMap<String, String> = role_cfg
        .map(|rc| rc.config_options.clone())
        .unwrap_or_default();
    if let Ok(task_opts) =
        serde_json::from_str::<HashMap<String, String>>(&task.config_options_json)
    {
        for (k, v) in task_opts {
            if !k.trim().is_empty() && !v.trim().is_empty() {
                effective_config_options.insert(k, v);
            }
        }
    }
    effective_config_options
}

fn is_model_config_key_name(key: &str) -> bool {
    matches!(
        service::normalized_config_key(key).as_str(),
        "model" | "devinversion"
    )
}

fn model_config_key_rank(key: &str) -> u8 {
    match service::normalized_config_key(key).as_str() {
        "model" => 0,
        "devinversion" => 1,
        _ => 2,
    }
}

fn clean_opt_string(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Effective binding policy for a Teamwork run. Workflow-compiled runs persist the
/// effective `strict`/`fallback` policy; classic runs (no workflow policy) keep the
/// legacy lenient behavior (warnings instead of hard task failures).
pub fn effective_run_binding_policy(cfg: &TeamworkRunConfig) -> WorkflowBindingPolicy {
    match cfg
        .binding_policy
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("strict") => WorkflowBindingPolicy::Strict,
        _ => WorkflowBindingPolicy::Fallback,
    }
}

/// Logical + optional explicit worker-pin binding carried by `RemoteTaskSpec`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RemoteTaskBindingSpec {
    pub agent_connection_id: Option<String>,
    pub agent_kind: Option<String>,
    pub agent_name: Option<String>,
    pub model: Option<String>,
    pub config_options: HashMap<String, String>,
    pub binding_policy: String,
    /// Full declared binding chain (high -> low) worker-side layer walk input.
    pub binding_layers: Vec<DeclaredBindingLayer>,
}

/// Resolves the binding fields carried by `RemoteTaskSpec` for a task dispatched to a
/// remote worker node.
///
/// - Workflow remote-target tasks (`node_config_json.binding_policy` set) are opaque:
///   declared logical refs / explicit pins / model are forwarded without coordinator
///   resolution or catalog validation.
/// - Classic / locally compiled tasks dispatched remotely translate coordinator-local
///   concrete agent ids into logical `agentKind`/`agentName` refs so the worker resolves
///   against its own connections/catalog; coordinator runtime/default agent UUIDs are
///   never written into `agent_connection_id`.
/// - Explicit worker pins (declared workflow pin or node mapping/node default) are kept;
///   node mapping beats node default when no higher agent ref is declared.
/// - Model-like config options are lifted into `model`; only non-model options remain in
///   `config_options`.
pub fn resolve_remote_task_spec_binding(
    task: &TeamworkTask,
    role_cfg: Option<&TeamRoleConfig>,
    mapping_remote_agent_connection_id: Option<&str>,
    node_default_agent_connection_id: Option<&str>,
    coordinator_agents: &[AgentConnection],
    policy: WorkflowBindingPolicy,
) -> RemoteTaskBindingSpec {
    let clean = clean_opt_string;
    let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
    let raw_node_pin = node_cfg
        .as_ref()
        .and_then(|cfg| clean(cfg.agent_connection_id.as_deref()));
    let raw_node_kind = node_cfg
        .as_ref()
        .and_then(|cfg| clean(cfg.agent_kind.as_deref()));
    let raw_node_name = node_cfg
        .as_ref()
        .and_then(|cfg| clean(cfg.agent_name.as_deref()));
    // Never forward a coordinator-local UUID to a worker: convert local pins to
    // logical kind/name refs (worker-side pins stay opaque).
    let (node_pin, node_kind, node_name) = sanitize_remote_agent_fields(
        raw_node_pin.clone(),
        raw_node_kind.clone(),
        raw_node_name.clone(),
        coordinator_agents,
    );
    let node_model = node_cfg
        .as_ref()
        .and_then(|cfg| clean(cfg.model.as_deref()));
    let node_declares_agent =
        node_pin.is_some() || node_kind.is_some() || node_name.is_some();
    let node_remote_declared = node_cfg.as_ref().is_some_and(|cfg| {
        clean(cfg.binding_policy.as_deref()).is_some()
            || raw_node_pin.is_some()
            || raw_node_kind.is_some()
            || raw_node_name.is_some()
            || node_model.is_some()
    });

    let raw_role_pin = role_cfg.and_then(|r| clean(r.agent_connection_id.as_deref()));
    let raw_role_kind = role_cfg.and_then(|r| clean(r.agent_kind.as_deref()));
    let raw_role_name = role_cfg.and_then(|r| clean(r.agent_name.as_deref()));
    let (role_pin, role_kind, role_name) = sanitize_remote_agent_fields(
        raw_role_pin.clone(),
        raw_role_kind.clone(),
        raw_role_name.clone(),
        coordinator_agents,
    );
    let role_declares_agent = role_pin.is_some() || role_kind.is_some() || role_name.is_some();

    let binding_layers: Vec<DeclaredBindingLayer> = node_cfg
        .as_ref()
        .map(|cfg| {
            cfg.binding_layers
                .iter()
                .map(|layer| {
                    let (pin, kind, name) = sanitize_remote_agent_fields(
                        layer.agent_connection_id.clone(),
                        layer.agent_kind.clone(),
                        layer.agent_name.clone(),
                        coordinator_agents,
                    );
                    DeclaredBindingLayer {
                        source: layer.source.clone(),
                        agent_connection_id: pin,
                        agent_kind: kind,
                        agent_name: name,
                        model: layer.model.clone(),
                        config_options: layer.config_options.clone(),
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let normalize_kind = |raw: Option<String>| {
        raw.map(|k| crate::workflows::normalize_agent_kind(&k))
            .filter(|k| !k.is_empty())
    };

    let mut agent_connection_id: Option<String> = None;
    let mut agent_kind: Option<String> = None;
    let mut agent_name: Option<String> = None;

    if node_remote_declared {
        // Remote-target workflow output stays opaque locally for logical refs/worker
        // pins, while coordinator-local pins were normalized to kind/name above.
        if node_declares_agent {
            agent_connection_id = node_pin;
            agent_kind = normalize_kind(node_kind);
            agent_name = node_name;
        } else if role_declares_agent {
            agent_connection_id = role_pin;
            agent_kind = normalize_kind(role_kind);
            agent_name = role_name;
        }
        if agent_connection_id.is_none() && agent_kind.is_none() && agent_name.is_none() {
            // No workflow declaration: coordinator node mapping pin > node default pin.
            agent_connection_id = clean(mapping_remote_agent_connection_id)
                .or_else(|| clean(node_default_agent_connection_id));
        }
    } else {
        // Classic / locally compiled task going to a worker: never forward coordinator
        // runtime/session/project default UUIDs; translate local connections to logical refs.
        let declared_pin = clean(task.agent_connection_id.as_deref())
            .or_else(|| role_pin.clone())
            .or_else(|| node_pin.clone());
        let declared_kind = role_kind.clone().or_else(|| node_kind.clone());
        let declared_name = role_name.clone().or_else(|| node_name.clone());
        if declared_pin.is_some() || declared_kind.is_some() || declared_name.is_some() {
            let local_match = declared_pin
                .as_deref()
                .and_then(|pid| coordinator_agents.iter().find(|a| a.id == pid));
            match local_match {
                Some(local) => {
                    if declared_kind.is_none() && declared_name.is_none() {
                        if let Some(kind) = local
                            .agent_kind
                            .as_deref()
                            .map(crate::workflows::normalize_agent_kind)
                            .filter(|k| !k.is_empty())
                        {
                            agent_kind = Some(kind);
                            agent_name = Some(local.name.trim().to_string());
                        } else if let Some(pin) =
                            clean(mapping_remote_agent_connection_id)
                                .or_else(|| clean(node_default_agent_connection_id))
                        {
                            agent_connection_id = Some(pin);
                        } else {
                            agent_name = Some(local.name.trim().to_string());
                        }
                    } else {
                        agent_kind = normalize_kind(declared_kind);
                        agent_name = declared_name;
                    }
                }
                None => {
                    if let Some(pid) = declared_pin {
                        // Explicit non-local (worker-side) pin.
                        agent_connection_id = Some(pid);
                        agent_kind = normalize_kind(declared_kind);
                        agent_name = declared_name;
                    } else {
                        agent_kind = normalize_kind(declared_kind);
                        agent_name = declared_name;
                    }
                }
            }
        } else {
            agent_connection_id = clean(mapping_remote_agent_connection_id)
                .or_else(|| clean(node_default_agent_connection_id));
        }
    }

    let mut config_options = resolve_effective_config_options(task, role_cfg);
    // Include declared layer options in the apply set so worker-side layer resolution
    // applies non-model options carried only in RemoteTaskSpec.bindingLayers.
    for layer in binding_layers.iter().rev() {
        for (k, v) in &layer.config_options {
            if k.trim().is_empty()
                || v.trim().is_empty()
                || is_model_config_key_name(k)
                || config_options.contains_key(k)
            {
                continue;
            }
            config_options.insert(k.clone(), v.clone());
        }
    }
    let model = node_model.or_else(|| {
        let mut model_keys: Vec<&String> = config_options
            .keys()
            .filter(|k| is_model_config_key_name(k))
            .collect();
        model_keys.sort_by_key(|k| (model_config_key_rank(k), k.to_ascii_lowercase()));
        model_keys
            .first()
            .and_then(|k| config_options.get(*k))
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    });
    config_options.retain(|k, v| {
        !k.trim().is_empty() && !v.trim().is_empty() && !is_model_config_key_name(k)
    });

    RemoteTaskBindingSpec {
        agent_connection_id,
        agent_kind,
        agent_name,
        model,
        config_options,
        binding_policy: policy.as_str().to_string(),
        binding_layers,
    }
}

// ---------------------------------------------------------------------------
// LocalWorkerExecutor
// ---------------------------------------------------------------------------

/// Configures the workspace for a local Teamwork worker session:
/// - Editing tasks (`task.use_worktree == true`) create a task worktree branched off
///   `run.integration_branch` (or repo `HEAD` if no integration branch exists).
/// - Read-only / QA / Review tasks (`task.use_worktree == false`) run with
///   `cwd = run.integration_worktree_path` via `session_working_dir_overrides` so they
///   inspect the exact integrated state of this run without touching the main checkout.
pub async fn prepare_local_worker_workspace(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    run: &TeamworkRun,
    task: &TeamworkTask,
    child_session_id: &str,
) -> Option<String> {
    let integration_wt = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && std::path::Path::new(s).exists())
        .map(String::from);

    if task.use_worktree {
        let branch = task
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                let short_run = &run.id[..8.min(run.id.len())];
                format!("helix/tw-{}-{}", short_run, task.task_key.to_lowercase())
            });
        let base_ref = run
            .integration_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        match service::create_or_reuse_session_worktree_from_ref_with_sink(
            sink,
            db,
            acp_manager,
            child_session_id.to_string(),
            Some(branch),
            base_ref,
        )
        .await
        {
            Ok(wt_sess) => {
                let _ = query(
                    "UPDATE teamwork_tasks SET worktree_branch = ?, updated_at = ? WHERE id = ?",
                )
                .bind(&wt_sess.worktree_branch)
                .bind(&Utc::now())
                .bind(&task.id)
                .execute(db)
                .await;
                return wt_sess.worktree_path;
            }
            Err(e) => {
                if let Some(ref int_wt) = integration_wt {
                    acp_manager
                        .session_working_dir_overrides
                        .lock()
                        .await
                        .insert(child_session_id.to_string(), int_wt.clone());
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
                        "Worktree requested for {} but fell back to {}: {}",
                        task.task_key,
                        if integration_wt.is_some() {
                            "run integration worktree"
                        } else {
                            "shared workspace"
                        },
                        e
                    ),
                )
                .await;
                return integration_wt;
            }
        }
    }

    if let Some(int_wt) = integration_wt {
        acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .insert(child_session_id.to_string(), int_wt.clone());
        return Some(int_wt);
    }

    None
}

pub struct LocalWorkerExecutor;

const WORKER_WAKEUP_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeupWaitOutcome {
    ReCheck,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContinuationStepDecision {
    StopTaskFinished,
    StopCancelled,
    WaitForWakeup,
    SendNudge,
}

pub async fn wait_for_wakeup_or_cancel(
    notified: std::pin::Pin<&mut tokio::sync::futures::Notified<'_>>,
    run_cancel_rx: &mut Option<tokio::sync::watch::Receiver<bool>>,
    poll_interval: Duration,
) -> WakeupWaitOutcome {
    if let Some(rx) = run_cancel_rx.as_mut() {
        if *rx.borrow() {
            return WakeupWaitOutcome::Cancelled;
        }
        let outcome = tokio::select! {
            _ = notified => Ok(WakeupWaitOutcome::ReCheck),
            changed = rx.changed() => {
                match changed {
                    Ok(()) => {
                        if *rx.borrow() {
                            Ok(WakeupWaitOutcome::Cancelled)
                        } else {
                            Ok(WakeupWaitOutcome::ReCheck)
                        }
                    }
                    Err(_) => {
                        if *rx.borrow() {
                            Ok(WakeupWaitOutcome::Cancelled)
                        } else {
                            Err(())
                        }
                    }
                }
            }
            _ = tokio::time::sleep(poll_interval) => Ok(WakeupWaitOutcome::ReCheck),
        };
        match outcome {
            Ok(wait_outcome) => return wait_outcome,
            Err(()) => {
                // Sender was dropped without signalling cancellation. Clear the
                // receiver so subsequent waits do not tight-spin on `Err(_)`.
                *run_cancel_rx = None;
                return WakeupWaitOutcome::ReCheck;
            }
        }
    }

    tokio::select! {
        _ = notified => WakeupWaitOutcome::ReCheck,
        _ = tokio::time::sleep(poll_interval) => WakeupWaitOutcome::ReCheck,
    }
}

/// Evaluate what the worker continuation loop should do next after a turn ends.
///
/// Checks task/run status before inspecting wakeup/turn guards (so completed or
/// cancelled tasks exit immediately even when a recurring wakeup is still
/// pending), and re-verifies task/run status AFTER observing that all wakeup
/// and active-turn guards are clear (preventing a TOCTOU race where a wakeup
/// turn completes the task and drops its `WakeupDispatchGuard` between the
/// initial status read and the guard checks).
pub async fn evaluate_worker_continuation_step<F, Fut>(
    db: &Db,
    acp_manager: &AcpSessionManager,
    run_id: &str,
    task_id: &str,
    child_session_id: &str,
    run_cancel_rx: Option<&tokio::sync::watch::Receiver<bool>>,
    before_guard_check: F,
) -> ContinuationStepDecision
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    if run_cancel_rx.is_some_and(|rx| *rx.borrow()) {
        return ContinuationStepDecision::StopCancelled;
    }
    let Ok(current) = get_teamwork_task(db, task_id).await else {
        return ContinuationStepDecision::StopTaskFinished;
    };
    if current.status != "in_progress" {
        return ContinuationStepDecision::StopTaskFinished;
    }
    if let Ok(current_run) = get_teamwork_run(db, run_id).await {
        if current_run.status == "cancelled" {
            return ContinuationStepDecision::StopCancelled;
        }
    }

    before_guard_check().await;

    // Loop substeps (review/fix loop children) must never be held hostage by a
    // self-scheduled wakeup: the loop advances on the child reporting its result
    // or finishing its turn, so the pending-wakeup guard is skipped for them.
    // An active turn and an in-flight wakeup dispatch are still waited on (never
    // nudge a working agent or race a wakeup prompt). Non-loop workers keep the
    // original wakeup-aware pause. Loop substeps reuse the parent loop task row,
    // whose persisted `node_kind` stays `"loop"` (the in-memory substep struct
    // carries `"loop_substep"`), so both spellings identify a loop child here.
    let is_loop_substep = matches!(current.node_kind.as_str(), "loop" | "loop_substep");
    let has_pending = crate::captain_wakeups::has_pending_wakeup(db, child_session_id)
        .await
        .unwrap_or(false);
    let wakeup_in_flight = acp_manager.has_in_flight_wakeup_dispatch(child_session_id);
    let turn_active = acp_manager.has_active_turn(child_session_id);

    if turn_active || wakeup_in_flight || (!is_loop_substep && has_pending) {
        return ContinuationStepDecision::WaitForWakeup;
    }

    // Re-verify after all wakeup/turn guards read `false` so a task that
    // completed or was cancelled while transitioning out of a wakeup turn
    // can never receive a spurious continuation nudge.
    if run_cancel_rx.is_some_and(|rx| *rx.borrow()) {
        return ContinuationStepDecision::StopCancelled;
    }
    let Ok(rechecked) = get_teamwork_task(db, task_id).await else {
        return ContinuationStepDecision::StopTaskFinished;
    };
    if rechecked.status != "in_progress" {
        return ContinuationStepDecision::StopTaskFinished;
    }
    if let Ok(rechecked_run) = get_teamwork_run(db, run_id).await {
        if rechecked_run.status == "cancelled" {
            return ContinuationStepDecision::StopCancelled;
        }
    }

    ContinuationStepDecision::SendNudge
}

#[async_trait]
impl WorkerExecutor for LocalWorkerExecutor {
    async fn execute(&self, ctx: WorkerExecContext) -> WorkerExecOutcome {
        let WorkerExecContext {
            sink,
            db,
            acp_manager,
            run,
            cfg,
            task,
        } = ctx;

        let parent_session = match service::get_session(&db, run.session_id.clone()).await {
            Ok(s) => s,
            Err(e) => {
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, e.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(e),
                };
            }
        };

        let role_cfg = find_role_config(&cfg.roles, &task.assigned_role);
        let clean_agent = |raw: Option<&str>| {
            raw.map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        };
        let agent_id = clean_agent(task.agent_connection_id.as_deref())
            .or_else(|| clean_agent(role_cfg.and_then(|r| r.agent_connection_id.as_deref())))
            .or_else(|| clean_agent(parent_session.agent_connection_id.as_deref()));

        let child_title = format!("[{}] {}", task.task_key, task.title);
        let child_session = match service::create_session(
            &db,
            parent_session.project_id.clone(),
            child_title,
            agent_id,
        )
        .await
        {
            Ok(s) => s,
            Err(e) => {
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, e.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(e),
                };
            }
        };

        let now = Utc::now();
        let _ = query("UPDATE sessions SET parent_session_id = ?, updated_at = ? WHERE id = ?")
            .bind(&run.session_id)
            .bind(&now)
            .bind(&child_session.id)
            .execute(&db)
            .await;

        let local_os = std::env::consts::OS;
        let _ = query(
            "UPDATE teamwork_tasks SET worker_session_id = ?, resolved_os = COALESCE(resolved_os, ?), updated_at = ? WHERE id = ?",
        )
        .bind(&child_session.id)
        .bind(local_os)
        .bind(&now)
        .bind(&task.id)
        .execute(&db)
        .await;

        let _ = prepare_local_worker_workspace(
            sink.as_ref(),
            &db,
            &acp_manager,
            &run,
            &task,
            &child_session.id,
        )
        .await;

        if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
            emit_task_updated(sink.as_ref(), &updated);
        }

        if cfg.auto_approve_workers {
            acp_manager
                .session_allow_all
                .lock()
                .await
                .insert(child_session.id.clone());
        }

        acp_manager
            .browser_pool
            .mark_headless_only(&child_session.id)
            .await;

        acp_manager.teamwork_session_bindings.lock().await.insert(
            child_session.id.clone(),
            TeamworkSessionBinding::Worker {
                run_id: run.id.clone(),
                task_id: task.id.clone(),
                task_key: task.task_key.clone(),
                role: task.assigned_role.clone(),
                parent_session_id: run.session_id.clone(),
            },
        );

        let effective_config_options = resolve_effective_config_options(&task, role_cfg);
        let binding_policy = effective_run_binding_policy(&cfg);
        let mut apply_warnings: Vec<BindingWarning> = Vec::new();

        if !effective_config_options.is_empty() {
            match service::ensure_acp_session_connected(
                sink.clone(),
                &db,
                &acp_manager,
                child_session.id.clone(),
            )
            .await
            {
                Ok(_) => {
                    // Model failures keep MODEL_APPLY_FAILED; auxiliary option failures
                    // get CONFIG_OPTION_APPLY_FAILED so they are never mislabeled.
                    let runtime_model_option_id = acp_manager
                        .sessions
                        .lock()
                        .await
                        .get(&child_session.id)
                        .and_then(|cached| {
                            cached
                                .config_options
                                .iter()
                                .find(|opt| service::is_model_config_option(opt))
                                .map(|opt| opt.id.clone())
                        });
                    for (k, v) in &effective_config_options {
                        if let Err(err) = service::set_session_config_option(
                            sink.clone(),
                            &db,
                            &acp_manager,
                            child_session.id.clone(),
                            k.clone(),
                            v.clone(),
                        )
                        .await
                        {
                            let is_model_key = is_model_config_key_name(k)
                                || runtime_model_option_id.as_deref() == Some(k.trim());
                            apply_warnings.push(runtime_config_apply_warning(
                                k,
                                v,
                                err,
                                is_model_key,
                                binding_policy,
                            ));
                        }
                    }
                }
                Err(err) => {
                    // A failed connect previously skipped model/config application while
                    // send_prompt later reconnected with defaults, silently bypassing strict
                    // bindings. Record it as a model apply failure instead.
                    apply_warnings.push(BindingWarning {
                        code: CODE_MODEL_APPLY_FAILED.to_string(),
                        layer: "runtimeApply".to_string(),
                        reference: "sessionConnect".to_string(),
                        reason: err,
                    });
                }
            }
        }

        if !apply_warnings.is_empty() {
            for warning in &apply_warnings {
                let _ = add_teamwork_note(
                    &db,
                    sink.as_ref(),
                    run.id.clone(),
                    Some(task.id.clone()),
                    "system".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!(
                        "Binding [{}] {} ({} '{}'): {}",
                        warning.code,
                        task.task_key,
                        warning.layer,
                        warning.reference,
                        warning.reason
                    ),
                )
                .await;
            }
            record_task_apply_warnings(&db, &task.id, &apply_warnings).await;
            if binding_policy == WorkflowBindingPolicy::Strict {
                let err = apply_warnings
                    .iter()
                    .map(|warning| {
                        format!(
                            "{}: failed to apply {}: {}",
                            warning.code,
                            if warning.reference == "sessionConnect" {
                                "ACP session connect".to_string()
                            } else {
                                format!("config option '{}'", warning.reference)
                            },
                            warning.reason
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                acp_manager
                    .teamwork_session_bindings
                    .lock()
                    .await
                    .remove(&child_session.id);
                acp_manager
                    .session_working_dir_overrides
                    .lock()
                    .await
                    .remove(&child_session.id);
                acp_manager
                    .browser_pool
                    .close_session(&child_session.id)
                    .await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                acp_manager.close_session_acp(&child_session.id).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        }

        super::mcp::clear_output_validation_error(&task.id);
        let prompt = match build_worker_prompt_checked(&db, &run, &task, role_cfg).await {
            Ok(p) => p,
            Err(err) => {
                let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
                    &db,
                    sink.as_ref(),
                    std::slice::from_ref(&child_session.id),
                )
                .await;
                acp_manager
                    .teamwork_session_bindings
                    .lock()
                    .await
                    .remove(&child_session.id);
                acp_manager
                    .session_working_dir_overrides
                    .lock()
                    .await
                    .remove(&child_session.id);
                acp_manager
                    .browser_pool
                    .close_session(&child_session.id)
                    .await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                acp_manager.close_session_acp(&child_session.id).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };
        let mut prompt_res = service::send_prompt(
            sink.clone(),
            &db,
            &acp_manager,
            child_session.id.clone(),
            prompt,
            None,
        )
        .await;

        let mut cancelled_while_waiting = false;
        if prompt_res.is_ok() {
            let max_continuations = if task.max_retries < 0 {
                10
            } else {
                task.max_retries.clamp(0, 10)
            } as usize;
            let mut continuations_used: usize = 0;
            let mut run_cancel_rx = acp_manager
                .teamwork_cancel_tokens
                .lock()
                .await
                .get(&run.id)
                .map(|tx| tx.subscribe());

            loop {
                match evaluate_worker_continuation_step(
                    &db,
                    &acp_manager,
                    &run.id,
                    &task.id,
                    &child_session.id,
                    run_cancel_rx.as_ref(),
                    || async {},
                )
                .await
                {
                    ContinuationStepDecision::StopCancelled => {
                        cancelled_while_waiting = true;
                        break;
                    }
                    ContinuationStepDecision::StopTaskFinished => {
                        break;
                    }
                    ContinuationStepDecision::WaitForWakeup => {
                        // Wakeup-aware pause: while the worker has a pending scheduled
                        // wakeup or a wakeup-dispatched/active turn running, wait
                        // reactively without consuming `max_continuations`, keeping
                        // `teamwork_session_bindings` and the ACP session alive.
                        let session_notify = acp_manager.session_wakeup_notifier(&child_session.id);
                        let notified = session_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();

                        // Re-check after enabling notification so we cannot miss a
                        // wakeup completion that raced with registration.
                        let still_pending =
                            crate::captain_wakeups::has_pending_wakeup(&db, &child_session.id)
                                .await
                                .unwrap_or(false);
                        let still_in_flight =
                            acp_manager.has_in_flight_wakeup_dispatch(&child_session.id);
                        let still_active = acp_manager.has_active_turn(&child_session.id);
                        if !still_pending && !still_in_flight && !still_active {
                            continue;
                        }

                        if wait_for_wakeup_or_cancel(
                            notified,
                            &mut run_cancel_rx,
                            WORKER_WAKEUP_WAIT_POLL_INTERVAL,
                        )
                        .await
                            == WakeupWaitOutcome::Cancelled
                        {
                            cancelled_while_waiting = true;
                            break;
                        }
                        continue;
                    }
                    ContinuationStepDecision::SendNudge => {
                        if matches!(task.node_kind.as_str(), "loop" | "loop_substep") {
                            // A loop child finishing its turn must not keep a
                            // self-scheduled wakeup armed: cancel it so the loop can
                            // only advance via `teamwork_report_task_result`.
                            let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
                                &db,
                                sink.as_ref(),
                                std::slice::from_ref(&child_session.id),
                            )
                            .await;
                        }
                    }
                }

                if continuations_used >= max_continuations {
                    break;
                }
                continuations_used += 1;

                let nudge = if let Some(val_err) =
                    super::mcp::take_output_validation_error(&task.id)
                {
                    format!(
                        "[Helix Orchestrator] Your previous `teamwork_report_task_result` call was rejected due to structured output validation errors:\n{}\n\nFix these missing or invalid fields (ensuring any declared `file_path` / `file_path_array` paths exist on disk) and call `teamwork_report_task_result` again with valid `outputs`.",
                        val_err
                    )
                } else if matches!(task.node_kind.as_str(), "loop" | "loop_substep") {
                    "[Helix Orchestrator] You ended your turn without calling `teamwork_report_task_result`. This task runs inside a review/fix loop: the loop engine advances as soon as you report, and it runs the `postFixCheck` verification itself after your turn. Do not schedule wakeups or start background/detached processes to wait on long-running work; run only quick synchronous checks, then call `teamwork_report_task_result` with outcome `completed`, `needs_rework`, or `failed`.".to_string()
                } else {
                    "[Helix Orchestrator] You ended your turn without calling `teamwork_report_task_result`. Continue working (or schedule a wakeup with `app_schedule_wakeup` if waiting on a long-running command or external condition), verify your acceptance criteria, and call `teamwork_report_task_result` with outcome `completed`, `needs_rework`, or `failed`.".to_string()
                };
                prompt_res = service::send_prompt(
                    sink.clone(),
                    &db,
                    &acp_manager,
                    child_session.id.clone(),
                    nudge,
                    None,
                )
                .await;
                if prompt_res.is_err() {
                    break;
                }
            }
        }

        // Cancel any lingering pending wakeups for this worker session so
        // orphaned timers never fire after the task exits or is cancelled.
        let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
            &db,
            sink.as_ref(),
            std::slice::from_ref(&child_session.id),
        )
        .await;

        acp_manager
            .teamwork_session_bindings
            .lock()
            .await
            .remove(&child_session.id);

        acp_manager
            .session_working_dir_overrides
            .lock()
            .await
            .remove(&child_session.id);

        acp_manager
            .browser_pool
            .close_session(&child_session.id)
            .await;

        // Check if worker reported outcome via MCP
        let remaining_validation_err = super::mcp::take_output_validation_error(&task.id);
        let mut final_status = "failed".to_string();
        let mut final_error = None;
        if let Ok(current) = get_teamwork_task(&db, &task.id).await {
            if current.status == "in_progress" {
                match prompt_res {
                    Ok(()) => {
                        let msg = if cancelled_while_waiting {
                            "Worker cancelled while waiting on scheduled wakeup.".to_string()
                        } else if let Some(val_err) = remaining_validation_err {
                            format!(
                                "Worker finished without satisfying structured output contract: {}",
                                val_err
                            )
                        } else {
                            "Worker finished without calling teamwork_report_task_result."
                                .to_string()
                        };
                        let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                        final_error = Some(msg);
                    }
                    Err(err) => {
                        let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                        final_error = Some(err);
                    }
                }
            } else {
                final_status = current.status.clone();
                // Loop substeps reuse the parent loop task row; their transient
                // `completed` status is restored to `in_progress` by
                // `WorkerExecutorLoopSubstepRunner::run_substep`, which emits the
                // parent update. Emitting here would flicker the loop task to
                // COMPLETED between iterations.
                if task.node_kind != "loop_substep" {
                    emit_task_updated(sink.as_ref(), &current);
                }
            }
        }

        // Close the worker's ACP process and browser pool now that its final
        // output and task outcome have been persisted to SQLite.
        acp_manager.close_session_acp(&child_session.id).await;

        WorkerExecOutcome {
            task_id: task.id,
            status: final_status,
            error: final_error,
        }
    }

    async fn cancel(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        task_id: &str,
    ) -> Result<(), String> {
        let task = get_teamwork_task(db, task_id).await?;
        if let Some(wsid) = task.worker_session_id {
            let _ = crate::captain_wakeups::cancel_all_pending_wakeups_for_sessions(
                db,
                None,
                std::slice::from_ref(&wsid),
            )
            .await;
            acp_manager.notify_session_wakeup(&wsid);
            acp_manager
                .teamwork_session_bindings
                .lock()
                .await
                .remove(&wsid);
            let _ = service::cancel_prompt_for_session(None, Some(db), acp_manager, wsid.clone())
                .await;
            acp_manager.close_session_acp(&wsid).await;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// RemoteHelixWorkerExecutor
// ---------------------------------------------------------------------------

/// Connection overrides passed by `EphemeralContainerExecutor` when delegating to
/// `RemoteHelixWorkerExecutor` against a freshly booted container's `helix-server`.
#[derive(Debug, Clone)]
pub struct RemotePeerOverride {
    pub url: String,
    pub token: String,
    pub device_id: Option<String>,
    pub os: Option<String>,
    pub default_working_dir: Option<String>,
}

pub struct RemoteHelixWorkerExecutor {
    pub node_id: String,
    pub peer_override: Option<RemotePeerOverride>,
}

impl RemoteHelixWorkerExecutor {
    pub fn new(node_id: String) -> Self {
        Self {
            node_id,
            peer_override: None,
        }
    }

    pub fn with_peer_override(node_id: String, peer_override: RemotePeerOverride) -> Self {
        Self {
            node_id,
            peer_override: Some(peer_override),
        }
    }
}

/// Convert an HTTP(S) base URL to a WebSocket `/api/events` URL with paired-device query auth.
pub fn build_peer_events_ws_url(
    base_url: &str,
    token: Option<&str>,
    device_id: Option<&str>,
) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{}", rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{}", rest)
    } else {
        return Err(format!(
            "Unsupported worker node URL scheme (expected http:// or https://): {}",
            base_url
        ));
    };

    let mut url = url::Url::parse(&format!("{}/api/events", ws_base))
        .map_err(|e| format!("Invalid peer WebSocket URL: {}", e))?;
    {
        let mut qp = url.query_pairs_mut();
        if let Some(tok) = token.filter(|s| !s.is_empty()) {
            qp.append_pair("token", tok);
        }
        if let Some(dev) = device_id.filter(|s| !s.is_empty()) {
            qp.append_pair("deviceId", dev);
        }
    }
    Ok(url.to_string())
}

/// Convert an HTTP(S) base URL to a WebSocket `/api/events` URL using a single-use WS upgrade ticket.
pub fn build_peer_events_ws_url_with_ticket(base_url: &str, ticket: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{}", rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{}", rest)
    } else {
        return Err(format!(
            "Unsupported worker node URL scheme (expected http:// or https://): {}",
            base_url
        ));
    };

    let mut url = url::Url::parse(&format!("{}/api/events", ws_base))
        .map_err(|e| format!("Invalid peer WebSocket URL: {}", e))?;
    url.query_pairs_mut().append_pair("ticket", ticket.trim());
    Ok(url.to_string())
}

async fn request_peer_ws_ticket(
    client: &reqwest::Client,
    peer_url: &str,
    peer_token: &str,
    peer_device_id: Option<&str>,
) -> Result<Option<String>, String> {
    let ticket_url = format!("{}/api/auth/ws-ticket", peer_url.trim_end_matches('/'));
    let mut req = client
        .post(&ticket_url)
        .header("Authorization", format!("Bearer {}", peer_token));
    if let Some(dev_id) = peer_device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to request WS ticket from {}: {}", ticket_url, e))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Peer WS ticket request failed (HTTP {}): {}",
            status, body
        ));
    }
    let json_val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid WS ticket response: {}", e))?;
    let ticket = json_val
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "Peer WS ticket response missing 'ticket' field".to_string())?;
    Ok(Some(ticket))
}

async fn merge_task_node_config_value(
    db: &Db,
    task_id: &str,
    key: &str,
    value: Value,
) -> Result<(), String> {
    let task = get_teamwork_task(db, task_id).await?;
    let mut map = match task
        .node_config_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match serde_json::from_str::<Value>(raw) {
            Ok(Value::Object(existing)) => existing,
            _ => serde_json::Map::new(),
        },
        None => serde_json::Map::new(),
    };
    map.insert(key.to_string(), value);
    let serialized =
        serde_json::to_string(&Value::Object(map)).map_err(|e| e.to_string())?;
    let now = Utc::now();
    query("UPDATE teamwork_tasks SET node_config_json = ?, updated_at = ? WHERE id = ?")
        .bind(&serialized)
        .bind(&now)
        .bind(task_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Persists local executor config-option apply failures on the task snapshot without
/// clobbering compiled workflow node config fields.
async fn record_task_apply_warnings(db: &Db, task_id: &str, warnings: &[BindingWarning]) {
    if warnings.is_empty() {
        return;
    }
    if let Ok(value) = serde_json::to_value(warnings) {
        let _ = merge_task_node_config_value(db, task_id, "bindingApplyWarnings", value).await;
    }
}

fn warning_identity(warning: &Value) -> String {
    format!(
        "{}|{}|{}|{}",
        warning.get("code").and_then(|v| v.as_str()).unwrap_or(""),
        warning.get("layer").and_then(|v| v.as_str()).unwrap_or(""),
        warning
            .get("reference")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        warning
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
    )
}

/// Records a worker-reported `worker:binding_resolved` payload on the coordinator task
/// (`node_config_json.resolvedBinding`, preserving compiled data), emits a task update,
/// and adds one run note for the initial resolution plus one note per new warning.
pub async fn record_worker_binding_resolved(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    task_id: &str,
    task_key: &str,
    payload: &Value,
) -> Result<(), String> {
    let task = get_teamwork_task(db, task_id).await?;
    let previous_binding = task
        .node_config_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.get("resolvedBinding").cloned());
    let mut seen_warnings: HashSet<String> = previous_binding
        .as_ref()
        .and_then(|binding| binding.get("warnings"))
        .and_then(|warnings| warnings.as_array())
        .map(|warnings| warnings.iter().map(warning_identity).collect())
        .unwrap_or_default();

    merge_task_node_config_value(db, task_id, "resolvedBinding", payload.clone()).await?;
    if let Ok(updated) = get_teamwork_task(db, task_id).await {
        emit_task_updated(sink, &updated);
    }

    if previous_binding.is_none() {
        let agent = payload.get("agent");
        let agent_name = agent
            .and_then(|a| a.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let agent_kind = agent
            .and_then(|a| a.get("kind"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let agent_id = agent
            .and_then(|a| a.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let agent_source = agent
            .and_then(|a| a.get("source"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let model = payload.get("model");
        let model_status = model
            .and_then(|m| m.get("status"))
            .and_then(|v| v.as_str())
            .unwrap_or("default");
        let model_label = if model_status == "default" {
            "agent/session default".to_string()
        } else {
            let value = model
                .and_then(|m| m.get("value"))
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            let display = model
                .and_then(|m| m.get("displayName"))
                .and_then(|v| v.as_str());
            let source = model
                .and_then(|m| m.get("source"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match display {
                Some(name) if name != value => {
                    format!("{} ({}) [{}] via {}", name, value, model_status, source)
                }
                _ => format!("{} [{}] via {}", value, model_status, source),
            }
        };
        let kind_label = if agent_kind.trim().is_empty() {
            "unknown kind".to_string()
        } else {
            agent_kind.trim().to_string()
        };
        let _ = add_teamwork_note(
            db,
            sink,
            run_id.to_string(),
            Some(task_id.to_string()),
            "system".to_string(),
            "Worker".to_string(),
            "status".to_string(),
            format!(
                "Worker resolved binding for task '{}': agent {} ({}; {}) via {}; model {}",
                task_key, agent_name, kind_label, agent_id, agent_source, model_label
            ),
        )
        .await;
    }

    if let Some(warnings) = payload.get("warnings").and_then(|w| w.as_array()) {
        for warning in warnings {
            if !seen_warnings.insert(warning_identity(warning)) {
                continue;
            }
            let code = warning
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("BINDING_WARNING");
            let layer = warning
                .get("layer")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let reference = warning
                .get("reference")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let reason = warning
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let _ = add_teamwork_note(
                db,
                sink,
                run_id.to_string(),
                Some(task_id.to_string()),
                "system".to_string(),
                "Worker".to_string(),
                "status".to_string(),
                format!(
                    "Binding [{}] {} ({} '{}'): {}",
                    code, task_key, layer, reference, reason
                ),
            )
            .await;
        }
    }
    Ok(())
}

#[derive(Debug, Default)]
pub struct PeerStreamBridgeState {
    pub accumulated_text: String,
    pub finished: bool,
    pub finished_status: Option<String>,
    pub finished_error: Option<String>,
    pub remote_session_id: Option<String>,
    pub remote_working_dir: Option<String>,
}

/// Bridge a single JSON message from a peer's `/api/events` WebSocket into coordinator
/// `EventSink` events (`teamwork:worker-stream`, `prompt-update`, `teamwork:stats_updated` /
/// `teamwork:stats-updated`) and optional `session_turn_metrics` persistence.
///
/// Returns `true` when the event is a `worker:finished` for `remote_task_id`.
pub async fn bridge_peer_worker_event(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    run_id: &str,
    task_id: &str,
    task_key: &str,
    node_id: &str,
    remote_task_id: &str,
    child_session_id: &str,
    project_id: Option<&str>,
    raw_msg: &str,
    state: &mut PeerStreamBridgeState,
) -> bool {
    let Ok(envelope) = serde_json::from_str::<Value>(raw_msg) else {
        return false;
    };
    let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
        return false;
    };
    let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
    let msg_remote_id = payload
        .get("remoteTaskId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if msg_remote_id != remote_task_id {
        return false;
    }

    match event_name {
        "worker:chunk" => {
            let kind = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("text");
            let delta = payload.get("delta").and_then(|v| v.as_str()).unwrap_or("");
            if !delta.is_empty() {
                if kind == "thought" {
                    if let Some(s) = sink {
                        s.emit(
                            "prompt-update",
                            json!({
                                "session_id": child_session_id,
                                "type": "thoughtDelta",
                                "delta": delta,
                            }),
                        );
                    }
                } else {
                    state.accumulated_text.push_str(delta);
                    if let Some(s) = sink {
                        s.emit(
                            "prompt-update",
                            json!({
                                "session_id": child_session_id,
                                "type": "delta",
                                "delta": delta,
                            }),
                        );
                    }
                }
                emit_worker_stream(
                    sink,
                    json!({
                        "runId": run_id,
                        "taskId": task_id,
                        "taskKey": task_key,
                        "nodeId": node_id,
                        "remoteTaskId": remote_task_id,
                        "sessionId": child_session_id,
                        "kind": kind,
                        "delta": delta,
                    }),
                );
            }
            false
        }
        "worker:tool_call" => {
            if let Some(s) = sink {
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": child_session_id,
                        "type": "toolCall",
                        "toolCallId": payload.get("toolCallId"),
                        "title": payload.get("title"),
                        "name": payload.get("name"),
                        "status": payload.get("status"),
                        "kind": payload.get("kind"),
                        "command": payload.get("command"),
                        "output": payload.get("output"),
                    }),
                );
            }
            emit_worker_stream(
                sink,
                json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "taskKey": task_key,
                    "nodeId": node_id,
                    "remoteTaskId": remote_task_id,
                    "sessionId": child_session_id,
                    "kind": "tool_call",
                    "toolCallId": payload.get("toolCallId"),
                    "title": payload.get("title"),
                    "name": payload.get("name"),
                    "status": payload.get("status"),
                    "toolKind": payload.get("kind"),
                    "command": payload.get("command"),
                    "output": payload.get("output"),
                }),
            );
            false
        }
        "worker:status" => {
            emit_worker_stream(
                sink,
                json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "taskKey": task_key,
                    "nodeId": node_id,
                    "remoteTaskId": remote_task_id,
                    "sessionId": child_session_id,
                    "kind": "status",
                    "status": payload.get("status"),
                    "message": payload.get("message"),
                }),
            );
            false
        }
        "worker:stats" => {
            let usage = payload.get("usage");
            let input_tokens = usage
                .and_then(|u| {
                    u.get("inputTokens")
                        .or_else(|| u.get("input_tokens"))
                        .and_then(|v| v.as_i64())
                })
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| {
                    u.get("outputTokens")
                        .or_else(|| u.get("output_tokens"))
                        .and_then(|v| v.as_i64())
                })
                .unwrap_or(0);
            let cached_read_tokens = usage
                .and_then(|u| {
                    u.get("cachedReadTokens")
                        .or_else(|| u.get("cached_read_tokens"))
                        .and_then(|v| v.as_i64())
                })
                .unwrap_or(0);
            let total_tokens = usage
                .and_then(|u| {
                    u.get("totalTokens")
                        .or_else(|| u.get("total_tokens"))
                        .and_then(|v| v.as_i64())
                })
                .unwrap_or(input_tokens + output_tokens);
            let steps = payload
                .get("steps")
                .and_then(|v| v.as_i64())
                .unwrap_or(if payload.get("stopReason").is_some() {
                    1
                } else {
                    0
                });
            let llm_ms = payload.get("llmMs").and_then(|v| v.as_i64()).unwrap_or(0);
            let tool_ms = payload.get("toolMs").and_then(|v| v.as_i64()).unwrap_or(0);
            let ttft_ms = payload.get("ttftMs").and_then(|v| v.as_i64());

            if total_tokens > 0 || steps > 0 || llm_ms > 0 || tool_ms > 0 {
                let metric_id = Uuid::new_v4().to_string();
                let now_str = Utc::now().to_rfc3339();
                let _ = query(
                    r#"INSERT INTO session_turn_metrics (
                        id, session_id, project_id, steps, llm_ms, tool_ms, ttft_ms,
                        input_tokens, output_tokens, cached_read_tokens, total_tokens, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
                )
                .bind(&metric_id)
                .bind(child_session_id)
                .bind(project_id)
                .bind(steps)
                .bind(llm_ms)
                .bind(tool_ms)
                .bind(ttft_ms)
                .bind(input_tokens)
                .bind(output_tokens)
                .bind(cached_read_tokens)
                .bind(total_tokens)
                .bind(&now_str)
                .execute(db)
                .await;
            }

            if let Ok(stats) = get_teamwork_run_stats(db, run_id).await {
                emit_stats_updated(sink, &stats);
            }
            false
        }
        "worker:binding_resolved" => {
            let _ = record_worker_binding_resolved(db, sink, run_id, task_id, task_key, &payload)
                .await;
            emit_worker_stream(
                sink,
                json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "taskKey": task_key,
                    "nodeId": node_id,
                    "remoteTaskId": remote_task_id,
                    "sessionId": child_session_id,
                    "kind": "binding_resolved",
                    "agent": payload.get("agent"),
                    "model": payload.get("model"),
                    "warnings": payload.get("warnings"),
                }),
            );
            false
        }
        "worker:finished" => {
            state.finished = true;
            state.finished_status = payload
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            state.finished_error = payload
                .get("error")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            state.remote_session_id = payload
                .get("remoteSessionId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            state.remote_working_dir = payload
                .get("remoteWorkingDir")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());

            if let Some(err) = state.finished_error.as_deref() {
                if err.starts_with("BINDING_UNRESOLVED") {
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run_id.to_string(),
                        Some(task_id.to_string()),
                        "system".to_string(),
                        "Worker".to_string(),
                        "status".to_string(),
                        format!(
                            "Binding [BINDING_UNRESOLVED] Worker rejected task '{}': {}",
                            task_key, err
                        ),
                    )
                    .await;
                }
            }

            emit_worker_stream(
                sink,
                json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "taskKey": task_key,
                    "nodeId": node_id,
                    "remoteTaskId": remote_task_id,
                    "sessionId": child_session_id,
                    "kind": "finished",
                    "status": state.finished_status,
                    "error": state.finished_error,
                    "durationMs": payload.get("durationMs"),
                    "remoteSessionId": state.remote_session_id,
                    "remoteWorkingDir": state.remote_working_dir,
                }),
            );
            if let Some(s) = sink {
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": child_session_id,
                        "type": "stop",
                    }),
                );
            }
            true
        }
        _ => false,
    }
}

fn parse_ws_mcp_request(raw_msg: &str, expected_remote_task_id: &str) -> Option<(String, String)> {
    let envelope = serde_json::from_str::<Value>(raw_msg).ok()?;
    if envelope.get("event").and_then(|v| v.as_str()) != Some("worker:mcp_request") {
        return None;
    }
    let payload = envelope.get("payload")?;
    let msg_remote_id = payload.get("remoteTaskId").and_then(|v| v.as_str())?;
    if msg_remote_id != expected_remote_task_id {
        return None;
    }
    let request_id = payload
        .get("requestId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let body = match payload.get("body") {
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
        None => return None,
    };
    Some((request_id, body))
}

#[async_trait]
impl WorkerExecutor for RemoteHelixWorkerExecutor {
    async fn execute(&self, ctx: WorkerExecContext) -> WorkerExecOutcome {
        let WorkerExecContext {
            sink,
            db,
            acp_manager,
            run,
            cfg,
            task,
        } = ctx;

        // 1. Resolve worker node
        let node = match worker_nodes::get_worker_node(&db, &self.node_id).await {
            Ok(n) => n,
            Err(e) => {
                let msg = format!("Failed to resolve worker node '{}': {}", self.node_id, e);
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        if !node.enabled {
            let msg = format!("Worker node '{}' is disabled.", node.name);
            let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id: task.id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }
        let kind_allowed = node.kind == WORKER_KIND_REMOTE_HELIX
            || (self.peer_override.is_some()
                && (node.kind == WORKER_KIND_CONTAINER_PROFILE
                    || node.kind == WORKER_KIND_SSH_REMOTE));
        if !kind_allowed {
            let msg = format!(
                "Worker node '{}' has unsupported kind '{}' for remote execution.",
                node.name, node.kind
            );
            let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id: task.id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }

        let (peer_url, peer_token, peer_device_id, resolved_os) =
            if let Some(ref ov) = self.peer_override {
                (
                    ov.url.trim().trim_end_matches('/').to_string(),
                    ov.token.clone(),
                    ov.device_id.clone(),
                    ov.os.clone().or_else(|| node.os.clone()),
                )
            } else {
                let tok = match worker_nodes::get_worker_node_token(
                    &db,
                    &acp_manager.secret_store,
                    &node.id,
                )
                .await
                {
                    Ok(Some(t)) => t,
                    Ok(None) => {
                        let msg = format!(
                            "Worker node '{}' has no auth token configured — pair it in Settings → Worker Nodes.",
                            node.name
                        );
                        let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                        return WorkerExecOutcome {
                            task_id: task.id,
                            status: "failed".to_string(),
                            error: Some(msg),
                        };
                    }
                    Err(e) => {
                        let msg = format!(
                            "Failed to decrypt token for worker node '{}': {}",
                            node.name, e
                        );
                        let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                        return WorkerExecOutcome {
                            task_id: task.id,
                            status: "failed".to_string(),
                            error: Some(msg),
                        };
                    }
                };
                (
                    node.url.trim().trim_end_matches('/').to_string(),
                    tok,
                    node.device_id.clone(),
                    node.os.clone(),
                )
            };

        // 2. Resolve parent session & project_node_mappings
        let parent_session = match service::get_session(&db, run.session_id.clone()).await {
            Ok(s) => s,
            Err(e) => {
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, e.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(e),
                };
            }
        };

        let existing_mapping = match parent_session.project_id.as_deref() {
            Some(pid) => worker_nodes::list_project_node_mappings(&db, Some(pid), Some(&node.id))
                .await
                .ok()
                .and_then(|mut list| list.pop()),
            None => None,
        };
        let mapping = match existing_mapping {
            Some(m) => m,
            None => {
                let default_dir = if let Some(ov_dir) = self
                    .peer_override
                    .as_ref()
                    .and_then(|ov| ov.default_working_dir.clone())
                {
                    ov_dir
                } else {
                    let parent_project = match parent_session.project_id.as_deref() {
                        Some(pid) => service::get_project(&db, pid.to_string()).await.ok(),
                        None => None,
                    };
                    let local_dir_hint = parent_project
                        .as_ref()
                        .map(|p| std::path::PathBuf::from(p.working_dir.trim()))
                        .filter(|p| !p.as_os_str().is_empty());
                    crate::worker::default_remote_working_dir(
                        parent_project.as_ref().map(|p| p.name.as_str()),
                        local_dir_hint.as_deref(),
                    )
                };
                let now = Utc::now();
                ProjectNodeMapping {
                    id: String::new(),
                    project_id: parent_session.project_id.clone().unwrap_or_default(),
                    node_id: node.id.clone(),
                    remote_working_dir: default_dir,
                    sync_strategy: SYNC_STRATEGY_GIT_BUNDLE.to_string(),
                    remote_agent_connection_id: None,
                    created_at: now,
                    updated_at: now,
                }
            }
        };

        // 3. Resolve optional coordinator advertise URL.
        // When unset/empty, use NAT-friendly push-based git bundles and WS-proxied Teamwork MCP.
        let coord_url = worker_nodes::resolve_coordinator_advertise_url(&db).await;
        let use_ws_mcp = coord_url.is_none();

        // 3b. Verify / pin persistent environment_id before creating mirror session or dispatching
        let http_client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                let err = format!("Failed to build HTTP client: {}", e);
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };

        if self.peer_override.is_none() {
            let health_url = format!("{}/api/health", peer_url);
            match http_client.get(&health_url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    let reported_env_id = resp
                        .json::<Value>()
                        .await
                        .ok()
                        .and_then(|v| {
                            v.get("environmentId")
                                .and_then(|e| e.as_str())
                                .map(|s| s.to_string())
                        });
                    match verify_environment_id(
                        &node.name,
                        node.environment_id.as_deref(),
                        reported_env_id.as_deref(),
                    ) {
                        Ok(Some(new_env_id)) => {
                            let _ = pin_worker_node_environment_id(&db, &node.id, &new_env_id).await;
                        }
                        Ok(None) => {}
                        Err(mismatch_err) => {
                            let _ =
                                mark_task_failed(&db, sink.as_ref(), &task.id, mismatch_err.clone())
                                    .await;
                            return WorkerExecOutcome {
                                task_id: task.id,
                                status: "failed".to_string(),
                                error: Some(mismatch_err),
                            };
                        }
                    }
                }
                Ok(resp) => {
                    let msg = format!(
                        "Peer '{}' health check failed before dispatch (HTTP {}).",
                        node.name,
                        resp.status()
                    );
                    let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                    return WorkerExecOutcome {
                        task_id: task.id,
                        status: "failed".to_string(),
                        error: Some(msg),
                    };
                }
                Err(e) => {
                    let msg = format!(
                        "Failed to reach peer '{}' health endpoint ({}): {}",
                        node.name, health_url, e
                    );
                    let _ = mark_task_failed(&db, sink.as_ref(), &task.id, msg.clone()).await;
                    return WorkerExecOutcome {
                        task_id: task.id,
                        status: "failed".to_string(),
                        error: Some(msg),
                    };
                }
            }
        }

        // 4. Create local mirror child session & persist remote_task_id + resolved_os
        let child_title = format!("[{}] {} ({})", task.task_key, task.title, node.name);
        let child_session = match service::create_session(
            &db,
            parent_session.project_id.clone(),
            child_title,
            parent_session.agent_connection_id.clone(),
        )
        .await
        {
            Ok(s) => s,
            Err(e) => {
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, e.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(e),
                };
            }
        };

        let remote_task_id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let _ = query("UPDATE sessions SET parent_session_id = ?, updated_at = ? WHERE id = ?")
            .bind(&run.session_id)
            .bind(&now)
            .bind(&child_session.id)
            .execute(&db)
            .await;

        let _ = query(
            "UPDATE teamwork_tasks SET worker_session_id = ?, remote_task_id = ?, resolved_os = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&child_session.id)
        .bind(&remote_task_id)
        .bind(&resolved_os)
        .bind(&now)
        .bind(&task.id)
        .execute(&db)
        .await;

        if let Ok(updated) = get_teamwork_task(&db, &task.id).await {
            emit_task_updated(sink.as_ref(), &updated);
        }

        // 5. Mint task-scoped bearer token and arm Drop-safe cleanup guard
        let task_token = acp_manager
            .task_tokens
            .mint(&run.id, &task.id, Some(chrono::Duration::hours(4)))
            .await;

        let mut cleanup_guard =
            RemoteTaskCleanupGuard::new(acp_manager.clone(), task_token.clone());

        // 6. Prepare git sync (snapshot dirty working tree + git_remote / git_bundle)
        let sync_res: Result<RemoteSyncSpec, String> = async {
            if mapping.sync_strategy == SYNC_STRATEGY_NONE {
                return Ok(RemoteSyncSpec::None);
            }

            let local_working_dir = worker::resolve_run_working_dir(&db, &run.id)
                .await?
                .to_string_lossy()
                .to_string();
            cleanup_guard.local_dir = Some(local_working_dir.clone());

            let dir_for_snap = local_working_dir.clone();
            let snapshot = tokio::task::spawn_blocking(move || {
                worker::snapshot_working_tree(&dir_for_snap, Some("refs/helix-snapshots"))
            })
            .await
            .map_err(|e| format!("Snapshot task panicked: {}", e))??;

            cleanup_guard.snapshot_ref = snapshot.snapshot_ref.clone();

            if mapping.sync_strategy == SYNC_STRATEGY_GIT_BUNDLE {
                if let Some(ref base_coord_url) = coord_url {
                    let bundle_url = format!(
                        "{}/api/teamwork/runs/{}/bundle?ref={}",
                        base_coord_url, run.id, snapshot.commit_sha
                    );
                    Ok(RemoteSyncSpec::GitBundle {
                        bundle_url,
                        bundle_token: task_token.clone(),
                        commit_sha: Some(snapshot.commit_sha),
                    })
                } else {
                    // NAT-friendly push-based git bundle upload directly to peer
                    let dir_for_bundle = local_working_dir.clone();
                    let sha_for_bundle = snapshot.commit_sha.clone();
                    let (_sha, bundle_bytes) = tokio::task::spawn_blocking(move || {
                        worker::create_git_bundle_bytes(&dir_for_bundle, &sha_for_bundle)
                    })
                    .await
                    .map_err(|e| format!("Git bundle creation task panicked: {}", e))??;

                    let upload_url = format!(
                        "{}/api/worker/tasks/{}/bundle",
                        peer_url, remote_task_id
                    );
                    let upload_client = reqwest::Client::builder()
                        .timeout(Duration::from_secs(120))
                        .build()
                        .map_err(|e| format!("Failed to build bundle upload HTTP client: {}", e))?;
                    let mut upload_req = upload_client
                        .post(&upload_url)
                        .header("Authorization", format!("Bearer {}", peer_token))
                        .header("Content-Type", "application/octet-stream")
                        .body(bundle_bytes);
                    if let Some(ref dev_id) = peer_device_id {
                        upload_req = upload_req.header("X-Helix-Device-Id", dev_id);
                    }
                    let upload_resp = upload_req.send().await.map_err(|e| {
                        format!(
                            "Failed to push git bundle to peer '{}' ({}): {}",
                            node.name, upload_url, e
                        )
                    })?;
                    if !upload_resp.status().is_success() {
                        let status = upload_resp.status();
                        let body = upload_resp.text().await.unwrap_or_default();
                        return Err(format!(
                            "Peer '{}' rejected git bundle upload (HTTP {}): {}",
                            node.name, status, body
                        ));
                    }
                    let bundle_id = upload_resp
                        .json::<Value>()
                        .await
                        .ok()
                        .and_then(|v| {
                            v.get("bundleId")
                                .and_then(|b| b.as_str())
                                .map(|s| s.to_string())
                        });

                    Ok(RemoteSyncSpec::GitBundlePush {
                        bundle_id,
                        commit_sha: Some(snapshot.commit_sha),
                    })
                }
            } else {
                // Default: git_remote
                let short_run = &run.id[..6.min(run.id.len())];
                let short_task = &remote_task_id[..8.min(remote_task_id.len())];
                let branch = format!("helix-tw-{}-{}", short_run, short_task);
                let dir_for_push = local_working_dir.clone();
                let sha_for_push = snapshot.commit_sha.clone();
                let branch_for_push = branch.clone();
                tokio::task::spawn_blocking(move || {
                    worker::push_ephemeral_branch(
                        &dir_for_push,
                        "origin",
                        &sha_for_push,
                        &branch_for_push,
                    )
                })
                .await
                .map_err(|e| format!("Git push task panicked: {}", e))??;

                cleanup_guard.remote_branch = Some(("origin".to_string(), branch.clone()));

                Ok(RemoteSyncSpec::GitRemote {
                    remote: Some("origin".to_string()),
                    branch,
                    commit_sha: Some(snapshot.commit_sha),
                })
            }
        }
        .await;

        let sync_spec = match sync_res {
            Ok(spec) => spec,
            Err(err) => {
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };

        // 7. Connect to peer /api/events WebSocket BEFORE dispatching POST /api/worker/tasks
        // Prefer a single-use short-lived WS ticket; fall back to legacy query auth only on HTTP 404.
        let ws_url = match request_peer_ws_ticket(
            &http_client,
            &peer_url,
            &peer_token,
            peer_device_id.as_deref(),
        )
        .await
        {
            Ok(Some(ticket)) => build_peer_events_ws_url_with_ticket(&peer_url, &ticket),
            Ok(None) => build_peer_events_ws_url(
                &peer_url,
                Some(&peer_token),
                peer_device_id.as_deref(),
            ),
            Err(err) => Err(err),
        };
        let ws_url = match ws_url {
            Ok(u) => u,
            Err(err) => {
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };

        let ws_stream = match tokio_tungstenite::connect_async(&ws_url).await {
            Ok((stream, _)) => stream,
            Err(e) => {
                let err = format!(
                    "Failed to connect to peer events WebSocket on '{}': {}",
                    node.name, e
                );
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };

        // 8. Build RemoteTaskSpec and dispatch POST /api/worker/tasks
        let role_cfg = find_role_config(&cfg.roles, &task.assigned_role);
        let prompt = match build_worker_prompt_checked(&db, &run, &task, role_cfg).await {
            Ok(p) => p,
            Err(err) => {
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        };
        let coordinator_agents = service::list_agent_connections(&db)
            .await
            .unwrap_or_default();
        let remote_binding = resolve_remote_task_spec_binding(
            &task,
            role_cfg,
            mapping.remote_agent_connection_id.as_deref(),
            node.default_agent_connection_id.as_deref(),
            &coordinator_agents,
            effective_run_binding_policy(&cfg),
        );
        let max_continuations = if task.max_retries < 0 {
            10
        } else {
            task.max_retries.clamp(0, 10)
        } as usize;

        let requested_perm_mode = if cfg.auto_approve_workers {
            PERMISSION_MODE_ALLOW_ALL
        } else {
            PERMISSION_MODE_ASK
        };
        let effective_perm_mode =
            clamp_permission_mode(requested_perm_mode, &node.max_permission_mode);

        let coordinator_mcp_url = match coord_url {
            Some(ref base) => format!("{}/api/teamwork/mcp/run/{}/task/{}", base, run.id, task.id),
            None => String::new(),
        };

        let propagated_skills = if node.propagate_skills {
            let run_wd = crate::worker::resolve_run_working_dir(&db, &run.id).await.ok();
            let run_project_id = crate::service::get_session(&db, run.session_id.clone())
                .await
                .ok()
                .and_then(|s| s.project_id);
            crate::skills::package_enabled_skills_for_dir(
                &db,
                run_project_id.as_deref(),
                run_wd.as_deref(),
                None,
            )
            .await
            .map(|r| r.skills)
            .unwrap_or_default()
        } else {
            Vec::new()
        };

        let spec = RemoteTaskSpec {
            remote_task_id: remote_task_id.clone(),
            run_id: run.id.clone(),
            task_id: task.id.clone(),
            task_key: task.task_key.clone(),
            title: task.title.clone(),
            prompt,
            working_dir: mapping.remote_working_dir.clone(),
            sync: sync_spec,
            use_worktree: task.use_worktree || mapping.sync_strategy != SYNC_STRATEGY_NONE,
            agent_connection_id: remote_binding.agent_connection_id,
            agent_kind: remote_binding.agent_kind,
            agent_name: remote_binding.agent_name,
            model: remote_binding.model,
            config_options: remote_binding.config_options,
            binding_policy: remote_binding.binding_policy,
            binding_layers: remote_binding.binding_layers,
            coordinator_mcp_url,
            coordinator_mcp_token: task_token.clone(),
            mcp_via_ws: use_ws_mcp,
            auto_approve: effective_perm_mode == PERMISSION_MODE_ALLOW_ALL,
            max_permission_mode: Some(node.max_permission_mode.clone()),
            max_continuations,
            keep_alive: false,
            propagated_skills,
            inject_skills_catalog: if node.propagate_skills {
                Some(true)
            } else {
                None
            },
        };

        let dispatch_url = format!("{}/api/worker/tasks", peer_url);

        let mut req = http_client
            .post(&dispatch_url)
            .header("Authorization", format!("Bearer {}", peer_token))
            .json(&spec);
        if let Some(ref dev_id) = peer_device_id {
            req = req.header("X-Helix-Device-Id", dev_id);
        }

        let dispatch_res = req.send().await;
        match dispatch_res {
            Ok(resp) if resp.status().is_success() => {
                let _ = resp.json::<RemoteTaskAccepted>().await;
            }
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                let err = format!(
                    "Peer '{}' rejected remote task dispatch (HTTP {}): {}",
                    node.name, status, body
                );
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
            Err(e) => {
                let err = format!(
                    "Failed to dispatch task to peer '{}' ({}): {}",
                    node.name, dispatch_url, e
                );
                cleanup_guard.cleanup_now().await;
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err.clone()).await;
                return WorkerExecOutcome {
                    task_id: task.id,
                    status: "failed".to_string(),
                    error: Some(err),
                };
            }
        }

        // 9. Stream peer events (and proxy WS MCP requests) until worker:finished or WS closes
        let (mut ws_sink, mut ws_rx) = ws_stream.split();
        let (ws_out_tx, mut ws_out_rx) = tokio::sync::mpsc::unbounded_channel::<WsMessage>();
        let ws_writer_handle = tokio::spawn(async move {
            while let Some(msg) = ws_out_rx.recv().await {
                if ws_sink.send(msg).await.is_err() {
                    break;
                }
            }
        });

        let mut bridge_state = PeerStreamBridgeState::default();
        while let Some(msg_res) = ws_rx.next().await {
            match msg_res {
                Ok(WsMessage::Text(text)) => {
                    if let Some((request_id, body_str)) =
                        parse_ws_mcp_request(text.as_str(), &remote_task_id)
                    {
                        let db_mcp = db.clone();
                        let sink_mcp = sink.clone();
                        let acp_mcp = acp_manager.clone();
                        let run_id_mcp = run.id.clone();
                        let task_id_mcp = task.id.clone();
                        let remote_task_id_mcp = remote_task_id.clone();
                        let task_token_mcp = task_token.clone();
                        let ws_tx = ws_out_tx.clone();
                        tokio::spawn(async move {
                            let response_envelope = if acp_mcp
                                .task_tokens
                                .verify_for_task(&task_token_mcp, &run_id_mcp, &task_id_mcp)
                                .await
                            {
                                let resp_json = super::mcp::handle_worker_mcp_jsonrpc(
                                    &db_mcp,
                                    sink_mcp.as_ref(),
                                    Some(acp_mcp),
                                    &run_id_mcp,
                                    &task_id_mcp,
                                    body_str.as_bytes(),
                                )
                                .await;
                                json!({
                                    "event": "worker:mcp_response",
                                    "payload": {
                                        "remoteTaskId": remote_task_id_mcp,
                                        "requestId": request_id,
                                        "body": resp_json,
                                    }
                                })
                            } else {
                                json!({
                                    "event": "worker:mcp_response",
                                    "payload": {
                                        "remoteTaskId": remote_task_id_mcp,
                                        "requestId": request_id,
                                        "error": "Unauthorized: invalid or expired task token",
                                    }
                                })
                            };
                            let _ =
                                ws_tx.send(WsMessage::Text(response_envelope.to_string().into()));
                        });
                        continue;
                    }

                    let done = bridge_peer_worker_event(
                        &db,
                        sink.as_ref(),
                        &run.id,
                        &task.id,
                        &task.task_key,
                        &node.id,
                        &remote_task_id,
                        &child_session.id,
                        parent_session.project_id.as_deref(),
                        text.as_str(),
                        &mut bridge_state,
                    )
                    .await;
                    if done {
                        break;
                    }
                }
                Ok(WsMessage::Close(_)) => break,
                Ok(_) => {}
                Err(e) => {
                    if bridge_state.finished_error.is_none() {
                        bridge_state.finished_error = Some(format!(
                            "Lost connection to peer '{}' events stream: {}",
                            node.name, e
                        ));
                    }
                    break;
                }
            }
        }
        drop(ws_out_tx);
        ws_writer_handle.abort();

        // Persist accumulated assistant output into mirror child session for history inspection
        if !bridge_state.accumulated_text.trim().is_empty() {
            let _ = service::create_message(
                &db,
                child_session.id.clone(),
                "assistant".to_string(),
                bridge_state.accumulated_text.clone(),
                None,
            )
            .await;
        }

        // 10. Cleanup token, snapshot ref, and ephemeral remote branch
        cleanup_guard.cleanup_now().await;

        // 11. Reconcile task status with DB (MCP may have already updated it to completed/needs_rework/failed)
        let mut final_status = "failed".to_string();
        let mut final_error = bridge_state.finished_error.clone();
        if let Ok(current) = get_teamwork_task(&db, &task.id).await {
            if current.status == "in_progress" {
                let err_msg = bridge_state.finished_error.unwrap_or_else(|| {
                    format!(
                        "Remote worker on '{}' finished without calling teamwork_report_task_result.",
                        node.name
                    )
                });
                let _ = mark_task_failed(&db, sink.as_ref(), &task.id, err_msg.clone()).await;
                final_error = Some(err_msg);
            } else {
                final_status = current.status.clone();
                if task.node_kind != "loop_substep" {
                    emit_task_updated(sink.as_ref(), &current);
                }
            }
        }

        WorkerExecOutcome {
            task_id: task.id,
            status: final_status,
            error: final_error,
        }
    }

    async fn cancel(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        task_id: &str,
    ) -> Result<(), String> {
        let task = get_teamwork_task(db, task_id).await?;
        acp_manager
            .task_tokens
            .revoke_for_task(&task.run_id, task_id)
            .await;

        let Some(remote_task_id) = task.remote_task_id else {
            return Ok(());
        };

        let node = worker_nodes::get_worker_node(db, &self.node_id).await?;
        let peer_token =
            worker_nodes::get_worker_node_token(db, &acp_manager.secret_store, &node.id).await?;

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let base_url = node.url.trim().trim_end_matches('/');
        let cancel_url = format!("{}/api/worker/tasks/{}/cancel", base_url, remote_task_id);
        let mut req = client.post(&cancel_url);
        if let Some(tok) = peer_token {
            req = req.header("Authorization", format!("Bearer {}", tok));
        }
        if let Some(ref dev_id) = node.device_id {
            req = req.header("X-Helix-Device-Id", dev_id);
        }

        let _ = req.send().await;
        Ok(())
    }
}

/// Ensures task-scoped bearer tokens, local snapshot refs, and ephemeral remote branches
/// are cleaned up even if `RemoteHelixWorkerExecutor::execute` is aborted/dropped
/// (for example via `retry_teamwork_task` or `skip_teamwork_task`).
struct RemoteTaskCleanupGuard {
    acp_manager: Arc<AcpSessionManager>,
    task_token: String,
    local_dir: Option<String>,
    snapshot_ref: Option<String>,
    remote_branch: Option<(String, String)>,
    disarmed: bool,
}

impl RemoteTaskCleanupGuard {
    fn new(acp_manager: Arc<AcpSessionManager>, task_token: String) -> Self {
        Self {
            acp_manager,
            task_token,
            local_dir: None,
            snapshot_ref: None,
            remote_branch: None,
            disarmed: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let acp_mgr = self.acp_manager.clone();
        let tok = self.task_token.clone();
        let local_dir = self.local_dir.take();
        let snap_ref = self.snapshot_ref.take();
        let rem_branch = self.remote_branch.take();

        acp_mgr.task_tokens.revoke(&tok).await;
        if let Some(dir) = local_dir {
            if rem_branch.is_some() || snap_ref.is_some() {
                let _ = tokio::task::spawn_blocking(move || {
                    if let Some((remote, branch)) = rem_branch {
                        let _ = worker::delete_remote_branch(&dir, &remote, &branch);
                    }
                    if let Some(ref_name) = snap_ref {
                        let _ = worker::delete_local_ref(&dir, &ref_name);
                    }
                })
                .await;
            }
        }
    }
}

impl Drop for RemoteTaskCleanupGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let acp_mgr = self.acp_manager.clone();
        let tok = self.task_token.clone();
        let local_dir = self.local_dir.take();
        let snap_ref = self.snapshot_ref.take();
        let rem_branch = self.remote_branch.take();

        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                acp_mgr.task_tokens.revoke(&tok).await;
                if let Some(dir) = local_dir {
                    if rem_branch.is_some() || snap_ref.is_some() {
                        let _ = tokio::task::spawn_blocking(move || {
                            if let Some((remote, branch)) = rem_branch {
                                let _ = worker::delete_remote_branch(&dir, &remote, &branch);
                            }
                            if let Some(ref_name) = snap_ref {
                                let _ = worker::delete_local_ref(&dir, &ref_name);
                            }
                        })
                        .await;
                    }
                }
            });
        }
    }
}

// ---------------------------------------------------------------------------
// EphemeralContainerExecutor
// ---------------------------------------------------------------------------

pub struct EphemeralContainerExecutor {
    pub node_id: String,
    pub runtime: Arc<dyn ContainerRuntime>,
    pub health_poll_interval: Duration,
    pub health_timeout: Duration,
}

impl EphemeralContainerExecutor {
    pub fn new(node_id: String) -> Self {
        Self {
            node_id,
            runtime: Arc::new(CliContainerRuntime),
            health_poll_interval: Duration::from_millis(250),
            health_timeout: Duration::from_secs(60),
        }
    }

    pub fn with_runtime(
        node_id: String,
        runtime: Arc<dyn ContainerRuntime>,
        health_poll_interval: Duration,
        health_timeout: Duration,
    ) -> Self {
        Self {
            node_id,
            runtime,
            health_poll_interval,
            health_timeout,
        }
    }
}

/// Drop guard that ensures a started ephemeral container is removed even if the task future
/// is dropped/aborted or panics before explicit async cleanup runs.
struct ContainerCleanupGuard {
    runtime: Arc<dyn ContainerRuntime>,
    runtime_name: String,
    container_id: String,
    active_containers: Arc<tokio::sync::Mutex<HashMap<String, ActiveWorkerContainer>>>,
    task_id: String,
    disarmed: bool,
}

impl ContainerCleanupGuard {
    fn new(
        runtime: Arc<dyn ContainerRuntime>,
        runtime_name: String,
        container_id: String,
        active_containers: Arc<tokio::sync::Mutex<HashMap<String, ActiveWorkerContainer>>>,
        task_id: String,
    ) -> Self {
        Self {
            runtime,
            runtime_name,
            container_id,
            active_containers,
            task_id,
            disarmed: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let removed_entry = self.active_containers.lock().await.remove(&self.task_id);
        if removed_entry.is_some() {
            let _ = self
                .runtime
                .remove(&self.runtime_name, &self.container_id)
                .await;
        }
    }
}

impl Drop for ContainerCleanupGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        let runtime = self.runtime.clone();
        let runtime_name = self.runtime_name.clone();
        let container_id = self.container_id.clone();
        let active_containers = self.active_containers.clone();
        let task_id = self.task_id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let removed_entry = active_containers.lock().await.remove(&task_id);
                if removed_entry.is_some() {
                    let _ = runtime.remove(&runtime_name, &container_id).await;
                }
            });
        }
    }
}

/// Poll `GET {base_url}/api/health` until HTTP 200 OK or `timeout` expires.
/// Returns the reported `os` string (defaulting to `"linux"`) when healthy.
pub async fn poll_container_health(
    base_url: &str,
    poll_interval: Duration,
    timeout: Duration,
) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| format!("Failed to build HTTP client for health polling: {}", e))?;

    let health_url = format!("{}/api/health", base_url.trim().trim_end_matches('/'));
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        let last_err = match client.get(&health_url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let os = resp
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("os").and_then(|o| o.as_str()).map(|s| s.to_string()))
                    .unwrap_or_else(|| "linux".to_string());
                return Ok(os);
            }
            Ok(resp) => format!("HTTP {}", resp.status()),
            Err(e) => e.to_string(),
        };

        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "Timed out waiting for container health at {} after {:?} (last error: {})",
                health_url, timeout, last_err
            ));
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        tokio::time::sleep(poll_interval.min(remaining)).await;
    }
}

#[async_trait]
impl WorkerExecutor for EphemeralContainerExecutor {
    async fn execute(&self, ctx: WorkerExecContext) -> WorkerExecOutcome {
        let task_id = ctx.task.id.clone();

        // 1. Resolve worker node & parse container profile config
        let node = match worker_nodes::get_worker_node(&ctx.db, &self.node_id).await {
            Ok(n) => n,
            Err(e) => {
                let msg = format!("Failed to resolve worker node '{}': {}", self.node_id, e);
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        if !node.enabled {
            let msg = format!("Container profile '{}' is disabled.", node.name);
            let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }

        if node.kind != WORKER_KIND_CONTAINER_PROFILE {
            let msg = format!(
                "Worker node '{}' has kind '{}' (expected '{}').",
                node.name, node.kind, WORKER_KIND_CONTAINER_PROFILE
            );
            let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }

        let profile = match ContainerProfileConfig::from_json(&node.config_json) {
            Ok(p) => p,
            Err(e) => {
                let msg = format!(
                    "Invalid container profile configuration on '{}': {}",
                    node.name, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        // 2. Mint ephemeral auth credentials and start container
        let ephemeral_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let ephemeral_device_id = format!("helix-container-{}", Uuid::new_v4().simple());
        let short_run = &ctx.run.id[..6.min(ctx.run.id.len())];
        let short_task = &task_id[..8.min(task_id.len())];
        let attempt_id = Uuid::new_v4().simple().to_string();
        let attempt_suffix = &attempt_id[..6];
        let container_name = sanitize_container_name(&format!(
            "helix-worker-{}-{}-{}-{}",
            short_run,
            ctx.task.task_key.to_lowercase(),
            short_task,
            attempt_suffix
        ));

        let mut env = profile.env.clone();
        env.insert("HELIX_HOST".to_string(), "0.0.0.0".to_string());
        env.insert("HELIX_PORT".to_string(), profile.port.to_string());
        env.insert("HELIX_WORKER_TOKEN".to_string(), ephemeral_token.clone());
        env.insert(
            "HELIX_WORKER_DEVICE_ID".to_string(),
            ephemeral_device_id.clone(),
        );
        env.entry("HELIX_DB".to_string())
            .or_insert_with(|| "/tmp/helix-worker.db".to_string());

        let launch_req = ContainerLaunchRequest {
            runtime: profile.runtime.clone(),
            image: profile.image.clone(),
            container_name,
            internal_port: profile.port,
            env,
            volumes: profile.volumes.clone(),
            network: profile.network.clone(),
            extra_args: profile.extra_args.clone(),
            command: vec![
                "helix-server".to_string(),
                "--host".to_string(),
                "0.0.0.0".to_string(),
                "--port".to_string(),
                profile.port.to_string(),
            ],
        };

        let started = match self.runtime.start(&launch_req).await {
            Ok(s) => s,
            Err(e) => {
                let msg = format!(
                    "Failed to start ephemeral container '{}' ({}): {}",
                    node.name, profile.image, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        // 3. Register active container and arm guaranteed cleanup guard
        ctx.acp_manager.active_worker_containers.lock().await.insert(
            task_id.clone(),
            ActiveWorkerContainer {
                runtime: profile.runtime.clone(),
                container_id: started.container_id.clone(),
                base_url: started.base_url.clone(),
                token: ephemeral_token.clone(),
                device_id: ephemeral_device_id.clone(),
            },
        );
        let mut cleanup_guard = ContainerCleanupGuard::new(
            self.runtime.clone(),
            profile.runtime.clone(),
            started.container_id.clone(),
            ctx.acp_manager.active_worker_containers.clone(),
            task_id.clone(),
        );

        // 4. Poll /api/health until the container's helix-server is ready
        let health_os = match poll_container_health(
            &started.base_url,
            self.health_poll_interval,
            self.health_timeout,
        )
        .await
        {
            Ok(os) => os,
            Err(e) => {
                cleanup_guard.cleanup_now().await;
                let msg = format!(
                    "Ephemeral container '{}' failed health check: {}",
                    node.name, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        // 5. Delegate execution to RemoteHelixWorkerExecutor against the running container
        let remote_exec = RemoteHelixWorkerExecutor::with_peer_override(
            self.node_id.clone(),
            RemotePeerOverride {
                url: started.base_url.clone(),
                token: ephemeral_token,
                device_id: Some(ephemeral_device_id),
                os: Some(health_os),
                default_working_dir: profile
                    .working_dir
                    .clone()
                    .or_else(|| Some("/workspace".to_string())),
            },
        );
        let outcome = remote_exec.execute(ctx).await;

        // 6. Always remove the container on completion or error
        cleanup_guard.cleanup_now().await;

        outcome
    }

    async fn cancel(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        task_id: &str,
    ) -> Result<(), String> {
        let task = get_teamwork_task(db, task_id).await?;
        acp_manager
            .task_tokens
            .revoke_for_task(&task.run_id, task_id)
            .await;

        let active = acp_manager
            .active_worker_containers
            .lock()
            .await
            .remove(task_id);

        if let Some(container) = active {
            if let Some(remote_task_id) = task.remote_task_id {
                if let Ok(client) = reqwest::Client::builder()
                    .timeout(Duration::from_secs(5))
                    .build()
                {
                    let cancel_url = format!(
                        "{}/api/worker/tasks/{}/cancel",
                        container.base_url.trim_end_matches('/'),
                        remote_task_id
                    );
                    let _ = client
                        .post(&cancel_url)
                        .header("Authorization", format!("Bearer {}", container.token))
                        .header("X-Helix-Device-Id", &container.device_id)
                        .send()
                        .await;
                }
            }
            self.runtime
                .remove(&container.runtime, &container.container_id)
                .await?;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// SshRemoteWorkerExecutor
// ---------------------------------------------------------------------------

pub struct SshRemoteWorkerExecutor {
    pub node_id: String,
    pub tunnel_manager: Option<Arc<SshTunnelManager>>,
}

impl SshRemoteWorkerExecutor {
    pub fn new(node_id: String) -> Self {
        Self {
            node_id,
            tunnel_manager: None,
        }
    }

    pub fn with_tunnel_manager(node_id: String, tunnel_manager: Arc<SshTunnelManager>) -> Self {
        Self {
            node_id,
            tunnel_manager: Some(tunnel_manager),
        }
    }
}

/// Drop guard that ensures an SSH `-L` tunnel is closed cleanly even if the task future
/// is dropped/aborted or panics before explicit async cleanup runs.
struct SshTunnelCleanupGuard {
    tunnel_manager: Arc<SshTunnelManager>,
    tunnel_key: String,
    disarmed: bool,
}

impl SshTunnelCleanupGuard {
    fn new(tunnel_manager: Arc<SshTunnelManager>, tunnel_key: String) -> Self {
        Self {
            tunnel_manager,
            tunnel_key,
            disarmed: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let _ = self.tunnel_manager.close_tunnel(&self.tunnel_key).await;
    }
}

impl Drop for SshTunnelCleanupGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let mgr = self.tunnel_manager.clone();
        let key = self.tunnel_key.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = mgr.close_tunnel(&key).await;
            });
        }
    }
}

#[async_trait]
impl WorkerExecutor for SshRemoteWorkerExecutor {
    async fn execute(&self, ctx: WorkerExecContext) -> WorkerExecOutcome {
        let task_id = ctx.task.id.clone();

        // 1. Resolve worker node & parse SSH config
        let node = match worker_nodes::get_worker_node(&ctx.db, &self.node_id).await {
            Ok(n) => n,
            Err(e) => {
                let msg = format!("Failed to resolve worker node '{}': {}", self.node_id, e);
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        if !node.enabled {
            let msg = format!("SSH worker node '{}' is disabled.", node.name);
            let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }

        if node.kind != WORKER_KIND_SSH_REMOTE {
            let msg = format!(
                "Worker node '{}' has kind '{}' (expected '{}').",
                node.name, node.kind, WORKER_KIND_SSH_REMOTE
            );
            let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
            return WorkerExecOutcome {
                task_id,
                status: "failed".to_string(),
                error: Some(msg),
            };
        }

        let ssh_cfg = match SshWorkerConfig::from_json(&node.config_json) {
            Ok(c) => c,
            Err(e) => {
                let msg = format!(
                    "Invalid SSH worker configuration on '{}': {}",
                    node.name, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        let stored_token = match worker_nodes::get_worker_node_token(
            &ctx.db,
            &ctx.acp_manager.secret_store,
            &node.id,
        )
        .await
        {
            Ok(t) => t,
            Err(e) => {
                let msg = format!(
                    "Failed to decrypt stored token for SSH worker node '{}': {}",
                    node.name, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        // 2. Open SSH -L tunnel & verify /api/health (launching remote helix-server if needed)
        let tunnel_mgr = self
            .tunnel_manager
            .clone()
            .unwrap_or_else(|| ctx.acp_manager.ssh_tunnels.clone());

        let handle = match tunnel_mgr
            .ensure_tunnel(&task_id, &ssh_cfg, stored_token, node.device_id.clone())
            .await
        {
            Ok(h) => h,
            Err(e) => {
                let msg = format!(
                    "Failed to establish SSH worker tunnel to '{}' ({}): {}",
                    node.name, ssh_cfg.destination, e
                );
                let _ = mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, msg.clone()).await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(msg),
                };
            }
        };

        let mut cleanup_guard = SshTunnelCleanupGuard::new(tunnel_mgr.clone(), task_id.clone());

        // 3. Verify / pin persistent environment_id from /api/health
        match verify_environment_id(
            &node.name,
            node.environment_id.as_deref(),
            handle.environment_id.as_deref(),
        ) {
            Ok(Some(new_env_id)) => {
                let _ = pin_worker_node_environment_id(&ctx.db, &node.id, &new_env_id).await;
            }
            Ok(None) => {}
            Err(mismatch_err) => {
                cleanup_guard.cleanup_now().await;
                let _ =
                    mark_task_failed(&ctx.db, ctx.sink.as_ref(), &task_id, mismatch_err.clone())
                        .await;
                return WorkerExecOutcome {
                    task_id,
                    status: "failed".to_string(),
                    error: Some(mismatch_err),
                };
            }
        }

        // 4. Delegate execution to RemoteHelixWorkerExecutor over the SSH loopback tunnel
        let remote_exec = RemoteHelixWorkerExecutor::with_peer_override(
            self.node_id.clone(),
            RemotePeerOverride {
                url: handle.base_url.clone(),
                token: handle.token.clone(),
                device_id: Some(handle.device_id.clone()),
                os: handle.os.clone().or_else(|| node.os.clone()),
                default_working_dir: ssh_cfg.working_dir.clone(),
            },
        );
        let outcome = remote_exec.execute(ctx).await;

        // 5. Tear down SSH tunnel cleanly
        cleanup_guard.cleanup_now().await;

        outcome
    }

    async fn cancel(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        task_id: &str,
    ) -> Result<(), String> {
        let task = get_teamwork_task(db, task_id).await?;
        acp_manager
            .task_tokens
            .revoke_for_task(&task.run_id, task_id)
            .await;

        let tunnel_mgr = self
            .tunnel_manager
            .clone()
            .unwrap_or_else(|| acp_manager.ssh_tunnels.clone());

        if let Some(handle) = tunnel_mgr.get_active(task_id).await {
            if let Some(remote_task_id) = task.remote_task_id {
                if let Ok(client) = reqwest::Client::builder()
                    .timeout(Duration::from_secs(5))
                    .build()
                {
                    let cancel_url = format!(
                        "{}/api/worker/tasks/{}/cancel",
                        handle.base_url.trim_end_matches('/'),
                        remote_task_id
                    );
                    let _ = client
                        .post(&cancel_url)
                        .header("Authorization", format!("Bearer {}", handle.token))
                        .header("X-Helix-Device-Id", &handle.device_id)
                        .send()
                        .await;
                }
            }
            tunnel_mgr.close_tunnel(task_id).await?;
        }
        Ok(())
    }
}

/// Cancel whichever executor (local, remote, ephemeral container, or SSH remote) owns `task_id`.
pub async fn cancel_worker_task(
    db: &Db,
    acp_manager: &AcpSessionManager,
    task_id: &str,
) -> Result<(), String> {
    let task = get_teamwork_task(db, task_id).await?;
    let run = get_teamwork_run(db, &task.run_id).await?;
    let cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap_or_default();
    let executor = select_worker_executor_for_task(db, &task, &cfg).await;
    executor.cancel(db, acp_manager, task_id).await
}
