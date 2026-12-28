use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::host_resources::{self, HostResourceMetrics};
use crate::service::{self, AcpSessionManager};
use crate::teamwork::StartTeamworkRunInput;
use crate::ui_preferences::UiSettings;
use crate::worker_nodes::{self, RemoteWorkerTelemetry, ResourceGuardThresholds};

pub const EVENT_WORKSTREAM_QUEUE_UPDATED: &str = "workstream-queue-updated";
pub const DEFAULT_PRESSURE_POLL_INTERVAL: Duration = Duration::from_secs(5);
/// Maximum number of concurrent local lightweight helper sessions (`session_kind = 'helper'`).
/// Kept separate from `max_concurrent_local_workstreams` so Captain can still launch quick
/// research/triage helpers when all coding workstream slots are busy, while preventing
/// runaway helper storms.
pub const MAX_CONCURRENT_LIGHTWEIGHT_HELPERS: usize = 6;

/// Why a local workstream is currently held in the resource queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueReason {
    ConcurrencyLimit,
    RamPressure,
    CpuPressure,
    DiskPressure,
    ResourcePressure,
}

impl QueueReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            QueueReason::ConcurrencyLimit => "concurrency_limit",
            QueueReason::RamPressure => "ram_pressure",
            QueueReason::CpuPressure => "cpu_pressure",
            QueueReason::DiskPressure => "disk_pressure",
            QueueReason::ResourcePressure => "resource_pressure",
        }
    }
}

/// Pure admission decision returned by [`evaluate_local_admission`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdmissionDecision {
    Admit,
    Queue { reason: QueueReason, detail: String },
}

/// Evaluate whether a new local workstream can be admitted immediately or must be queued.
///
/// Rules:
/// - Hard disk-space guard: if free disk space on the target drive is below
///   `settings.resource_guard_min_free_disk_gb` (when non-zero), always hold/queue
///   even if `active_local == 0` so local builds never fill the drive (`ENOSPC`).
/// - Never starves the very first local workstream on RAM/CPU alone (`active_local == 0` admits).
/// - Queues when `active_local >= settings.max_concurrent_local_workstreams`.
/// - Queues when `active_local >= 1` and RAM or CPU meets/exceeds its configured non-zero guard.
pub fn evaluate_local_admission(
    active_local: usize,
    metrics: &HostResourceMetrics,
    settings: &UiSettings,
) -> AdmissionDecision {
    if let Some(detail) = host_resources::check_min_free_disk_guard(
        metrics.disk_info(),
        settings.resource_guard_min_free_disk_gb,
    ) {
        return AdmissionDecision::Queue {
            reason: QueueReason::DiskPressure,
            detail,
        };
    }

    if active_local == 0 {
        return AdmissionDecision::Admit;
    }

    let max_cap = settings.max_concurrent_local_workstreams.max(1) as usize;
    if active_local >= max_cap {
        return AdmissionDecision::Queue {
            reason: QueueReason::ConcurrencyLimit,
            detail: format!(
                "Concurrency limit reached ({}/{} active local workstreams)",
                active_local, max_cap
            ),
        };
    }

    let ram_guard = settings.resource_guard_max_ram_percent;
    let cpu_guard = settings.resource_guard_max_cpu_percent;
    let ram_pressure = ram_guard > 0 && metrics.ram_used_percent >= ram_guard as f32;
    let cpu_pressure = cpu_guard > 0 && metrics.cpu_usage_percent >= cpu_guard as f32;

    match (ram_pressure, cpu_pressure) {
        (true, true) => AdmissionDecision::Queue {
            reason: QueueReason::ResourcePressure,
            detail: format!(
                "RAM {:.0}% >= {}% and CPU {:.0}% >= {}% guards",
                metrics.ram_used_percent, ram_guard, metrics.cpu_usage_percent, cpu_guard
            ),
        },
        (true, false) => AdmissionDecision::Queue {
            reason: QueueReason::RamPressure,
            detail: format!(
                "RAM usage {:.0}% >= {}% guard",
                metrics.ram_used_percent, ram_guard
            ),
        },
        (false, true) => AdmissionDecision::Queue {
            reason: QueueReason::CpuPressure,
            detail: format!(
                "CPU usage {:.0}% >= {}% guard",
                metrics.cpu_usage_percent, cpu_guard
            ),
        },
        (false, false) => AdmissionDecision::Admit,
    }
}

