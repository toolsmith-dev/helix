use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;

/// Event name used by update providers to stream progress to connected clients.
pub const SERVER_UPDATE_PROGRESS_EVENT: &str = "server:update-progress";

/// Default cadence for re-checking whether active work has drained while an
/// update job is in `waitingForIdle`.
pub const APP_UPDATE_JOB_POLL_INTERVAL_MS: u64 = 2_000;
/// Default upper bound for a single provider `apply()` call (download + verify +
/// install). Windows desktop installs return before the NSIS installer runs, so
/// this only bounds the in-process download/launch phase.
pub const APP_UPDATE_APPLY_TIMEOUT_MS: u64 = 15 * 60 * 1000;
/// Upper bound for waiting on active work to drain before failing the job.
pub const APP_UPDATE_MAX_IDLE_WAIT_MS: u64 = 24 * 60 * 60 * 1000;

pub const APP_UPDATE_STATUS_WAITING_FOR_IDLE: &str = "waiting_for_idle";
pub const APP_UPDATE_STATUS_RUNNING: &str = "running";
pub const APP_UPDATE_STATUS_RESTARTING: &str = "restarting";
pub const APP_UPDATE_STATUS_COMPLETED: &str = "completed";
pub const APP_UPDATE_STATUS_FAILED: &str = "failed";
pub const APP_UPDATE_STATUS_INTERRUPTED: &str = "interrupted";

pub const APP_UPDATE_RELAUNCH_REQUESTED: &str = "requested";
pub const APP_UPDATE_RELAUNCH_VERIFIED: &str = "verified";
pub const APP_UPDATE_RELAUNCH_VERSION_UNCHANGED: &str = "version-unchanged";
pub const APP_UPDATE_RELAUNCH_UNEXPECTED_VERSION: &str = "unexpected-version";
pub const APP_UPDATE_RELAUNCH_NOT_REQUIRED: &str = "not-required";
/// Default grace period before a same-process `restarting` job is treated as a
/// failed relaunch (e.g. the installer failed to launch or the user cancelled UAC).
pub const APP_UPDATE_RESTART_VERIFY_GRACE_MS: u64 = 120_000;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type UpdateProgressObserver = Arc<dyn Fn(&Value) + Send + Sync>;

/// Update availability information returned by an update provider. Shared by
/// the desktop Tauri updater, the embedded server, and the standalone
/// `helix-server` release-archive updater.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub platform: String,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub self_update_supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplyUpdateResult {
    pub updated: bool,
    pub version: String,
    pub restarting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Context handed to [`SelfUpdateProvider::apply`]. Providers should report
/// progress through [`UpdateApplyContext::emit_progress`] so both connected
/// clients (`server:update-progress`) and the persisted update job log see the
/// same stages.
#[derive(Clone)]
pub struct UpdateApplyContext {
    pub event_sink: Arc<dyn EventSink>,
    in_flight: Arc<AtomicBool>,
    progress_observer: Option<UpdateProgressObserver>,
}

impl UpdateApplyContext {
    pub fn new(event_sink: Arc<dyn EventSink>, in_flight: Arc<AtomicBool>) -> Self {
        Self {
            event_sink,
            in_flight,
            progress_observer: None,
        }
    }

    pub fn with_progress_observer(mut self, observer: UpdateProgressObserver) -> Self {
        self.progress_observer = Some(observer);
        self
    }

    pub fn emit_progress(&self, payload: Value) {
        if let Some(observer) = self.progress_observer.as_ref() {
            observer(&payload);
        }
        self.event_sink
            .emit(SERVER_UPDATE_PROGRESS_EVENT, payload);
    }

    /// Release the in-flight update guard if a deferred installer launch or
    /// restart fails after `apply()` already returned `restarting: true`.
    pub fn mark_restart_aborted(&self) {
        self.in_flight.store(false, Ordering::SeqCst);
    }
}

