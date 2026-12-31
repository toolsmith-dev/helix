use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, oneshot};

use super::workspace::WorkspaceContext;
use super::AppControlError;
use crate::db::Db;
use crate::events::EventSink;
use crate::self_update::{
    append_app_update_job_log, find_in_progress_app_update_job, get_app_update_job,
    insert_app_update_job, list_app_update_job_logs, normalize_version,
    reconcile_restarting_app_update_job, reconcile_stale_app_update_jobs, update_app_update_job,
    AppUpdateJob, AppUpdateJobLogEntry, NewAppUpdateJob, NoopEventSink, SelfUpdateProvider,
    ServerUpdateInfo, UpdateApplyContext, UpdateProgressObserver, APP_UPDATE_MAX_IDLE_WAIT_MS,
    APP_UPDATE_RELAUNCH_NOT_REQUIRED, APP_UPDATE_RELAUNCH_REQUESTED, APP_UPDATE_STATUS_COMPLETED,
    APP_UPDATE_STATUS_FAILED, APP_UPDATE_STATUS_RESTARTING, APP_UPDATE_STATUS_RUNNING,
    APP_UPDATE_STATUS_WAITING_FOR_IDLE,
};
use crate::service::{self, AcpSessionManager};
use crate::workstream_governor::QueuedWorkstreamSummary;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionRef {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTeamworkRunRef {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveQueuedTaskRef {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub teamwork_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActiveWorkSnapshot {
    pub running_sessions: Vec<ActiveSessionRef>,
    pub teamwork_runs: Vec<ActiveTeamworkRunRef>,
    pub queued_tasks: Vec<ActiveQueuedTaskRef>,
    pub queued_workstreams: Vec<QueuedWorkstreamSummary>,
    pub pending_permission_session_ids: Vec<String>,
}

impl ActiveWorkSnapshot {
    pub fn has_active_work(&self) -> bool {
        !self.running_sessions.is_empty()
            || !self.teamwork_runs.is_empty()
            || !self.queued_tasks.is_empty()
            || !self.queued_workstreams.is_empty()
            || !self.pending_permission_session_ids.is_empty()
    }

    pub fn summary(&self) -> String {
        format!(
            "{} running session(s), {} active Teamwork run(s), {} running task(s), {} queued workstream(s), {} pending permission session(s)",
            self.running_sessions.len(),
            self.teamwork_runs.len(),
            self.queued_tasks.len(),
            self.queued_workstreams.len(),
            self.pending_permission_session_ids.len()
        )
    }
}

fn unsupported_self_update() -> AppControlError {
    AppControlError::from_code(
        "SELF_UPDATE_UNSUPPORTED",
        "Self-update is not supported in this Helix build or on this host. Packaged desktop builds and managed helix-server instances with self-update enabled can install updates; development builds cannot.",
    )
}

fn opt_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn opt_bool_val(args: &Map<String, Value>, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

pub async fn collect_active_work(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<ActiveWorkSnapshot, AppControlError> {
    let active = service::list_active_sessions(db, acp_manager)
        .await
        .map_err(AppControlError::action_failed)?;

    let mut running_sessions = Vec::new();
    for sid in &active.prompt_session_ids {
        let row: Option<(String, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT title, session_kind, parent_session_id, project_id FROM sessions WHERE id = ?",
        )
        .bind(sid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
        let (title, session_kind, parent_session_id, project_id) = match row {
            Some((title, kind, parent, project)) => (Some(title), kind, parent, project),
            None => (None, None, None, None),
        };
        running_sessions.push(ActiveSessionRef {
            id: sid.clone(),
            title,
            session_kind,
            parent_session_id,
            project_id,
        });
    }

    let teamwork_rows: Vec<(String, Option<String>, String, String)> = sqlx::query_as(
        "SELECT id, session_id, status, goal_prompt FROM teamwork_runs
         WHERE status IN ('planning', 'running', 'synthesizing', 'paused')
         ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| AppControlError::action_failed(e.to_string()))?;
    let teamwork_runs = teamwork_rows
        .into_iter()
        .map(|(id, session_id, status, goal_prompt)| {
            let trimmed = goal_prompt.trim();
            let title = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.chars().take(160).collect::<String>())
            };
            ActiveTeamworkRunRef {
                id,
                session_id,
                status,
                title,
            }
        })
        .collect();

    let task_rows: Vec<(
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT id, project_id, title, status, session_id, teamwork_run_id
         FROM queued_tasks WHERE status = 'running' ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| AppControlError::action_failed(e.to_string()))?;
    let queued_tasks = task_rows
        .into_iter()
        .map(
            |(id, project_id, title, status, session_id, teamwork_run_id)| ActiveQueuedTaskRef {
                id,
                project_id,
                title,
                status,
                session_id,
                teamwork_run_id,
            },
        )
        .collect();

    let queued_workstreams = acp_manager.workstream_governor.list_queued();

    let mut pending_permission_session_ids = active.pending_permission_session_ids;
    pending_permission_session_ids.sort();

    Ok(ActiveWorkSnapshot {
        running_sessions,
        teamwork_runs,
        queued_tasks,
        queued_workstreams,
        pending_permission_session_ids,
    })
}

pub async fn handle_check_for_update(
    ctx: &WorkspaceContext<'_>,
    _args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let provider = ctx
        .app_control
        .update_provider()
        .await
        .ok_or_else(unsupported_self_update)?;
    let info = provider
        .check()
        .await
        .map_err(|e| AppControlError::from_code("UPDATE_CHECK_FAILED", format!("Failed to check for updates: {e}")))?;
    let target = info
        .target
        .clone()
        .unwrap_or_else(|| provider.target_kind().to_string());
    Ok(json!({
        "currentVersion": info.current_version,
        "latestVersion": info.latest_version,
        "updateAvailable": info.update_available,
        "selfUpdateSupported": info.self_update_supported,
        "target": target,
        "platform": info.platform,
        "installerMechanism": provider.installer_mechanism(),
        "releaseNotes": info.notes,
        "releaseDate": info.pub_date,
    }))
}

pub async fn handle_get_update_job(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let job_id = opt_str(args, "jobId")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let include_log = opt_bool_val(args, "includeLog").unwrap_or(true);

    let provider_current = match ctx.app_control.update_provider().await {
        Some(provider) => provider.current_version(),
        None => None,
    };
    if let Some(current) = provider_current.as_deref() {
        let _ = reconcile_stale_app_update_jobs(ctx.db, current).await;
    }

    match get_app_update_job(ctx.db, job_id)
        .await
        .map_err(AppControlError::action_failed)?
    {
        None => {
            if let Some(requested) = job_id {
                Err(AppControlError::not_found(format!(
                    "Update job '{}' was not found.",
                    requested
                )))
            } else {
                Ok(json!({
                    "found": false,
                    "job": null,
                    "log": [],
                    "currentVersion": provider_current,
                }))
            }
        }
        Some((job, logs)) => {
            let log = if include_log { logs } else { Vec::new() };
            Ok(json!({
                "found": true,
                "job": job,
                "log": log,
                "currentVersion": provider_current,
            }))
        }
    }
}

pub async fn handle_install_update_and_restart(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let confirm = opt_bool_val(args, "confirm").unwrap_or(false);
    let force = opt_bool_val(args, "force").unwrap_or(false);
    let wait_for_idle = opt_bool_val(args, "waitForIdle").unwrap_or(false);
    let requested_version = opt_str(args, "version")
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let provider = ctx
        .app_control
        .update_provider()
        .await
        .ok_or_else(unsupported_self_update)?;

    if let Some(current) = provider.current_version() {
        let _ = reconcile_stale_app_update_jobs(ctx.db, &current).await;
    }

    let info = provider
        .check()
        .await
        .map_err(|e| AppControlError::from_code("UPDATE_CHECK_FAILED", format!("Failed to check for updates: {e}")))?;
    let target = info
        .target
        .clone()
        .unwrap_or_else(|| provider.target_kind().to_string());
    let mechanism = provider.installer_mechanism();

    if !info.self_update_supported {
        return Err(AppControlError::from_code(
            "SELF_UPDATE_UNSUPPORTED",
            format!(
                "Self-update is not supported on this build or host (target={}, currentVersion={}). Development builds and hosts with self-update disabled cannot install updates.",
                target, info.current_version
            ),
        ));
    }

    if let Some(requested) = requested_version {
        if normalize_version(requested) != normalize_version(&info.latest_version) {
            let reason = if info.update_available {
                format!(
                    "Requested version '{}' does not match the available update '{}' (current v{}).",
                    requested, info.latest_version, info.current_version
                )
            } else {
                format!(
                    "No update is available: current version v{} is already latest, but version '{}' was requested.",
                    info.current_version, requested
                )
            };
            return Err(AppControlError::from_code("VERSION_MISMATCH", reason));
        }
    }

    let active_work = collect_active_work(ctx.db, &ctx.acp_manager).await?;
    let has_active_work = active_work.has_active_work();

    if !info.update_available {
        if !confirm {
            let log = vec![json!({
                "stage": "plan",
                "level": "info",
                "percent": null,
                "message": format!(
                    "Dry run: Helix is already up to date (v{}).",
                    info.current_version
                ),
            })];
            return Ok(json!({
                "dryRun": true,
                "confirmed": false,
                "status": "up_to_date",
                "updateAvailable": false,
                "selfUpdateSupported": true,
                "currentVersion": info.current_version,
                "previousVersion": info.current_version,
                "latestVersion": info.latest_version,
                "targetVersion": info.latest_version,
                "newVersion": null,
                "target": target,
                "platform": info.platform,
                "installerMechanism": mechanism,
                "releaseNotes": info.notes,
                "releaseDate": info.pub_date,
                "requiresConfirmation": true,
                "activeWork": active_work,
                "wouldBlock": false,
                "job": null,
                "log": log,
            }));
        }
        return Err(AppControlError::from_code(
            "ALREADY_UP_TO_DATE",
            format!("Helix is already up to date (v{}).", info.current_version),
        ));
    }

    let warning = if has_active_work {
        Some(format!(
            "Active work would be interrupted: {}. Pass force:true to proceed anyway (with confirm:true) or waitForIdle:true to wait for active work to finish.",
            active_work.summary()
        ))
    } else {
        None
    };
    let would_block = has_active_work && !force && !wait_for_idle;

    if !confirm {
        let mut log = vec![json!({
            "stage": "plan",
            "level": "info",
            "percent": null,
            "message": format!(
                "Dry run: would update v{} → v{} (target={}, mechanism={}).",
                info.current_version, info.latest_version, target, mechanism
            ),
        })];
        if has_active_work {
            log.push(json!({
                "stage": "plan",
                "level": "warning",
                "percent": null,
                "message": warning.clone().unwrap_or_default(),
            }));
        } else {
            log.push(json!({
                "stage": "plan",
                "level": "info",
                "percent": null,
                "message": "No active work would be interrupted.",
            }));
        }
        return Ok(json!({
            "dryRun": true,
            "confirmed": false,
            "status": "dry_run",
            "updateAvailable": true,
            "selfUpdateSupported": true,
            "currentVersion": info.current_version,
            "previousVersion": info.current_version,
            "latestVersion": info.latest_version,
            "targetVersion": info.latest_version,
            "newVersion": null,
            "target": target,
            "platform": info.platform,
            "installerMechanism": mechanism,
            "releaseNotes": info.notes,
            "releaseDate": info.pub_date,
            "requiresConfirmation": true,
            "job": null,
            "plan": {
                "target": target,
                "platform": info.platform,
                "installerMechanism": mechanism,
                "runningVersion": info.current_version,
                "targetVersion": info.latest_version,
                "releaseNotes": info.notes,
                "releaseDate": info.pub_date,
                "activeWork": active_work,
                "wouldInterruptActiveWork": has_active_work,
                "requiresForce": has_active_work,
                "canWaitForIdle": true,
                "wouldBlock": would_block,
                "warning": warning,
            },
            "activeWork": active_work,
            "wouldBlock": would_block,
            "log": log,
        }));
    }

    if let Some(active_job) = find_in_progress_app_update_job(ctx.db)
        .await
        .map_err(AppControlError::action_failed)?
    {
        return Err(AppControlError::from_code(
            "UPDATE_IN_PROGRESS",
            format!(
                "An update job is already {} (jobId={}). Query it with app_get_update_job before starting another.",
                active_job.status, active_job.id
            ),
        )
        .with_details(json!({ "jobId": active_job.id, "status": active_job.status })));
    }

    if would_block {
        return Err(AppControlError::from_code(
            "ACTIVE_WORK",
            format!(
                "Active work would be interrupted by installing the update: {}. Pass force:true to proceed anyway or waitForIdle:true to wait until active work finishes.",
                active_work.summary()
            ),
        )
        .with_details(json!({ "activeWork": active_work })));
    }

    let plan = json!({
        "target": target,
        "platform": info.platform,
        "installerMechanism": mechanism,
        "runningVersion": info.current_version,
        "targetVersion": info.latest_version,
        "releaseNotes": info.notes,
        "releaseDate": info.pub_date,
        "activeWork": active_work,
        "force": force,
        "waitForIdle": wait_for_idle,
    });
    let waiting = wait_for_idle && has_active_work;
    let initial_status = if waiting {
        APP_UPDATE_STATUS_WAITING_FOR_IDLE
    } else {
        APP_UPDATE_STATUS_RUNNING
    };
    let job = insert_app_update_job(
        ctx.db,
        NewAppUpdateJob {
            target: &target,
            mechanism: &mechanism,
            current_version: &info.current_version,
            target_version: &info.latest_version,
            status: initial_status,
            force,
            wait_for_idle,
            requested_by_session_id: ctx.calling_session_id,
            plan: &plan,
        },
    )
    .await
    .map_err(AppControlError::action_failed)?;

    let confirm_message = format!(
        "Confirmed update v{} → v{} (target={}, mechanism={}).",
        info.current_version, info.latest_version, target, mechanism
    );
    let _ = append_app_update_job_log(
        ctx.db,
        &job.id,
        "plan",
        "info",
        None,
        &confirm_message,
    )
    .await;
    if has_active_work && force {
        let message = format!(
            "Proceeding despite active work (force=true): {}",
            active_work.summary()
        );
        let _ = append_app_update_job_log(ctx.db, &job.id, "plan", "warning", None, &message).await;
    }

    if waiting {
        let message = format!(
            "Active work in progress ({}); waiting for it to finish before installing. Poll app_get_update_job for status.",
            active_work.summary()
        );
        let _ = append_app_update_job_log(
            ctx.db,
            &job.id,
            "waiting_for_idle",
            "info",
            None,
            &message,
        )
        .await;
        spawn_update_idle_waiter(
            ctx.db.clone(),
            ctx.acp_manager.clone(),
            provider,
            job.id.clone(),
            info,
            ctx.sink.cloned(),
            ctx.app_control.update_idle_poll_interval(),
            ctx.app_control.update_apply_timeout(),
            ctx.app_control.update_restart_verify_grace(),
        );
        let (job, logs) = get_app_update_job(ctx.db, Some(&job.id))
            .await
            .map_err(AppControlError::action_failed)?
            .ok_or_else(|| AppControlError::internal("Update job disappeared after insert."))?;
        return Ok(install_response(
            &job,
            &logs,
            Some("Update queued; waiting for active work to finish before installing."),
        ));
    }

    let (job, logs) = run_update_job(
        ctx.db,
        Arc::clone(&provider),
        &job.id,
        &info,
        ctx.sink.cloned(),
        ctx.app_control.update_apply_timeout(),
    )
    .await?;
    if job.status == APP_UPDATE_STATUS_RESTARTING {
        spawn_restart_watchdog(
            ctx.db.clone(),
            provider,
            job.id.clone(),
            ctx.app_control.update_restart_verify_grace(),
        );
    }
    Ok(install_response(&job, &logs, None))
}

fn install_response(job: &AppUpdateJob, logs: &[AppUpdateJobLogEntry], note: Option<&str>) -> Value {
    let mut response = json!({
        "dryRun": false,
        "confirmed": true,
        "jobId": job.id,
        "status": job.status,
        "updateAvailable": true,
        "selfUpdateSupported": true,
        "target": job.target,
        "mechanism": job.mechanism,
        "currentVersion": job.current_version,
        "previousVersion": job.previous_version.clone().unwrap_or_else(|| job.current_version.clone()),
        "latestVersion": job.target_version,
        "targetVersion": job.target_version,
        "newVersion": job.new_version,
        "relaunchOutcome": job.relaunch_outcome,
        "error": job.error,
        "plan": job.plan,
        "job": job,
        "log": logs,
    });
    if let Some(note) = note {
        response["message"] = json!(note);
    }
    response
}

enum JobLogMsg {
    Progress(Value),
    Entry {
        stage: String,
        level: String,
        percent: Option<i64>,
        message: String,
        done: oneshot::Sender<()>,
    },
    Flush(oneshot::Sender<()>),
}

/// Sends a log entry through the serialized writer task and waits until it is
/// persisted, so entries never race on `seq` assignment.
async fn send_job_log(
    tx: &mpsc::UnboundedSender<JobLogMsg>,
    stage: &str,
    level: &str,
    percent: Option<i64>,
    message: &str,
) {
    let (done_tx, done_rx) = oneshot::channel();
    if tx
        .send(JobLogMsg::Entry {
            stage: stage.to_string(),
            level: level.to_string(),
            percent,
            message: message.to_string(),
            done: done_tx,
        })
        .is_ok()
    {
        let _ = done_rx.await;
    }
}

async fn flush_job_log_writer(tx: &mpsc::UnboundedSender<JobLogMsg>) {
    let (done_tx, done_rx) = oneshot::channel();
    if tx.send(JobLogMsg::Flush(done_tx)).is_ok() {
        let _ = done_rx.await;
    }
}

async fn failed_update_error(db: &Db, job_id: &str, code: &str, message: String) -> AppControlError {
    let mut err = AppControlError::from_code(code, message);
    match get_app_update_job(db, Some(job_id)).await {
        Ok(Some((job, logs))) => {
            err = err.with_details(json!({
                "jobId": job_id,
                "job": job,
                "log": logs,
            }));
        }
        _ => {
            err = err.with_details(json!({ "jobId": job_id }));
        }
    }
    err
}

async fn run_update_job(
    db: &Db,
    provider: Arc<dyn SelfUpdateProvider>,
    job_id: &str,
    info: &ServerUpdateInfo,
    sink: Option<Arc<dyn EventSink>>,
    apply_timeout: Duration,
) -> Result<(AppUpdateJob, Vec<AppUpdateJobLogEntry>), AppControlError> {
    update_app_update_job(
        db,
        job_id,
        APP_UPDATE_STATUS_RUNNING,
        None,
        None,
        None,
        None,
    )
    .await
    .map_err(AppControlError::action_failed)?;
    let start_message = format!(
        "Starting update install: v{} → v{}...",
        info.current_version, info.latest_version
    );
    let _ = append_app_update_job_log(
        db,
        job_id,
        "running",
        "info",
        None,
        &start_message,
    )
    .await;

    let (tx, mut rx) = mpsc::unbounded_channel::<JobLogMsg>();
    let writer_db = db.clone();
    let writer_job_id = job_id.to_string();
    // Writer stays alive until every sender (including a provider's deferred
    // Windows install task) is dropped, so late error events are still logged.
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            match msg {
                JobLogMsg::Progress(payload) => {
                    let stage = payload
                        .get("stage")
                        .and_then(Value::as_str)
                        .unwrap_or("progress");
                    let percent = payload.get("percent").and_then(Value::as_i64);
                    let message = payload
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let level = if stage == "error" { "error" } else { "info" };
                    let _ = append_app_update_job_log(
                        &writer_db,
                        &writer_job_id,
                        stage,
                        level,
                        percent,
                        message,
                    )
                    .await;
                }
                JobLogMsg::Entry {
                    stage,
                    level,
                    percent,
                    message,
                    done,
                } => {
                    let _ = append_app_update_job_log(
                        &writer_db,
                        &writer_job_id,
                        &stage,
                        &level,
                        percent,
                        &message,
                    )
                    .await;
                    let _ = done.send(());
                }
                JobLogMsg::Flush(done) => {
                    let _ = done.send(());
                }
            }
        }
    });

    let observer_tx = tx.clone();
    let observer: UpdateProgressObserver = Arc::new(move |payload: &Value| {
        let _ = observer_tx.send(JobLogMsg::Progress(payload.clone()));
    });
    let event_sink: Arc<dyn EventSink> = sink.unwrap_or_else(|| Arc::new(NoopEventSink));
    let in_flight = Arc::new(AtomicBool::new(false));
    let ctx = UpdateApplyContext::new(event_sink, in_flight).with_progress_observer(observer);

    let apply_result = match tokio::time::timeout(apply_timeout, provider.apply(ctx.clone())).await {
        Ok(result) => result,
        Err(_) => Err(format!(
            "Update timed out after {}s; the download or installer did not complete.",
            apply_timeout.as_secs()
        )),
    };
    if apply_result.is_err() {
        ctx.mark_restart_aborted();
    }
    drop(ctx);
    flush_job_log_writer(&tx).await;

    match apply_result {
        Err(err) => {
            let now = Utc::now().to_rfc3339();
            send_job_log(&tx, "error", "error", None, &err).await;
            drop(tx);
            update_app_update_job(
                db,
                job_id,
                APP_UPDATE_STATUS_FAILED,
                Some(&err),
                None,
                None,
                Some(&now),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Err(failed_update_error(
                db,
                job_id,
                "UPDATE_FAILED",
                format!("Update failed: {err}"),
            )
            .await)
        }
        Ok(result) => {
            if !result.updated {
                let msg = result
                    .message
                    .unwrap_or_else(|| "Update did not apply.".to_string());
                let now = Utc::now().to_rfc3339();
                send_job_log(&tx, "error", "error", None, &msg).await;
                drop(tx);
                update_app_update_job(
                    db,
                    job_id,
                    APP_UPDATE_STATUS_FAILED,
                    Some(&msg),
                    None,
                    None,
                    Some(&now),
                )
                .await
                .map_err(AppControlError::action_failed)?;
                return Err(failed_update_error(
                    db,
                    job_id,
                    "UPDATE_NOT_APPLIED",
                    msg,
                )
                .await);
            }

            if result.restarting {
                let message = format!(
                    "Update installed: v{} → v{}. Restart requested; relaunch will be verified against the running version after restart.",
                    info.current_version, result.version
                );
                send_job_log(&tx, "restarting", "info", Some(100), &message).await;
                drop(tx);
                update_app_update_job(
                    db,
                    job_id,
                    APP_UPDATE_STATUS_RESTARTING,
                    None,
                    Some(APP_UPDATE_RELAUNCH_REQUESTED),
                    Some(&result.version),
                    None,
                )
                .await
                .map_err(AppControlError::action_failed)?;
            } else {
                let now = Utc::now().to_rfc3339();
                let message = format!(
                    "Update installed: v{} → v{} (no restart required).",
                    info.current_version, result.version
                );
                send_job_log(&tx, "completed", "info", Some(100), &message).await;
                drop(tx);
                update_app_update_job(
                    db,
                    job_id,
                    APP_UPDATE_STATUS_COMPLETED,
                    None,
                    Some(APP_UPDATE_RELAUNCH_NOT_REQUIRED),
                    Some(&result.version),
                    Some(&now),
                )
                .await
                .map_err(AppControlError::action_failed)?;
            }

            let (job, logs) = get_app_update_job(db, Some(job_id))
                .await
                .map_err(AppControlError::action_failed)?
                .ok_or_else(|| AppControlError::internal("Update job disappeared after apply."))?;
            Ok((job, logs))
        }
    }
}

fn spawn_restart_watchdog(
    db: Db,
    provider: Arc<dyn SelfUpdateProvider>,
    job_id: String,
    grace: Duration,
) {
    tokio::spawn(async move {
        tokio::time::sleep(grace).await;
        if let Some(current) = provider.current_version() {
            let _ = reconcile_restarting_app_update_job(&db, &job_id, &current).await;
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn spawn_update_idle_waiter(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    provider: Arc<dyn SelfUpdateProvider>,
    job_id: String,
    info: ServerUpdateInfo,
    sink: Option<Arc<dyn EventSink>>,
    poll_interval: Duration,
    apply_timeout: Duration,
    verify_grace: Duration,
) {
    tokio::spawn(async move {
        let started = tokio::time::Instant::now();
        loop {
            tokio::time::sleep(poll_interval).await;
            let row: Option<(String,)> =
                sqlx::query_as("SELECT status FROM app_update_jobs WHERE id = ?")
                    .bind(&job_id)
                    .fetch_optional(&db)
                    .await
                    .ok()
                    .flatten();
            if row.map(|(status,)| status).as_deref() != Some(APP_UPDATE_STATUS_WAITING_FOR_IDLE) {
                return;
            }
            let active = match collect_active_work(&db, &acp_manager).await {
                Ok(snapshot) => snapshot,
                Err(_) => continue,
            };
            if active.has_active_work() {
                if started.elapsed().as_millis() as u64 >= APP_UPDATE_MAX_IDLE_WAIT_MS {
                    let now = Utc::now().to_rfc3339();
                    let message = format!(
                        "Timed out waiting for active work to finish before installing update (still active: {}).",
                        active.summary()
                    );
                    let _ = append_app_update_job_log(&db, &job_id, "error", "error", None, &message).await;
                    let _ = update_app_update_job(
                        &db,
                        &job_id,
                        APP_UPDATE_STATUS_FAILED,
                        Some(&message),
                        None,
                        None,
                        Some(&now),
                    )
                    .await;
                    return;
                }
                continue;
            }
            if let Ok((job, _)) = run_update_job(
                &db,
                Arc::clone(&provider),
                &job_id,
                &info,
                sink,
                apply_timeout,
            )
            .await
            {
                if job.status == APP_UPDATE_STATUS_RESTARTING {
                    spawn_restart_watchdog(db.clone(), provider, job_id.clone(), verify_grace);
                }
            }
            return;
        }
    });
}

/// Lists logs for a job (used by tests and diagnostics).
pub async fn get_update_job_log(
    db: &Db,
    job_id: &str,
) -> Result<Vec<AppUpdateJobLogEntry>, AppControlError> {
    list_app_update_job_logs(db, job_id)
        .await
        .map_err(AppControlError::action_failed)
}