/// Evaluate whether a new workstream targeting a specific remote worker node can be admitted
/// immediately or must be held in that node's FIFO queue.
///
/// Rules:
/// - Hard disk-space guard: if live telemetry reports free disk space below
///   `thresholds.resource_guard_min_free_disk_gb` (when non-zero), always queue even when
///   `active_on_node == 0`.
/// - Never starves the very first workstream on RAM/CPU alone (`active_on_node == 0` admits).
/// - Always enforces `thresholds.max_concurrent_workstreams` using `active_on_node`, even when
///   remote telemetry is unavailable (graceful fallback for older `helix-server` workers).
/// - When `active_on_node >= 1` and telemetry is available, queues if remote RAM or CPU meets or
///   exceeds its configured non-zero guard.
pub fn evaluate_remote_admission(
    node_name: &str,
    active_on_node: usize,
    telemetry: Option<&RemoteWorkerTelemetry>,
    thresholds: &ResourceGuardThresholds,
) -> AdmissionDecision {
    let label = if node_name.trim().is_empty() {
        "remote worker"
    } else {
        node_name.trim()
    };

    if let Some(tel) = telemetry {
        if let Some(disk_info) = tel.disk_info() {
            if thresholds.resource_guard_min_free_disk_gb > 0 {
                let floor_bytes = (thresholds.resource_guard_min_free_disk_gb as u64)
                    .saturating_mul(1024 * 1024 * 1024);
                if disk_info.available_bytes < floor_bytes {
                    return AdmissionDecision::Queue {
                        reason: QueueReason::DiskPressure,
                        detail: format!(
                            "Low disk space on {} ({:.1} GB free < {:.1} GB guard)",
                            label,
                            disk_info.available_gb,
                            thresholds.resource_guard_min_free_disk_gb as f64
                        ),
                    };
                }
            }
        }
    }

    if active_on_node == 0 {
        return AdmissionDecision::Admit;
    }

    let max_cap = thresholds.max_concurrent_workstreams.max(1) as usize;
    if active_on_node >= max_cap {
        return AdmissionDecision::Queue {
            reason: QueueReason::ConcurrencyLimit,
            detail: format!(
                "Concurrency limit reached on {} ({}/{} active workstreams)",
                label, active_on_node, max_cap
            ),
        };
    }

    let Some(tel) = telemetry else {
        // Older remote worker without telemetry endpoint: concurrency cap above was enforced.
        return AdmissionDecision::Admit;
    };

    let ram_guard = thresholds.resource_guard_max_ram_percent;
    let cpu_guard = thresholds.resource_guard_max_cpu_percent;
    let ram_pressure = ram_guard > 0 && tel.ram_used_percent >= ram_guard as f32;
    let cpu_pressure = cpu_guard > 0 && tel.cpu_usage_percent >= cpu_guard as f32;

    match (ram_pressure, cpu_pressure) {
        (true, true) => AdmissionDecision::Queue {
            reason: QueueReason::ResourcePressure,
            detail: format!(
                "RAM {:.0}% >= {}% and CPU {:.0}% >= {}% guards on {}",
                tel.ram_used_percent, ram_guard, tel.cpu_usage_percent, cpu_guard, label
            ),
        },
        (true, false) => AdmissionDecision::Queue {
            reason: QueueReason::RamPressure,
            detail: format!(
                "RAM usage {:.0}% >= {}% guard on {}",
                tel.ram_used_percent, ram_guard, label
            ),
        },
        (false, true) => AdmissionDecision::Queue {
            reason: QueueReason::CpuPressure,
            detail: format!(
                "CPU usage {:.0}% >= {}% guard on {}",
                tel.cpu_usage_percent, cpu_guard, label
            ),
        },
        (false, false) => AdmissionDecision::Admit,
    }
}

/// Kind of queued local workstream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueuedWorkstreamKind {
    Session,
    Teamwork,
}

/// Execution payload held while a local workstream waits in the FIFO resource queue.
#[derive(Debug, Clone)]
pub enum QueuedWorkstreamPayload {
    SessionPrompt { prompt: String },
    TeamworkRun { input: StartTeamworkRunInput },
}

impl QueuedWorkstreamPayload {
    pub fn kind(&self) -> QueuedWorkstreamKind {
        match self {
            QueuedWorkstreamPayload::SessionPrompt { .. } => QueuedWorkstreamKind::Session,
            QueuedWorkstreamPayload::TeamworkRun { .. } => QueuedWorkstreamKind::Teamwork,
        }
    }
}

/// Public summary of a queued workstream returned to Captain, Mission Control, and UI APIs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedWorkstreamSummary {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_node_name: Option<String>,
    pub kind: QueuedWorkstreamKind,
    pub status: String,
    pub reason: QueueReason,
    pub reason_detail: String,
    pub position: usize,
    pub enqueued_at: String,
}

/// Result returned by Force-start and Cancel queued workstream actions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedWorkstreamActionResult {
    pub queue_item_id: String,
    pub session_id: String,
    pub action: String,
    pub ok: bool,
}

/// Input to [`LocalWorkstreamGovernor::submit_or_enqueue`].
#[derive(Debug, Clone)]
pub struct WorkstreamLaunchRequest {
    pub session_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub parent_session_id: Option<String>,
    pub is_remote: bool,
    pub worker_node_id: Option<String>,
    pub worker_node_name: Option<String>,
    pub calling_session_id: Option<String>,
    pub payload: QueuedWorkstreamPayload,
}