/// Host-provided self-update abstraction. Desktop hosts implement this with
/// Tauri's updater; standalone servers implement it with the release archive
/// updater. `helix-core` resolves the active provider through
/// `AppControlManager` so Captain MCP tools never depend on `helix-server`.
pub trait SelfUpdateProvider: Send + Sync {
    /// Target kind surfaced to clients (`"desktop"` or `"server"`).
    fn target_kind(&self) -> &'static str {
        "desktop"
    }

    /// Current application/server version.
    fn current_version(&self) -> Option<String> {
        None
    }

    /// Whether periodic idle background auto-updates are supported by this host.
    fn supports_auto_update(&self) -> bool {
        false
    }

    /// Human-readable installer mechanism for dry-run plans and job records.
    fn installer_mechanism(&self) -> String {
        match self.target_kind() {
            "desktop" => "tauri-updater (download + install + relaunch)".to_string(),
            _ => "helix-server release archive (in-place binary + dist swap + restart)".to_string(),
        }
    }

    /// Check whether a newer update is available.
    fn check(&self) -> BoxFuture<'_, Result<ServerUpdateInfo, String>>;

    /// Download, install, and schedule a restart for the available update.
    /// Implementations should emit progress through
    /// [`UpdateApplyContext::emit_progress`].
    fn apply(&self, ctx: UpdateApplyContext) -> BoxFuture<'_, Result<ApplyUpdateResult, String>>;
}

/// Event sink used when no frontend is connected (e.g., headless MCP calls).
pub struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit(&self, _event: &str, _payload: Value) {}
}

/// Process-instance identifier persisted on every job so a job left in an
/// active status by a previous process can be reconciled after relaunch while
/// in-process jobs are never mistaken for stale ones.
pub fn current_process_instance() -> &'static str {
    static INSTANCE: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());
    INSTANCE.as_str()
}

/// Normalizes a version string for comparisons (`v0.1.148` == `0.1.148`).
pub fn normalize_version(version: &str) -> String {
    version
        .trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_ascii_lowercase()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateJob {
    pub id: String,
    pub target: String,
    pub mechanism: String,
    pub current_version: String,
    pub target_version: String,
    pub status: String,
    pub dry_run: bool,
    pub force: bool,
    pub wait_for_idle: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by_session_id: Option<String>,
    pub plan: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relaunch_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_version: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip)]
    pub process_instance: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateJobLogEntry {
    pub job_id: String,
    pub seq: i64,
    pub at: String,
    pub stage: String,
    pub level: String,
    pub percent: Option<i64>,
    pub message: String,
}

#[derive(sqlx::FromRow)]
struct AppUpdateJobRow {
    id: String,
    target: String,
    mechanism: String,
    current_version: String,
    target_version: String,
    status: String,
    dry_run: bool,
    force: bool,
    wait_for_idle: bool,
    requested_by_session_id: Option<String>,
    plan_json: String,
    error: Option<String>,
    relaunch_outcome: Option<String>,
    previous_version: Option<String>,
    new_version: Option<String>,
    created_at: String,
    updated_at: String,
    finished_at: Option<String>,
    process_instance: String,
}

impl AppUpdateJobRow {
    fn into_job(self) -> AppUpdateJob {
        let plan = serde_json::from_str::<Value>(&self.plan_json).unwrap_or_else(|_| json!({}));
        AppUpdateJob {
            id: self.id,
            target: self.target,
            mechanism: self.mechanism,
            current_version: self.current_version,
            target_version: self.target_version,
            status: self.status,
            dry_run: self.dry_run,
            force: self.force,
            wait_for_idle: self.wait_for_idle,
            requested_by_session_id: self.requested_by_session_id,
            plan,
            error: self.error,
            relaunch_outcome: self.relaunch_outcome,
            previous_version: self.previous_version,
            new_version: self.new_version,
            created_at: self.created_at,
            updated_at: self.updated_at,
            finished_at: self.finished_at,
            process_instance: self.process_instance,
        }
    }
}

