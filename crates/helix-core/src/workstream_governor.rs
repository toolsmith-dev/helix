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
use crate::service::{self, AcpSessionManager, PromptAttachment};
use crate::teamwork::StartTeamworkRunInput;
use crate::ui_preferences::UiSettings;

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

/// Kind of queued local workstream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueuedWorkstreamKind {
    Session,
    Teamwork,
}

/// One-shot signal used by [`QueuedWorkstreamPayload::Waiter`] to notify a caller-managed
/// workstream (such as a remote worker task or peer `dispatch_prompt` turn) when the governor
/// admits it from the FIFO queue or cancels it while queued.
#[derive(Clone)]
pub struct QueuedSlotSignal {
    tx: Arc<StdMutex<Option<tokio::sync::oneshot::Sender<Result<(), String>>>>>,
}

impl std::fmt::Debug for QueuedSlotSignal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QueuedSlotSignal").finish()
    }
}

impl QueuedSlotSignal {
    pub fn pair() -> (Self, tokio::sync::oneshot::Receiver<Result<(), String>>) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        (
            Self {
                tx: Arc::new(StdMutex::new(Some(tx))),
            },
            rx,
        )
    }

    /// Notify the waiting caller that it has been admitted. Returns `false` if the receiver
    /// was already dropped or previously notified.
    pub fn notify_admitted(&self) -> bool {
        let sender = self.tx.lock().ok().and_then(|mut g| g.take());
        match sender {
            Some(tx) => tx.send(Ok(())).is_ok(),
            None => false,
        }
    }

    /// Notify the waiting caller that it was cancelled while queued.
    pub fn notify_cancelled(&self, reason: String) {
        if let Some(tx) = self.tx.lock().ok().and_then(|mut g| g.take()) {
            let _ = tx.send(Err(reason));
        }
    }
}

/// Execution payload held while a local workstream waits in the FIFO resource queue.
#[derive(Debug, Clone)]
pub enum QueuedWorkstreamPayload {
    SessionPrompt { prompt: String },
    SessionPromptWithAttachments {
        prompt: String,
        attachments: Option<Vec<PromptAttachment>>,
    },
    TeamworkRun { input: StartTeamworkRunInput },
    /// Caller-managed execution waiting on a governor admission slot (used by remote worker
    /// `PeerWorkerManager::start_task`, peer `dispatch_prompt`, and `start_teamwork_run`).
    Waiter {
        kind: QueuedWorkstreamKind,
        signal: QueuedSlotSignal,
    },
}

impl QueuedWorkstreamPayload {
    pub fn kind(&self) -> QueuedWorkstreamKind {
        match self {
            QueuedWorkstreamPayload::SessionPrompt { .. }
            | QueuedWorkstreamPayload::SessionPromptWithAttachments { .. } => {
                QueuedWorkstreamKind::Session
            }
            QueuedWorkstreamPayload::TeamworkRun { .. } => QueuedWorkstreamKind::Teamwork,
            QueuedWorkstreamPayload::Waiter { kind, .. } => *kind,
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
            launch_override: StdMutex::new(None),
        }
    }