/// Outcome of [`LocalWorkstreamGovernor::submit_or_enqueue`].
#[derive(Debug, Clone)]
pub enum SubmitWorkstreamOutcome {
    /// Admitted immediately. Caller should launch now and release in-flight tracking when done
    /// (use `in_flight_guard` when `track_in_flight` is true).
    Admitted {
        bypassed_governor: bool,
    },
    /// Held in the FIFO queue until capacity/resources free up.
    Queued(QueuedWorkstreamSummary),
}

#[derive(Debug, Clone)]
pub struct QueuedWorkstreamEntry {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub parent_session_id: Option<String>,
    pub worker_node_id: Option<String>,
    pub worker_node_name: Option<String>,
    pub reason: QueueReason,
    pub reason_detail: String,
    pub enqueued_at: String,
    pub payload: QueuedWorkstreamPayload,
}

impl QueuedWorkstreamEntry {
    fn to_summary(&self, position: usize) -> QueuedWorkstreamSummary {
        QueuedWorkstreamSummary {
            id: self.id.clone(),
            session_id: self.session_id.clone(),
            title: self.title.clone(),
            project_id: self.project_id.clone(),
            project_name: self.project_name.clone(),
            parent_session_id: self.parent_session_id.clone(),
            worker_node_id: self.worker_node_id.clone(),
            worker_node_name: self.worker_node_name.clone(),
            kind: self.payload.kind(),
            status: "queued".to_string(),
            reason: self.reason,
            reason_detail: self.reason_detail.clone(),
            position,
            enqueued_at: self.enqueued_at.clone(),
        }
    }
}

/// Optional async launcher hook used by tests to intercept dequeued / force-started launches
/// without spawning real ACP subprocesses.
pub type WorkstreamLauncherFn = Arc<
    dyn Fn(QueuedWorkstreamEntry) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync,
>;

/// RAII guard that removes a session from `in_flight_sessions` on drop.
pub struct InFlightWorkstreamGuard {
    governor: Arc<LocalWorkstreamGovernor>,
    session_id: String,
}

impl Drop for InFlightWorkstreamGuard {
    fn drop(&mut self) {
        self.governor.unmark_in_flight(&self.session_id);
    }
}

/// RAII guard that removes a lightweight helper session from `in_flight_helpers` on drop.
pub struct InFlightHelperGuard {
    governor: Arc<LocalWorkstreamGovernor>,
    session_id: String,
}

impl Drop for InFlightHelperGuard {
    fn drop(&mut self) {
        self.governor.unmark_helper_in_flight(&self.session_id);
    }
}

/// Local host concurrency governor and FIFO resource queue for top-level local workstreams
/// (local `app_create_session` with a prompt and local `app_start_teamwork`).
pub struct LocalWorkstreamGovernor {
    admission_lock: TokioMutex<()>,
    queue: StdMutex<VecDeque<QueuedWorkstreamEntry>>,
    in_flight_sessions: StdMutex<HashSet<String>>,
    in_flight_helpers: StdMutex<HashSet<String>>,
    monitor_running: AtomicBool,
    poll_interval: StdMutex<Duration>,
    metrics_override: StdMutex<Option<HostResourceMetrics>>,
    remote_telemetry_overrides: StdMutex<HashMap<String, Option<RemoteWorkerTelemetry>>>,
    launch_override: StdMutex<Option<WorkstreamLauncherFn>>,
}

impl Default for LocalWorkstreamGovernor {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalWorkstreamGovernor {
    pub fn new() -> Self {
        Self {
            admission_lock: TokioMutex::new(()),
            queue: StdMutex::new(VecDeque::new()),
            in_flight_sessions: StdMutex::new(HashSet::new()),
            in_flight_helpers: StdMutex::new(HashSet::new()),
            monitor_running: AtomicBool::new(false),
            poll_interval: StdMutex::new(DEFAULT_PRESSURE_POLL_INTERVAL),
            metrics_override: StdMutex::new(None),
            remote_telemetry_overrides: StdMutex::new(HashMap::new()),
            launch_override: StdMutex::new(None),
        }
    }

    /// Override host resource metrics sampling (for deterministic tests).
    pub fn set_metrics_override(&self, metrics: Option<HostResourceMetrics>) {
        if let Ok(mut guard) = self.metrics_override.lock() {
            *guard = metrics;
        }
    }

    /// Override live telemetry for a specific remote worker node (for deterministic tests).
    /// Passing `Some(None)` explicitly simulates an older worker with no telemetry endpoint.
    /// Passing `None` clears the override.
    pub fn set_remote_telemetry_override(
        &self,
        node_id: &str,
        telemetry: Option<Option<RemoteWorkerTelemetry>>,
    ) {
        if let Ok(mut map) = self.remote_telemetry_overrides.lock() {
            match telemetry {
                Some(val) => {
                    map.insert(node_id.to_string(), val);
                }
                None => {
                    map.remove(node_id);
                }
            }
        }
    }

    /// Override the periodic pressure-check poll interval (for deterministic tests).
    pub fn set_poll_interval(&self, interval: Duration) {
        if let Ok(mut guard) = self.poll_interval.lock() {
            *guard = interval.max(Duration::from_millis(10));
        }
    }