const JOB_SELECT_COLUMNS: &str = "id, target, mechanism, current_version, target_version, status, dry_run, force, wait_for_idle, requested_by_session_id, plan_json, error, relaunch_outcome, previous_version, new_version, created_at, updated_at, finished_at, process_instance";

#[derive(Debug, Clone)]
pub struct NewAppUpdateJob<'a> {
    pub target: &'a str,
    pub mechanism: &'a str,
    pub current_version: &'a str,
    pub target_version: &'a str,
    pub status: &'a str,
    pub force: bool,
    pub wait_for_idle: bool,
    pub requested_by_session_id: Option<&'a str>,
    pub plan: &'a Value,
}

pub async fn insert_app_update_job(
    db: &Db,
    input: NewAppUpdateJob<'_>,
) -> Result<AppUpdateJob, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let plan_json = serde_json::to_string(input.plan).map_err(|e| e.to_string())?;
    query(
        "INSERT INTO app_update_jobs (
            id, target, mechanism, current_version, target_version, status,
            dry_run, force, wait_for_idle, requested_by_session_id, plan_json,
            previous_version, process_instance, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(input.target)
    .bind(input.mechanism)
    .bind(input.current_version)
    .bind(input.target_version)
    .bind(input.status)
    .bind(input.force)
    .bind(input.wait_for_idle)
    .bind(input.requested_by_session_id)
    .bind(&plan_json)
    .bind(input.current_version)
    .bind(current_process_instance())
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(AppUpdateJob {
        id,
        target: input.target.to_string(),
        mechanism: input.mechanism.to_string(),
        current_version: input.current_version.to_string(),
        target_version: input.target_version.to_string(),
        status: input.status.to_string(),
        dry_run: false,
        force: input.force,
        wait_for_idle: input.wait_for_idle,
        requested_by_session_id: input.requested_by_session_id.map(str::to_string),
        plan: input.plan.clone(),
        error: None,
        relaunch_outcome: None,
        previous_version: Some(input.current_version.to_string()),
        new_version: None,
        created_at: now.clone(),
        updated_at: now,
        finished_at: None,
        process_instance: current_process_instance().to_string(),
    })
}