    /// Override host resource metrics sampling (for deterministic tests).
    pub fn set_metrics_override(&self, metrics: Option<HostResourceMetrics>) {
        if let Ok(mut guard) = self.metrics_override.lock() {
            *guard = metrics;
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

    /// Return the currently configured test launcher override, if any.
    pub fn launch_override(&self) -> Option<WorkstreamLauncherFn> {
        self.launch_override
            .lock()
            .ok()
            .and_then(|g| g.clone())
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
                q.iter()
                    .enumerate()
                    .map(|(idx, entry)| entry.to_summary(idx + 1))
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

    pub fn is_in_flight(&self, session_id: &str) -> bool {
        self.in_flight_sessions
            .lock()
            .map(|s| s.contains(session_id))
            .unwrap_or(false)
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

    /// Check whether this launch belongs to an already-admitted local Teamwork orchestrator
    /// spawning internal worker/planner tasks. Those are governed by Teamwork's own
    /// `max_parallel_workers` and must never deadlock on the top-level local cap.
    ///
    /// Note: `TeamworkSessionBinding::RemoteWorker` belongs to an off-host coordinator's
    /// Teamwork run (there is no local parent Teamwork run holding a slot on this host), so
    /// remote worker tasks ARE governed by this host's `LocalWorkstreamGovernor`.
    pub async fn is_teamwork_internal_session(
        acp_manager: &AcpSessionManager,
        session_id: &str,
        calling_session_id: Option<&str>,
    ) -> bool {
        let is_local_internal = |b: &crate::teamwork::TeamworkSessionBinding| {
            matches!(
                b,
                crate::teamwork::TeamworkSessionBinding::Planner { .. }
                    | crate::teamwork::TeamworkSessionBinding::Worker { .. }
            )
        };
        let bindings = acp_manager.teamwork_session_bindings.lock().await;
        if bindings.get(session_id).is_some_and(is_local_internal) {
            return true;
        }
        if let Some(caller) = calling_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if bindings.get(caller).is_some_and(is_local_internal) {
                return true;
            }
        }
        false
    }

    /// Atomically decide whether to admit a workstream immediately or hold it in the FIFO queue.
    ///
    /// - Remote workstreams (remote worker node or remote/cloud agent connection) bypass the
    ///   governor entirely: remote work runs off-host and never consumes local host resources.
    /// - Local workstreams are governed against local host resources (concurrency cap, RAM/CPU
    ///   guards, and hard disk-space guard) with a FIFO queue.
    /// - Internal Teamwork planner/worker sessions bypass the governor (deadlock safety).
    /// - Planning sessions bypass the governor.
    /// - When admitted to the local queue, `req.session_id` is marked in-flight before releasing
    ///   the admission lock so rapid back-to-back spawns cannot race past the cap.
    pub async fn submit_or_enqueue(
        self: &Arc<Self>,
        sink: Option<Arc<dyn EventSink>>,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        req: WorkstreamLaunchRequest,
    ) -> Result<SubmitWorkstreamOutcome, String> {
        let has_worker_node = req
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

        // Remote work (remote worker target or remote/cloud agent connection) must never be
        // queued or counted against local host resources. Callers set `req.is_remote`, and the
        // persisted session classification also catches remote/cloud agents when a caller
        // passes a local-looking target.
        if req.is_remote
            || has_worker_node
            || service::session_is_remote_workstream(&db, &req.session_id).await
        {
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

        let project_working_dir: Option<std::path::PathBuf> =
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
            };

        let summary_to_emit: Option<QueuedWorkstreamSummary> = {
            let _guard = self.admission_lock.lock().await;
            let settings = crate::ui_preferences::get_ui_settings(&db).await;
            let active_local =
                host_resources::count_active_local_workstreams(&db, Some(&acp_manager)).await;
            let metrics = self.sample_metrics_for_path(project_working_dir.as_deref());
            let decision = evaluate_local_admission(active_local, &metrics, &settings);
            let target_queue_is_empty = self.queued_count() == 0;

            if target_queue_is_empty && decision == AdmissionDecision::Admit {
                self.mark_in_flight(&req.session_id);
                None
            } else {
                let (reason, reason_detail) = match decision {
                    AdmissionDecision::Queue { reason, detail } => (reason, detail),
                    AdmissionDecision::Admit => (
                        QueueReason::ConcurrencyLimit,
                        "Waiting behind earlier queued local workstreams".to_string(),
                    ),
                };

                let entry = QueuedWorkstreamEntry {
                    id: Uuid::new_v4().to_string(),
                    session_id: req.session_id.clone(),
                    title: req.title.clone(),
                    project_id: req.project_id.clone(),
                    project_name: req.project_name.clone(),
                    parent_session_id: req.parent_session_id.clone(),
                    reason,
                    reason_detail,
                    enqueued_at: Utc::now().to_rfc3339(),
                    payload: req.payload,
                };

                let position = {
                    let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.push_back(entry.clone());
                    q.len()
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

    /// Attempt to drain queued local workstreams FIFO as concurrency & resource guards allow.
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

            loop {
                let Some(front_project_id) = self
                    .queue
                    .lock()
                    .ok()
                    .and_then(|q| q.front().map(|e| e.project_id.clone()))
                else {
                    break;
                };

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
                    host_resources::count_active_local_workstreams(&db, Some(&acp_manager)).await;
                let metrics = self.sample_metrics_for_path(front_dir.as_deref());
                match evaluate_local_admission(active_local, &metrics, &settings) {
                    AdmissionDecision::Admit => {
                        let popped = {
                            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                            q.pop_front()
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
                            if let Some(front) = q.front_mut() {
                                front.reason = reason;
                                front.reason_detail = detail;
                            }
                        }
                        break;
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

        if let QueuedWorkstreamPayload::Waiter { ref signal, .. } = removed.payload {
            signal.notify_cancelled("Cancelled while queued".to_string());
        }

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

        if let QueuedWorkstreamPayload::Waiter { ref signal, .. } = entry.payload {
            signal.notify_cancelled("Cancelled while queued".to_string());
        }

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
            QueuedWorkstreamPayload::SessionPromptWithAttachments {
                prompt,
                attachments,
            } => {
                tokio::spawn(async move {
                    let flight_guard = gov.track_in_flight(sid.clone());
                    let _ = service::send_prompt(
                        sink.clone(),
                        &db,
                        &acp_manager,
                        sid,
                        prompt,
                        attachments,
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
            QueuedWorkstreamPayload::Waiter { signal, .. } => {
                if !signal.notify_admitted() {
                    // Waiting caller was already dropped/cancelled; release the reserved
                    // slot immediately and continue draining any remaining queued items.
                    gov.unmark_in_flight(&sid);
                    gov.trigger_drain(sink, db, acp_manager);
                }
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