    /// Override the launcher invoked when a queued workstream is drained or force-started
    /// (for deterministic tests without real ACP subprocesses).
    pub fn set_launch_override(&self, launcher: Option<WorkstreamLauncherFn>) {
        if let Ok(mut guard) = self.launch_override.lock() {
            *guard = launcher;
        }
    }

    pub fn sample_metrics(&self) -> HostResourceMetrics {
        self.sample_metrics_for_path(None)
    }

    pub fn sample_metrics_for_path(&self, target_path: Option<&std::path::Path>) -> HostResourceMetrics {
        if let Ok(guard) = self.metrics_override.lock() {
            if let Some(ref m) = *guard {
                return m.clone();
            }
        }
        host_resources::shared_sampler().sample_for_path(target_path)
    }

    pub fn poll_interval(&self) -> Duration {
        self.poll_interval
            .lock()
            .map(|g| *g)
            .unwrap_or(DEFAULT_PRESSURE_POLL_INTERVAL)
    }

    pub fn queued_count(&self) -> usize {
        self.queue.lock().map(|q| q.len()).unwrap_or(0)
    }

    pub fn queued_count_for_target(&self, worker_node_id: Option<&str>) -> usize {
        self.queue
            .lock()
            .map(|q| {
                q.iter()
                    .filter(|e| e.worker_node_id.as_deref() == worker_node_id)
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn queued_counts_by_node(&self) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        if let Ok(q) = self.queue.lock() {
            for entry in q.iter() {
                if let Some(ref node_id) = entry.worker_node_id {
                    *counts.entry(node_id.clone()).or_insert(0) += 1;
                }
            }
        }
        counts
    }

    pub fn is_session_queued(&self, session_id: &str) -> bool {
        self.queue
            .lock()
            .map(|q| q.iter().any(|e| e.session_id == session_id))
            .unwrap_or(false)
    }

    pub fn list_queued(&self) -> Vec<QueuedWorkstreamSummary> {
        self.queue
            .lock()
            .map(|q| {
                let mut pos_by_target: HashMap<Option<String>, usize> = HashMap::new();
                q.iter()
                    .map(|entry| {
                        let pos = pos_by_target
                            .entry(entry.worker_node_id.clone())
                            .and_modify(|p| *p += 1)
                            .or_insert(1);
                        entry.to_summary(*pos)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn queued_by_session(&self) -> HashMap<String, QueuedWorkstreamSummary> {
        self.list_queued()
            .into_iter()
            .map(|s| (s.session_id.clone(), s))
            .collect()
    }

    pub fn mark_in_flight(&self, session_id: &str) {
        if let Ok(mut set) = self.in_flight_sessions.lock() {
            set.insert(session_id.to_string());
        }
    }

    pub fn unmark_in_flight(&self, session_id: &str) {
        if let Ok(mut set) = self.in_flight_sessions.lock() {
            set.remove(session_id);
        }
    }

    pub fn track_in_flight(self: &Arc<Self>, session_id: String) -> InFlightWorkstreamGuard {
        self.mark_in_flight(&session_id);
        InFlightWorkstreamGuard {
            governor: Arc::clone(self),
            session_id,
        }
    }

    pub fn in_flight_session_ids(&self) -> HashSet<String> {
        self.in_flight_sessions
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub fn mark_helper_in_flight(&self, session_id: &str) {
        if let Ok(mut set) = self.in_flight_helpers.lock() {
            set.insert(session_id.to_string());
        }
    }

    pub fn unmark_helper_in_flight(&self, session_id: &str) {
        if let Ok(mut set) = self.in_flight_helpers.lock() {
            set.remove(session_id);
        }
    }

    pub fn track_helper_in_flight(self: &Arc<Self>, session_id: String) -> InFlightHelperGuard {
        self.mark_helper_in_flight(&session_id);
        InFlightHelperGuard {
            governor: Arc::clone(self),
            session_id,
        }
    }

    pub fn in_flight_helper_session_ids(&self) -> HashSet<String> {
        self.in_flight_helpers
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    /// Check whether this launch belongs to an already-admitted Teamwork orchestrator
    /// spawning internal worker/planner tasks. Those are governed by Teamwork's own
    /// `max_parallel_workers` and must never deadlock on the top-level local cap.
    pub async fn is_teamwork_internal_session(
        acp_manager: &AcpSessionManager,
        session_id: &str,
        calling_session_id: Option<&str>,
    ) -> bool {
        let bindings = acp_manager.teamwork_session_bindings.lock().await;
        if bindings.contains_key(session_id) {
            return true;
        }
        if let Some(caller) = calling_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if bindings.contains_key(caller) {
                return true;
            }
        }
        false
    }

    async fn resolve_remote_telemetry_for_node(
        &self,
        db: &Db,
        acp_manager: &AcpSessionManager,
        node: Option<&worker_nodes::WorkerNode>,
        node_id: &str,
    ) -> Option<RemoteWorkerTelemetry> {
        if let Ok(map) = self.remote_telemetry_overrides.lock() {
            if let Some(override_val) = map.get(node_id) {
                return override_val.clone();
            }
        }
        let Some(node) = node else {
            return acp_manager.worker_telemetry.get(node_id);
        };
        if node.kind == worker_nodes::WORKER_KIND_REMOTE_HELIX {
            worker_nodes::get_or_refresh_remote_worker_telemetry(
                db,
                &acp_manager.secret_store,
                node,
                &acp_manager.worker_telemetry,
                Duration::from_secs(10),
                Duration::from_secs(2),
            )
            .await
        } else {
            acp_manager.worker_telemetry.get(node_id)
        }
    }

    /// Atomically decide whether to admit a workstream immediately or hold it in the FIFO queue.
    ///
    /// - Local workstreams (`worker_node_id == None`) are governed against local host resources.
    /// - Remote workstreams with a `worker_node_id` are governed per-node against that node's
    ///   live telemetry + effective resource guard thresholds (falling back to concurrency caps
    ///   when telemetry is unavailable).
    /// - Internal Teamwork planner/worker sessions bypass the governor (deadlock safety).
    /// - When admitted, `req.session_id` is marked in-flight before releasing the admission lock
    ///   so rapid back-to-back spawns cannot race past the cap.
    pub async fn submit_or_enqueue(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        req: WorkstreamLaunchRequest,
    ) -> Result<SubmitWorkstreamOutcome, String> {
        let target_node_id = req
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if req.is_remote && target_node_id.is_none() {
            return Ok(SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: true,
            });
        }

        if Self::is_teamwork_internal_session(
            &acp_manager,
            &req.session_id,
            req.calling_session_id.as_deref(),
        )
        .await
        {
            return Ok(SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: true,
            });
        }

        // Planning sessions bypass the workstream governor so brainstorming
        // is never queued behind active execution workstreams or resource guards.
        // Lightweight helper sessions (`session_kind = 'helper'`) also bypass coding
        // workstream slots so Captain can spin up quick research/triage helpers even
        // when all coding slots are full, subject to a separate helper cap.
        let session_kind_opt: Option<String> = sqlx::query_scalar::<_, String>(
            "SELECT session_kind FROM sessions WHERE id = ? LIMIT 1",
        )
        .bind(&req.session_id)
        .fetch_optional(&db)
        .await
        .ok()
        .flatten();
        if session_kind_opt
            .as_deref()
            .is_some_and(|k| k.eq_ignore_ascii_case(crate::models::SESSION_KIND_PLANNING))
        {
            return Ok(SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: true,
            });
        }
        if session_kind_opt
            .as_deref()
            .is_some_and(|k| k.eq_ignore_ascii_case(crate::models::SESSION_KIND_HELPER))
        {
            let _guard = self.admission_lock.lock().await;
            let active_helpers =
                host_resources::count_active_local_helpers(&db, Some(&acp_manager)).await;
            if active_helpers >= MAX_CONCURRENT_LIGHTWEIGHT_HELPERS {
                return Err(format!(
                    "Lightweight helper concurrency limit reached ({}/{} active helpers). Wait for an active helper to finish before spawning another.",
                    active_helpers, MAX_CONCURRENT_LIGHTWEIGHT_HELPERS
                ));
            }
            self.mark_helper_in_flight(&req.session_id);
            return Ok(SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: true,
            });
        }

        let project_working_dir: Option<std::path::PathBuf> = if target_node_id.is_none() {
            if let Some(ref pid) = req.project_id {
                sqlx::query_scalar::<_, String>(
                    "SELECT working_dir FROM projects WHERE id = ? LIMIT 1",
                )
                .bind(pid)
                .fetch_optional(&db)
                .await
                .ok()
                .flatten()
                .map(|d| d.trim().to_string())
                .filter(|d| !d.is_empty())
                .map(std::path::PathBuf::from)
            } else {
                None
            }
        } else {
            None
        };

        let summary_to_emit: Option<QueuedWorkstreamSummary> = {
            let _guard = self.admission_lock.lock().await;
            let settings = crate::ui_preferences::get_ui_settings(&db).await;

            let (decision, resolved_node_name) = if let Some(ref node_id) = target_node_id {
                let node = worker_nodes::get_worker_node(&db, node_id).await.ok();
                let node_name = req
                    .worker_node_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| node.as_ref().map(|n| n.name.clone()))
                    .unwrap_or_else(|| node_id.clone());
                let thresholds = node
                    .as_ref()
                    .map(|n| n.effective_resource_guards(&settings))
                    .unwrap_or_else(|| ResourceGuardThresholds::from_global(&settings));
                let telemetry = self
                    .resolve_remote_telemetry_for_node(&db, &acp_manager, node.as_ref(), node_id)
                    .await;
                let coord_active =
                    host_resources::count_active_workstreams_for_node(&db, Some(&acp_manager), node_id)
                        .await;
                let remote_active = telemetry.as_ref().map(|t| t.active_workstreams).unwrap_or(0);
                let active_on_node = coord_active.max(remote_active);
                let dec = evaluate_remote_admission(
                    &node_name,
                    active_on_node,
                    telemetry.as_ref(),
                    &thresholds,
                );
                (dec, Some(node_name))
            } else {
                let active_local =
                    host_resources::count_active_local_workstreams(&db, Some(&acp_manager)).await;
                let metrics = self.sample_metrics_for_path(project_working_dir.as_deref());
                (
                    evaluate_local_admission(active_local, &metrics, &settings),
                    None,
                )
            };

            let target_queue_is_empty =
                self.queued_count_for_target(target_node_id.as_deref()) == 0;

            if target_queue_is_empty && decision == AdmissionDecision::Admit {
                self.mark_in_flight(&req.session_id);
                None
            } else {
                let (reason, reason_detail) = match decision {
                    AdmissionDecision::Queue { reason, detail } => (reason, detail),
                    AdmissionDecision::Admit => (
                        QueueReason::ConcurrencyLimit,
                        if let Some(ref name) = resolved_node_name {
                            format!("Waiting behind earlier queued workstreams on {}", name)
                        } else {
                            "Waiting behind earlier queued local workstreams".to_string()
                        },
                    ),
                };

                let entry = QueuedWorkstreamEntry {
                    id: Uuid::new_v4().to_string(),
                    session_id: req.session_id.clone(),
                    title: req.title.clone(),
                    project_id: req.project_id.clone(),
                    project_name: req.project_name.clone(),
                    parent_session_id: req.parent_session_id.clone(),
                    worker_node_id: target_node_id.clone(),
                    worker_node_name: resolved_node_name,
                    reason,
                    reason_detail,
                    enqueued_at: Utc::now().to_rfc3339(),
                    payload: req.payload,
                };

                let position = {
                    let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.push_back(entry.clone());
                    q.iter()
                        .filter(|e| e.worker_node_id == entry.worker_node_id)
                        .count()
                };
                Some(entry.to_summary(position))
            }
        };

        if let Some(summary) = summary_to_emit {
            emit_workstream_queued_events(&db, &acp_manager, sink.as_ref(), &summary).await;
            self.ensure_monitor_started(sink, db, acp_manager);
            Ok(SubmitWorkstreamOutcome::Queued(summary))
        } else {
            Ok(SubmitWorkstreamOutcome::Admitted {
                bypassed_governor: false,
            })
        }
    }

    /// Attempt to drain as many queued workstreams FIFO per target (local host and each remote
    /// worker node independently) as concurrency & resource guards allow.
    /// Returns the number of workstreams launched.
    pub async fn drain_ready(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
    ) -> usize {
        if self.queued_count() == 0 {
            return 0;
        }

        let to_launch: Vec<QueuedWorkstreamEntry> = {
            let _guard = self.admission_lock.lock().await;
            let mut launched = Vec::new();
            let settings = crate::ui_preferences::get_ui_settings(&db).await;

            // Collect distinct targets present in queue (None = local, Some(node_id) = remote node).
            let targets: Vec<Option<String>> = {
                let q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                let mut seen: Vec<Option<String>> = Vec::new();
                for entry in q.iter() {
                    if !seen.contains(&entry.worker_node_id) {
                        seen.push(entry.worker_node_id.clone());
                    }
                }
                seen
            };

            for target in targets {
                loop {
                    let front_info: Option<(Option<String>, Option<String>)> = self
                        .queue
                        .lock()
                        .ok()
                        .and_then(|q| {
                            q.iter()
                                .find(|e| e.worker_node_id == target)
                                .map(|e| (e.project_id.clone(), e.worker_node_name.clone()))
                        });
                    let Some((front_project_id, front_node_name)) = front_info else {
                        break;
                    };

                    let decision = if let Some(ref node_id) = target {
                        let node = worker_nodes::get_worker_node(&db, node_id).await.ok();
                        let node_name = front_node_name
                            .or_else(|| node.as_ref().map(|n| n.name.clone()))
                            .unwrap_or_else(|| node_id.clone());
                        let thresholds = node
                            .as_ref()
                            .map(|n| n.effective_resource_guards(&settings))
                            .unwrap_or_else(|| ResourceGuardThresholds::from_global(&settings));
                        let telemetry = self
                            .resolve_remote_telemetry_for_node(
                                &db,
                                &acp_manager,
                                node.as_ref(),
                                node_id,
                            )
                            .await;
                        let coord_active = host_resources::count_active_workstreams_for_node(
                            &db,
                            Some(&acp_manager),
                            node_id,
                        )
                        .await;
                        let remote_active =
                            telemetry.as_ref().map(|t| t.active_workstreams).unwrap_or(0);
                        evaluate_remote_admission(
                            &node_name,
                            coord_active.max(remote_active),
                            telemetry.as_ref(),
                            &thresholds,
                        )
                    } else {
                        let front_dir: Option<std::path::PathBuf> =
                            if let Some(ref pid) = front_project_id {
                                sqlx::query_scalar::<_, String>(
                                    "SELECT working_dir FROM projects WHERE id = ? LIMIT 1",
                                )
                                .bind(pid)
                                .fetch_optional(&db)
                                .await
                                .ok()
                                .flatten()
                                .map(|d| d.trim().to_string())
                                .filter(|d| !d.is_empty())
                                .map(std::path::PathBuf::from)
                            } else {
                                None
                            };
                        let active_local =
                            host_resources::count_active_local_workstreams(&db, Some(&acp_manager))
                                .await;
                        let metrics = self.sample_metrics_for_path(front_dir.as_deref());
                        evaluate_local_admission(active_local, &metrics, &settings)
                    };

                    match decision {
                        AdmissionDecision::Admit => {
                            let popped = {
                                let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                                q.iter()
                                    .position(|e| e.worker_node_id == target)
                                    .and_then(|idx| q.remove(idx))
                            };
                            if let Some(entry) = popped {
                                self.mark_in_flight(&entry.session_id);
                                launched.push(entry);
                            } else {
                                break;
                            }
                        }
                        AdmissionDecision::Queue { reason, detail } => {
                            if let Ok(mut q) = self.queue.lock() {
                                if let Some(front) =
                                    q.iter_mut().find(|e| e.worker_node_id == target)
                                {
                                    front.reason = reason;
                                    front.reason_detail = detail;
                                }
                            }
                            break;
                        }
                    }
                }
            }
            launched
        };

        let count = to_launch.len();
        if count == 0 {
            return 0;
        }

        for entry in to_launch {
            self.launch_entry(sink.clone(), db.clone(), Arc::clone(&acp_manager), entry)
                .await;
        }
        emit_queue_updated_event(&db, &acp_manager, sink.as_ref()).await;
        count
    }

    /// Non-blocking trigger to drain the queue if any workstreams are waiting.
    pub fn trigger_drain(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
    ) {
        if self.queued_count() == 0 {
            return;
        }
        let gov = Arc::clone(self);
        tokio::spawn(async move {
            let _ = gov.drain_ready(sink, db, acp_manager).await;
        });
    }

    /// Force-start a specific queued workstream (by `session_id` or `queue_item_id`),
    /// bypassing local concurrency and resource pressure guards.
    pub async fn force_start(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        id_or_session_id: &str,
    ) -> Result<QueuedWorkstreamActionResult, String> {
        let key = id_or_session_id.trim();
        if key.is_empty() {
            return Err("Missing queued workstream sessionId or id".to_string());
        }

        let removed = {
            let _guard = self.admission_lock.lock().await;
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            let idx = q
                .iter()
                .position(|e| e.session_id == key || e.id == key)
                .ok_or_else(|| format!("Queued workstream '{}' not found", key))?;
            let entry = q.remove(idx).expect("index was valid");
            self.mark_in_flight(&entry.session_id);
            entry
        };

        let result = QueuedWorkstreamActionResult {
            queue_item_id: removed.id.clone(),
            session_id: removed.session_id.clone(),
            action: "force_started".to_string(),
            ok: true,
        };

        self.launch_entry(sink.clone(), db.clone(), Arc::clone(&acp_manager), removed)
            .await;
        emit_queue_updated_event(&db, &acp_manager, sink.as_ref()).await;

        Ok(result)
    }

    /// Cancel and remove a specific queued workstream (by `session_id` or `queue_item_id`).
    pub async fn cancel(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        id_or_session_id: &str,
    ) -> Result<QueuedWorkstreamActionResult, String> {
        let key = id_or_session_id.trim();
        if key.is_empty() {
            return Err("Missing queued workstream sessionId or id".to_string());
        }

        let removed = {
            let _guard = self.admission_lock.lock().await;
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            let idx = q
                .iter()
                .position(|e| e.session_id == key || e.id == key)
                .ok_or_else(|| format!("Queued workstream '{}' not found", key))?;
            q.remove(idx).expect("index was valid")
        };

        let result = QueuedWorkstreamActionResult {
            queue_item_id: removed.id.clone(),
            session_id: removed.session_id.clone(),
            action: "cancelled".to_string(),
            ok: true,
        };

        emit_workstream_lifecycle_event(
            &db,
            &acp_manager,
            sink.as_ref(),
            &removed,
            "cancelled",
            Some("Cancelled while queued".to_string()),
        )
        .await;
        emit_queue_updated_event(&db, &acp_manager, sink.as_ref()).await;

        Ok(result)
    }

    /// Cancel a queued workstream if present, without returning an error if not queued.
    pub async fn cancel_if_queued(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Option<&Db>,
        acp_manager: &AcpSessionManager,
        session_id: &str,
    ) -> bool {
        let removed = {
            let _guard = self.admission_lock.lock().await;
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            match q.iter().position(|e| e.session_id == session_id) {
                Some(idx) => q.remove(idx),
                None => None,
            }
        };

        let Some(entry) = removed else {
            return false;
        };

        if let Some(db) = db {
            emit_workstream_lifecycle_event(
                db,
                acp_manager,
                sink.as_ref(),
                &entry,
                "cancelled",
                Some("Cancelled while queued".to_string()),
            )
            .await;
            emit_queue_updated_event(db, acp_manager, sink.as_ref()).await;
        }
        true
    }

    async fn launch_entry(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        entry: QueuedWorkstreamEntry,
    ) {
        emit_workstream_lifecycle_event(
            &db,
            &acp_manager,
            sink.as_ref(),
            &entry,
            "started",
            None,
        )
        .await;

        let launcher_override = self
            .launch_override
            .lock()
            .ok()
            .and_then(|g| g.clone());

        if let Some(launcher) = launcher_override {
            let gov = Arc::clone(self);
            let sid = entry.session_id.clone();
            let sink_bg = sink.clone();
            let db_bg = db.clone();
            let acp_bg = Arc::clone(&acp_manager);
            tokio::spawn(async move {
                let flight_guard = gov.track_in_flight(sid);
                launcher(entry).await;
                drop(flight_guard);
                gov.trigger_drain(sink_bg, db_bg, acp_bg);
            });
            return;
        }

        let gov = Arc::clone(self);
        let sid = entry.session_id.clone();
        match entry.payload {
            QueuedWorkstreamPayload::SessionPrompt { prompt } => {
                tokio::spawn(async move {
                    let flight_guard = gov.track_in_flight(sid.clone());
                    let _ = service::send_prompt(
                        sink.clone(),
                        &db,
                        &acp_manager,
                        sid,
                        prompt,
                        None,
                    )
                    .await;
                    drop(flight_guard);
                    gov.trigger_drain(sink, db, acp_manager);
                });
            }
            QueuedWorkstreamPayload::TeamworkRun { input } => {
                tokio::spawn(async move {
                    let res = crate::teamwork::engine::start_teamwork_run(
                        sink.clone(),
                        db.clone(),
                        Arc::clone(&acp_manager),
                        input,
                    )
                    .await;
                    // Once start_teamwork_run returns, either the `teamwork_runs` row is
                    // persisted as 'planning' (counted by count_active_local_workstreams)
                    // or it failed immediately; release the temporary in-flight marker.
                    gov.unmark_in_flight(&sid);
                    if res.is_err() {
                        gov.trigger_drain(sink, db, acp_manager);
                    }
                });
            }
        }
    }

    fn ensure_monitor_started(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
    ) {
        if self
            .monitor_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let gov = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let interval = gov.poll_interval();
                tokio::time::sleep(interval).await;
                if gov.queued_count() == 0 {
                    gov.monitor_running.store(false, Ordering::SeqCst);
                    // Re-check after clearing flag to prevent a race with concurrent enqueue.
                    if gov.queued_count() > 0
                        && gov
                            .monitor_running
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                    {
                        continue;
                    }
                    break;
                }
                let _ = gov
                    .drain_ready(sink.clone(), db.clone(), Arc::clone(&acp_manager))
                    .await;
            }
        });
    }
}

async fn emit_queue_updated_event(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
) {
    let Some(sink) = sink else {
        return;
    };
    let queued = acp_manager.workstream_governor.list_queued();
    let snapshot = host_resources::get_host_resource_snapshot(db, Some(acp_manager)).await;
    sink.emit(
        EVENT_WORKSTREAM_QUEUE_UPDATED,
        json!({
            "queued": queued,
            "snapshot": snapshot,
        }),
    );
}

async fn emit_workstream_queued_events(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    summary: &QueuedWorkstreamSummary,
) {
    if let Some(ref parent_id) = summary.parent_session_id {
        if crate::captain::is_captain_session(db, parent_id).await {
            crate::captain::emit_captain_child_event(
                sink,
                crate::captain::CaptainChildEventPayload {
                    captain_session_id: parent_id.clone(),
                    child_session_id: summary.session_id.clone(),
                    child_title: summary.title.clone(),
                    project_id: summary.project_id.clone(),
                    project_name: summary.project_name.clone(),
                    worktree_branch: None,
                    event_kind: "queued".to_string(),
                    summary: Some(summary.reason_detail.clone()),
                    timestamp: Utc::now().to_rfc3339(),
                },
            );
        }
    }
    if let Some(ref pid) = summary.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }
    emit_queue_updated_event(db, acp_manager, sink).await;
}

async fn emit_workstream_lifecycle_event(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    entry: &QueuedWorkstreamEntry,
    event_kind: &str,
    summary: Option<String>,
) {
    if let Some(ref parent_id) = entry.parent_session_id {
        if crate::captain::is_captain_session(db, parent_id).await {
            crate::captain::emit_captain_child_event(
                sink,
                crate::captain::CaptainChildEventPayload {
                    captain_session_id: parent_id.clone(),
                    child_session_id: entry.session_id.clone(),
                    child_title: entry.title.clone(),
                    project_id: entry.project_id.clone(),
                    project_name: entry.project_name.clone(),
                    worktree_branch: None,
                    event_kind: event_kind.to_string(),
                    summary,
                    timestamp: Utc::now().to_rfc3339(),
                },
            );
        }
    }
    if let Some(ref pid) = entry.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }
}