/// Updates the mutable job fields. `previous_version` is set separately when
/// the job is created; all lifecycle columns are written together so callers
/// always pass the full intended state.
pub async fn update_app_update_job(
    db: &Db,
    job_id: &str,
    status: &str,
    error: Option<&str>,
    relaunch_outcome: Option<&str>,
    new_version: Option<&str>,
    finished_at: Option<&str>,
) -> Result<(), String> {
    let now = Utc::now().to_rfc3339();
    query(
        "UPDATE app_update_jobs SET
            status = ?,
            error = ?,
            relaunch_outcome = ?,
            new_version = ?,
            finished_at = ?,
            updated_at = ?
         WHERE id = ?",
    )
    .bind(status)
    .bind(error)
    .bind(relaunch_outcome)
    .bind(new_version)
    .bind(finished_at)
    .bind(&now)
    .bind(job_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Appends an immutable log entry (append-only; entries are never updated or
/// deleted). `seq` is monotonic per job.
pub async fn append_app_update_job_log(
    db: &Db,
    job_id: &str,
    stage: &str,
    level: &str,
    percent: Option<i64>,
    message: &str,
) -> Result<AppUpdateJobLogEntry, String> {
    let now = Utc::now().to_rfc3339();
    let seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM app_update_job_logs WHERE job_id = ?",
    )
    .bind(job_id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;
    query(
        "INSERT INTO app_update_job_logs (job_id, seq, at, stage, level, percent, message)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(job_id)
    .bind(seq)
    .bind(&now)
    .bind(stage)
    .bind(level)
    .bind(percent)
    .bind(message)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(AppUpdateJobLogEntry {
        job_id: job_id.to_string(),
        seq,
        at: now,
        stage: stage.to_string(),
        level: level.to_string(),
        percent,
        message: message.to_string(),
    })
}

pub async fn list_app_update_job_logs(
    db: &Db,
    job_id: &str,
) -> Result<Vec<AppUpdateJobLogEntry>, String> {
    let rows: Vec<(String, i64, String, String, String, Option<i64>, String)> = query_as(
        "SELECT job_id, seq, at, stage, level, percent, message
         FROM app_update_job_logs WHERE job_id = ? ORDER BY seq ASC",
    )
    .bind(job_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(job_id, seq, at, stage, level, percent, message)| AppUpdateJobLogEntry {
            job_id,
            seq,
            at,
            stage,
            level,
            percent,
            message,
        })
        .collect())
}

/// Returns a job with its append-only log. When `job_id` is `None`, returns the
/// most recently created job. Returns `Ok(None)` when no matching job exists.
pub async fn get_app_update_job(
    db: &Db,
    job_id: Option<&str>,
) -> Result<Option<(AppUpdateJob, Vec<AppUpdateJobLogEntry>)>, String> {
    let row: Option<AppUpdateJobRow> = match job_id {
        Some(id) => query_as(&format!(
            "SELECT {JOB_SELECT_COLUMNS} FROM app_update_jobs WHERE id = ?"
        ))
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?,
        None => query_as(&format!(
            "SELECT {JOB_SELECT_COLUMNS} FROM app_update_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1"
        ))
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?,
    };
    let Some(row) = row else {
        return Ok(None);
    };
    let job = row.into_job();
    let logs = list_app_update_job_logs(db, &job.id).await?;
    Ok(Some((job, logs)))
}

/// Active jobs whose status is still waiting/running/restarting.
pub async fn list_active_app_update_jobs(db: &Db) -> Result<Vec<AppUpdateJob>, String> {
    let rows: Vec<AppUpdateJobRow> = query_as(&format!(
        "SELECT {JOB_SELECT_COLUMNS} FROM app_update_jobs
         WHERE status IN (?, ?, ?) ORDER BY created_at ASC, rowid ASC"
    ))
    .bind(APP_UPDATE_STATUS_WAITING_FOR_IDLE)
    .bind(APP_UPDATE_STATUS_RUNNING)
    .bind(APP_UPDATE_STATUS_RESTARTING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(AppUpdateJobRow::into_job).collect())
}

/// Active job owned by the current process, if any.
pub async fn find_in_progress_app_update_job(db: &Db) -> Result<Option<AppUpdateJob>, String> {
    let jobs = list_active_app_update_jobs(db).await?;
    let instance = current_process_instance();
    Ok(jobs
        .into_iter()
        .find(|job| job.process_instance == instance))
}

/// Reconciles active jobs left behind by a previous process (or, when called
/// explicitly at startup, all active jobs). A job whose target version now
/// matches the running version completes; otherwise it is marked interrupted
/// with an actionable error so the app/DB stay consistent.
pub async fn reconcile_app_update_jobs(
    db: &Db,
    current_version: &str,
) -> Result<Vec<AppUpdateJob>, String> {
    reconcile_app_update_jobs_filtered(db, current_version, false).await
}

/// Reconciles only active jobs owned by a different process instance. Safe to
/// call while the current process has an update job in flight.
pub async fn reconcile_stale_app_update_jobs(
    db: &Db,
    current_version: &str,
) -> Result<Vec<AppUpdateJob>, String> {
    reconcile_app_update_jobs_filtered(db, current_version, true).await
}

async fn reconcile_app_update_jobs_filtered(
    db: &Db,
    current_version: &str,
    only_stale: bool,
) -> Result<Vec<AppUpdateJob>, String> {
    let active = list_active_app_update_jobs(db).await?;
    let instance = current_process_instance();
    let now = Utc::now().to_rfc3339();
    let mut reconciled = Vec::new();

    for job in active {
        if only_stale && job.process_instance == instance {
            continue;
        }
        if let Some(updated) = finalize_reconcile_job(db, job, current_version, &now).await? {
            reconciled.push(updated);
        }
    }

    Ok(reconciled)
}

/// Reconciles a single `restarting` job if the process that started it is still
/// alive after the relaunch grace period (i.e. the app never actually exited or
/// restarted). Returns the updated job when reconciliation ran.
pub async fn reconcile_restarting_app_update_job(
    db: &Db,
    job_id: &str,
    current_version: &str,
) -> Result<Option<AppUpdateJob>, String> {
    let Some((job, _)) = get_app_update_job(db, Some(job_id)).await? else {
        return Ok(None);
    };
    if job.status != APP_UPDATE_STATUS_RESTARTING
        || job.process_instance != current_process_instance()
    {
        return Ok(None);
    }
    let now = Utc::now().to_rfc3339();
    finalize_reconcile_job(db, job, current_version, &now).await
}

async fn finalize_reconcile_job(
    db: &Db,
    job: AppUpdateJob,
    current_version: &str,
    now: &str,
) -> Result<Option<AppUpdateJob>, String> {
    let current_norm = normalize_version(current_version);
    let target_norm = normalize_version(&job.target_version);
    let old_norm = normalize_version(&job.current_version);

    if current_norm == target_norm && current_norm != old_norm {
        update_app_update_job(
            db,
            &job.id,
            APP_UPDATE_STATUS_COMPLETED,
            None,
            Some(APP_UPDATE_RELAUNCH_VERIFIED),
            Some(current_version),
            Some(now),
        )
        .await?;
        let message = format!(
            "Update verified after relaunch: v{} → v{} (now running v{})",
            job.current_version, job.target_version, current_version
        );
        append_app_update_job_log(db, &job.id, "completed", "info", Some(100), &message).await?;
    } else if current_norm == old_norm {
        let message = if job.status == APP_UPDATE_STATUS_WAITING_FOR_IDLE {
            format!(
                "App restarted while waiting for idle before the update was installed (still running v{}). Re-run app_install_update_and_restart.",
                current_version
            )
        } else if job.status == APP_UPDATE_STATUS_RESTARTING {
            format!(
                "Restart was requested for v{} but the app is still running v{}; the installer may have failed to launch or been cancelled. Check the update log and retry app_install_update_and_restart.",
                job.target_version, current_version
            )
        } else {
            format!(
                "App restarted but is still running v{} (update to v{} was requested); the installer may have failed or been cancelled. Check the update log and retry app_install_update_and_restart.",
                current_version, job.target_version
            )
        };
        update_app_update_job(
            db,
            &job.id,
            APP_UPDATE_STATUS_INTERRUPTED,
            Some(&message),
            Some(APP_UPDATE_RELAUNCH_VERSION_UNCHANGED),
            None,
            Some(now),
        )
        .await?;
        append_app_update_job_log(db, &job.id, "error", "error", None, &message).await?;
    } else {
        let message = format!(
            "App relaunched with unexpected version v{}; the update job targeted v{} from v{}.",
            current_version, job.target_version, job.current_version
        );
        update_app_update_job(
            db,
            &job.id,
            APP_UPDATE_STATUS_INTERRUPTED,
            Some(&message),
            Some(APP_UPDATE_RELAUNCH_UNEXPECTED_VERSION),
            None,
            Some(now),
        )
        .await?;
        append_app_update_job_log(db, &job.id, "error", "error", None, &message).await?;
    }

    Ok(get_app_update_job(db, Some(&job.id))
        .await?
        .map(|(updated, _)| updated))
}

/// Convenience helper used by tests and hosts to build default timeouts.
pub fn default_apply_timeout() -> Duration {
    Duration::from_millis(APP_UPDATE_APPLY_TIMEOUT_MS)
}
