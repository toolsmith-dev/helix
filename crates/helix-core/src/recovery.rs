use std::collections::HashSet;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as};

use crate::captain::{
    emit_captain_child_event, persist_pending_captain_event, resolve_captain_child_meta,
    CaptainChildEventKind, CaptainChildEventPayload, CaptainPendingChildEvent,
};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::Session;
use crate::service::{self, AcpSessionManager};
use crate::workstream_governor::{
    QueueReason, QueuedWorkstreamEntry, QueuedWorkstreamPayload, SubmitWorkstreamOutcome,
    WorkstreamLaunchRequest,
};

pub const SESSION_COMPLETION_STATE_RUNNING: &str = "running";
pub const SESSION_COMPLETION_STATE_INTERRUPTED: &str = "interrupted";
pub const DEFAULT_INTERRUPTED_ERROR: &str = "Interrupted by app restart or crash";
pub const MAX_AUTO_RESUME_INTERRUPTION_COUNT: i64 = 2;
pub const EVENT_INTERRUPTED_SESSIONS_UPDATED: &str = "interrupted-sessions-updated";

pub const CONTINUATION_NUDGE_PROMPT: &str = "Your previous turn was interrupted by an app restart. Inspect `git status`, recent edits, and partial outputs before continuing from where you left off.";

/// Resolve the `sessionIds` / `all` selection sent by RPC and Tauri callers.
///
/// `Some(ids)` selects those sessions (the array must contain at least one non-empty ID),
/// and `all: true` selects every interrupted session. Missing/ambiguous input is rejected
/// so a malformed client sending `sessionIds: null` (or omitting it) can never implicitly
/// resume or dismiss every interrupted session.
pub fn resolve_interrupted_session_selection(
    session_ids: Option<Vec<String>>,
    all: bool,
) -> Result<Option<Vec<String>>, String> {
    match (session_ids, all) {
        (Some(ids), false) => {
            if ids.iter().all(|s| s.trim().is_empty()) {
                return Err(
                    "sessionIds must contain at least one non-empty session ID".to_string(),
                );
            }
            Ok(Some(ids))
        }
        (None, true) => Ok(None),
        (Some(_), true) => Err("Provide either sessionIds or all: true, not both".to_string()),
        (None, false) => Err("Provide a non-empty sessionIds array or all: true".to_string()),
    }
}

async fn clear_pending_interrupted_events_for_session(
    db: &Db,
    session_id: &str,
) -> Result<(), String> {
    let now = Utc::now();
    sqlx::query(
        "UPDATE captain_pending_events
         SET status = 'cleared', acknowledged_at = ?
         WHERE child_session_id = ? AND event_kind = ? AND status IN ('pending', 'delivering')",
    )
    .bind(now)
    .bind(session_id)
    .bind(CaptainChildEventKind::Interrupted.as_str())
    .execute(db)
    .await
    .map_err(|e| {
        format!(
            "Failed to clear pending interrupted Captain events for {}: {}",
            session_id, e
        )
    })?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InterruptedSessionInfo {
    pub session_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub parent_session_id: Option<String>,
    pub session_kind: String,
    pub worktree_branch: Option<String>,
    pub completion_error: Option<String>,
    pub interrupted_turn_count: i64,
    pub last_interrupted_at: Option<String>,
    pub updated_at: String,
    pub crash_loop_blocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileInterruptedSessionsResult {
    pub reconciled_count: usize,
    pub interrupted_session_ids: Vec<String>,
    pub captain_events_enqueued: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeInterruptedSessionItem {
    pub session_id: String,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeInterruptedSessionsResult {
    pub resumed_count: usize,
    pub queued_count: usize,
    pub skipped_count: usize,
    pub items: Vec<ResumeInterruptedSessionItem>,
}

fn emit_interrupted_sessions_updated(sink: Option<&Arc<dyn EventSink>>, reason: &str) {
    if let Some(s) = sink {
        s.emit(
            EVENT_INTERRUPTED_SESSIONS_UPDATED,
            json!({
                "reason": reason,
                "timestamp": Utc::now().to_rfc3339(),
            }),
        );
    }
    crate::app_control::workspace::emit_app_control_changed(sink, "sessions");
}

#[derive(Debug, sqlx::FromRow)]
struct InterruptedSessionRow {
    id: String,
    title: String,
    project_id: Option<String>,
    project_name: Option<String>,
    parent_session_id: Option<String>,
    session_kind: String,
    worktree_branch: Option<String>,
    completion_error: Option<String>,
    interrupted_turn_count: i64,
    last_interrupted_at: Option<DateTime<Utc>>,
    updated_at: DateTime<Utc>,
}

/// Reconcile any sessions left in-flight (`completion_state = 'running'` or
/// `active_turn_started_at IS NOT NULL`) when Helix exited or crashed.
///
/// Marks them `completion_state = 'interrupted'`, increments their crash-loop counter
/// (`interrupted_turn_count`), clears `active_turn_started_at`, and persists a durable
/// `CaptainChildEventKind::Interrupted` notification for any parent Captain session.
pub async fn reconcile_interrupted_sessions(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
) -> Result<ReconcileInterruptedSessionsResult, String> {
    // Clean up any stale `active_turn_started_at` on sessions that already recorded a
    // terminal outcome (e.g. explicitly cancelled or completed).
    let _ = query(
        "UPDATE sessions
         SET active_turn_started_at = NULL
         WHERE active_turn_started_at IS NOT NULL
           AND completion_state IN ('completed', 'failed', 'cancelled', 'credits_exceeded', 'quota_exceeded', 'interrupted')",
    )
    .execute(db)
    .await;

    let in_flight: Vec<Session> = query_as::<_, Session>(
        "SELECT * FROM sessions
         WHERE completion_state = 'running' OR active_turn_started_at IS NOT NULL
         ORDER BY updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| format!("Failed to query in-flight sessions: {}", e))?;

    if in_flight.is_empty() {
        return Ok(ReconcileInterruptedSessionsResult {
            reconciled_count: 0,
            interrupted_session_ids: Vec::new(),
            captain_events_enqueued: 0,
        });
    }

    let now = Utc::now();
    let now_rfc3339 = now.to_rfc3339();
    let mut interrupted_session_ids = Vec::with_capacity(in_flight.len());
    let mut captain_events_enqueued = 0usize;

    for session in in_flight {
        let next_count = session.interrupted_turn_count.saturating_add(1);
        query(
            "UPDATE sessions
             SET completion_state = ?,
                 completion_error = ?,
                 failure_category = 'interrupted',
                 active_turn_started_at = NULL,
                 interrupted_turn_count = ?,
                 last_interrupted_at = ?,
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(SESSION_COMPLETION_STATE_INTERRUPTED)
        .bind(DEFAULT_INTERRUPTED_ERROR)
        .bind(next_count)
        .bind(now)
        .bind(now)
        .bind(&session.id)
        .execute(db)
        .await
        .map_err(|e| format!("Failed to mark session {} interrupted: {}", session.id, e))?;

        interrupted_session_ids.push(session.id.clone());

        if let Some(meta) = resolve_captain_child_meta(db, &session.id).await {
            let summary = format!(
                "{} (interruption #{})",
                DEFAULT_INTERRUPTED_ERROR, next_count
            );
            let event = CaptainPendingChildEvent {
                captain_session_id: meta.captain_session_id.clone(),
                child_session_id: meta.child_session_id.clone(),
                child_title: meta.child_title.clone(),
                project_id: meta.project_id.clone(),
                project_name: meta.project_name.clone(),
                worktree_branch: meta.worktree_branch.clone(),
                event_kind: CaptainChildEventKind::Interrupted,
                summary: Some(summary.clone()),
                timestamp: now_rfc3339.clone(),
                requeue_on_loop_guard: false,
            };
            if persist_pending_captain_event(db, &event).await.is_ok() {
                captain_events_enqueued += 1;
            }
            emit_captain_child_event(
                sink,
                CaptainChildEventPayload {
                    captain_session_id: meta.captain_session_id,
                    child_session_id: meta.child_session_id,
                    child_title: meta.child_title,
                    project_id: meta.project_id,
                    project_name: meta.project_name,
                    worktree_branch: meta.worktree_branch,
                    event_kind: CaptainChildEventKind::Interrupted
                        .ui_event_kind()
                        .to_string(),
                    summary: Some(summary),
                    timestamp: now_rfc3339.clone(),
                },
            );
        }
    }

    emit_interrupted_sessions_updated(sink, "reconciled");

    Ok(ReconcileInterruptedSessionsResult {
        reconciled_count: interrupted_session_ids.len(),
        interrupted_session_ids,
        captain_events_enqueued,
    })
}

/// List all sessions currently marked `completion_state = 'interrupted'`.
///
/// Includes sessions whose resume was accepted but is still queued in the workstream
/// governor. Runtime callers (RPC/Tauri/banner) should prefer
/// [`list_interrupted_sessions_for_runtime`], which hides queued-for-resume sessions.
pub async fn list_interrupted_sessions(db: &Db) -> Result<Vec<InterruptedSessionInfo>, String> {
    list_interrupted_sessions_for_runtime(db, None).await
}

/// List interrupted sessions after excluding any session whose continuation nudge is
/// currently queued in the in-memory `LocalWorkstreamGovernor` (e.g. queued because all
/// local workstream slots are busy). Those sessions already had their resume accepted and
/// must not keep showing as pending-interrupted in the recovery banner.
pub async fn list_interrupted_sessions_for_runtime(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> Result<Vec<InterruptedSessionInfo>, String> {
    let rows = query_as::<_, InterruptedSessionRow>(
        "SELECT s.id,
                s.title,
                s.project_id,
                p.name AS project_name,
                s.parent_session_id,
                s.session_kind,
                s.worktree_branch,
                s.completion_error,
                s.interrupted_turn_count,
                s.last_interrupted_at,
                s.updated_at
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.completion_state = 'interrupted'
         ORDER BY COALESCE(s.last_interrupted_at, s.updated_at) DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| format!("Failed to list interrupted sessions: {}", e))?;

    Ok(rows
        .into_iter()
        .filter(|row| {
            !acp_manager.is_some_and(|acp| {
                acp.workstream_governor.is_session_queued(&row.id)
            })
        })
        .map(|row| InterruptedSessionInfo {
            session_id: row.id,
            title: row.title,
            project_id: row.project_id,
            project_name: row.project_name,
            parent_session_id: row.parent_session_id,
            session_kind: row.session_kind,
            worktree_branch: row.worktree_branch,
            completion_error: row.completion_error,
            interrupted_turn_count: row.interrupted_turn_count,
            last_interrupted_at: row.last_interrupted_at.map(|dt| dt.to_rfc3339()),
            updated_at: row.updated_at.to_rfc3339(),
            crash_loop_blocked: row.interrupted_turn_count > MAX_AUTO_RESUME_INTERRUPTION_COUNT,
        })
        .collect())
}

/// Dismiss all (when `session_ids` is `None`) or selected interrupted sessions,
/// clearing their `interrupted` state and resetting their crash-loop counter.
pub async fn dismiss_interrupted_sessions(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    session_ids: Option<Vec<String>>,
) -> Result<u64, String> {
    // Serialize with `resume_interrupted_sessions` so a dismiss cannot race a resume that
    // is queueing a continuation nudge for the same session.
    let _resume_guard = match acp_manager {
        Some(acp) => Some(acp.interrupted_resume_lock.lock().await),
        None => None,
    };
    let now = Utc::now();
    let mut dismissed: u64 = 0;
    let mut cleared_ids: Vec<String> = Vec::new();

    match session_ids {
        Some(ids) => {
            let mut seen = HashSet::new();
            for raw in ids {
                let sid = raw.trim();
                if sid.is_empty() || !seen.insert(sid.to_string()) {
                    continue;
                }
                let res = query(
                    "UPDATE sessions
                     SET completion_state = NULL,
                         completion_error = NULL,
                         failure_category = NULL,
                         active_turn_started_at = NULL,
                         interrupted_turn_count = 0,
                         last_interrupted_at = NULL,
                         updated_at = ?
                     WHERE id = ? AND completion_state = 'interrupted'",
                )
                .bind(now)
                .bind(sid)
                .execute(db)
                .await
                .map_err(|e| format!("Failed to dismiss interrupted session {}: {}", sid, e))?;
                if res.rows_affected() > 0 {
                    dismissed += res.rows_affected();
                    cleared_ids.push(sid.to_string());
                }
            }
        }
        None => {
            // Single atomic UPDATE ... RETURNING so a session interrupted between a
            // separate SELECT and UPDATE cannot be cleared without landing in `cleared_ids`
            // (which drives Captain notification clearing and queued-nudge cancellation).
            cleared_ids = sqlx::query_scalar(
                "UPDATE sessions
                 SET completion_state = NULL,
                     completion_error = NULL,
                     failure_category = NULL,
                     active_turn_started_at = NULL,
                     interrupted_turn_count = 0,
                     last_interrupted_at = NULL,
                     updated_at = ?
                 WHERE completion_state = 'interrupted'
                 RETURNING id",
            )
            .bind(now)
            .fetch_all(db)
            .await
            .map_err(|e| format!("Failed to dismiss interrupted sessions: {}", e))?;
            dismissed = cleared_ids.len() as u64;
        }
    }

    if let Some(acp) = acp_manager {
        if let Ok(mut map) = acp.session_completion_state.lock() {
            for sid in &cleared_ids {
                if map
                    .get(sid)
                    .is_some_and(|rec| rec.state == SESSION_COMPLETION_STATE_INTERRUPTED)
                {
                    map.remove(sid);
                }
            }
        }
    }

    // A dismissed session should not wake its parent Captain with a stale `interrupted`
    // notification, and must not run a continuation nudge that was queued before the
    // dismiss: clear both the durable row and any in-memory buffered event, and cancel
    // any queued workstream launch for the session.
    for sid in &cleared_ids {
        if let Err(err) = clear_pending_interrupted_events_for_session(db, sid).await {
            eprintln!("[recovery] {}", err);
        }
        if let Some(acp) = acp_manager {
            let _ = acp
                .workstream_governor
                .cancel_if_queued(sink.cloned(), Some(db), acp, sid)
                .await;
            acp.captain_manager
                .clear_pending_events_for_child_kind(sid, CaptainChildEventKind::Interrupted);
        }
    }

    if dismissed > 0 {
        emit_interrupted_sessions_updated(sink, "dismissed");
    }

    Ok(dismissed)
}

/// Restore the durable `interrupted` marker after a resume dispatch failed before
/// the turn started, and clear any failure/skipped diagnostics recorded during the
/// failed attempt so the session stays recoverable on the next startup.
async fn restore_interrupted_after_dispatch_failure(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: &str,
    completion_error: &str,
) {
    let _ = service::clear_session_fallback_skipped(sink, db, session_id).await;
    service::record_session_completion(
        acp_manager,
        db,
        session_id,
        SESSION_COMPLETION_STATE_INTERRUPTED,
        Some(completion_error),
        Some("interrupted"),
    )
    .await;
    let _ = query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(Utc::now())
        .bind(session_id)
        .execute(db)
        .await;
    if let Ok(updated) = service::get_session(db, session_id.to_string()).await {
        if let Some(s) = sink {
            if let Ok(payload) = serde_json::to_value(&updated) {
                s.emit("session-updated", payload);
            }
        }
    }
}

/// Resume all (when `session_ids` is `None`) or selected interrupted sessions with a safe
/// continuation nudge, respecting `LocalWorkstreamGovernor` concurrency/resource limits
/// and avoiding duplicate in-flight turns.
///
/// When `is_auto_resume` is `true`, enforces the crash-loop guardrail
/// (`interrupted_turn_count <= MAX_AUTO_RESUME_INTERRUPTION_COUNT`).
pub async fn resume_interrupted_sessions(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_ids: Option<Vec<String>>,
    is_auto_resume: bool,
) -> Result<ResumeInterruptedSessionsResult, String> {
    // Serialize resume scans so concurrent calls (manual + auto-resume, double clicks)
    // cannot both claim the same interrupted session and enqueue duplicate nudges.
    let _resume_guard = acp_manager.interrupted_resume_lock.lock().await;

    let target_ids: Vec<String> = match session_ids {
        Some(ids) => {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for raw in ids {
                let trimmed = raw.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    out.push(trimmed.to_string());
                }
            }
            out
        }
        None => list_interrupted_sessions_for_runtime(db, Some(acp_manager))
            .await?
            .into_iter()
            .map(|s| s.session_id)
            .collect(),
    };

    let mut items = Vec::with_capacity(target_ids.len());
    let mut resumed_count = 0usize;
    let mut queued_count = 0usize;
    let mut skipped_count = 0usize;

    for sid in target_ids {
        let session_opt = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ? LIMIT 1")
            .bind(&sid)
            .fetch_optional(db)
            .await
            .map_err(|e| format!("Failed to load session {}: {}", sid, e))?;

        let Some(session) = session_opt else {
            skipped_count += 1;
            items.push(ResumeInterruptedSessionItem {
                session_id: sid,
                status: "skipped_not_interrupted".to_string(),
                detail: Some("Session not found".to_string()),
            });
            continue;
        };

        if session.completion_state.as_deref() != Some(SESSION_COMPLETION_STATE_INTERRUPTED) {
            skipped_count += 1;
            items.push(ResumeInterruptedSessionItem {
                session_id: sid,
                status: "skipped_not_interrupted".to_string(),
                detail: Some("Session is no longer in an interrupted state".to_string()),
            });
            continue;
        }

        let already_running = acp_manager
            .active_turns
            .lock()
            .map(|m| m.contains_key(&sid))
            .unwrap_or(false);
        let already_queued = acp_manager.workstream_governor.is_session_queued(&sid);
        let already_in_flight = acp_manager.workstream_governor.is_in_flight(&sid);
        if already_running || already_queued || already_in_flight {
            skipped_count += 1;
            items.push(ResumeInterruptedSessionItem {
                session_id: sid,
                status: "skipped_active".to_string(),
                detail: Some("Session already has an active or queued turn".to_string()),
            });
            continue;
        }

        if is_auto_resume && session.interrupted_turn_count > MAX_AUTO_RESUME_INTERRUPTION_COUNT {
            skipped_count += 1;
            items.push(ResumeInterruptedSessionItem {
                session_id: sid,
                status: "skipped_crash_loop".to_string(),
                detail: Some(format!(
                    "Auto-resume paused after {} consecutive interruptions (limit {})",
                    session.interrupted_turn_count, MAX_AUTO_RESUME_INTERRUPTION_COUNT
                )),
            });
            continue;
        }

        let project_name: Option<String> = if let Some(ref pid) = session.project_id {
            sqlx::query_scalar::<_, String>("SELECT name FROM projects WHERE id = ? LIMIT 1")
                .bind(pid)
                .fetch_optional(db)
                .await
                .ok()
                .flatten()
        } else {
            None
        };

        let is_remote = session
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

        let launch_req = WorkstreamLaunchRequest {
            session_id: sid.clone(),
            title: session.title.clone(),
            project_id: session.project_id.clone(),
            project_name: project_name.clone(),
            parent_session_id: session.parent_session_id.clone(),
            is_remote,
            worker_node_id: session.worker_node_id.clone(),
            calling_session_id: None,
            payload: QueuedWorkstreamPayload::SessionPrompt {
                prompt: CONTINUATION_NUDGE_PROMPT.to_string(),
            },
        };

        match acp_manager
            .workstream_governor
            .submit_or_enqueue(sink.clone(), db.clone(), Arc::clone(acp_manager), launch_req)
            .await
        {
            Ok(SubmitWorkstreamOutcome::Admitted { bypassed_governor }) => {
                // Keep the persisted `interrupted` state until `send_prompt` records
                // turn start (`completion_state = 'running'`, `active_turn_started_at`
                // set). Clearing it before the spawned turn starts would make a crash
                // or dispatch failure in the gap invisible to
                // `reconcile_interrupted_sessions`.
                let original_error = session
                    .completion_error
                    .clone()
                    .filter(|e| !e.trim().is_empty())
                    .unwrap_or_else(|| DEFAULT_INTERRUPTED_ERROR.to_string());
                let gov = Arc::clone(&acp_manager.workstream_governor);
                let db_bg = db.clone();
                let acp_bg = Arc::clone(acp_manager);
                let sink_bg = sink.clone();
                let sid_bg = sid.clone();
                let launcher_override = gov.launch_override();
                let is_helper = session
                    .session_kind
                    .eq_ignore_ascii_case(crate::models::SESSION_KIND_HELPER);

                if let Some(launcher) = launcher_override {
                    // Test-only launcher hook: persist in-flight turn metadata before
                    // spawning so the admitted session leaves `interrupted`, duplicate
                    // resume admission is rejected, and a crash before the launcher
                    // runs is still caught by `reconcile_interrupted_sessions`.
                    let now = Utc::now();
                    service::mark_session_turn_started_at(acp_manager.as_ref(), db, &sid, now)
                        .await;
                    let entry = QueuedWorkstreamEntry {
                        id: uuid::Uuid::new_v4().to_string(),
                        session_id: sid.clone(),
                        title: session.title.clone(),
                        project_id: session.project_id.clone(),
                        project_name,
                        parent_session_id: session.parent_session_id.clone(),
                        reason: QueueReason::ConcurrencyLimit,
                        reason_detail: "Admitted immediately for crash recovery".to_string(),
                        enqueued_at: now.to_rfc3339(),
                        payload: QueuedWorkstreamPayload::SessionPrompt {
                            prompt: CONTINUATION_NUDGE_PROMPT.to_string(),
                        },
                    };
                    tokio::spawn(async move {
                        let _flight_guard = if !bypassed_governor {
                            Some(gov.track_in_flight(sid_bg.clone()))
                        } else {
                            None
                        };
                        let _helper_guard = if is_helper {
                            Some(gov.track_helper_in_flight(sid_bg.clone()))
                        } else {
                            None
                        };
                        launcher(entry).await;
                        drop(_flight_guard);
                        drop(_helper_guard);
                        gov.trigger_drain(sink_bg, db_bg, acp_bg);
                    });
                    resumed_count += 1;
                    items.push(ResumeInterruptedSessionItem {
                        session_id: sid,
                        status: "resumed".to_string(),
                        detail: None,
                    });
                } else {
                    let (turn_started_tx, turn_started_rx) =
                        tokio::sync::oneshot::channel::<Result<(), String>>();
                    tokio::spawn(async move {
                        let _flight_guard = if !bypassed_governor {
                            Some(gov.track_in_flight(sid_bg.clone()))
                        } else {
                            None
                        };
                        let _helper_guard = if is_helper {
                            Some(gov.track_helper_in_flight(sid_bg.clone()))
                        } else {
                            None
                        };
                        let _ = service::send_prompt_with_turn_start_signal(
                            sink_bg.clone(),
                            &db_bg,
                            &acp_bg,
                            sid_bg,
                            CONTINUATION_NUDGE_PROMPT.to_string(),
                            None,
                            turn_started_tx,
                        )
                        .await;
                        drop(_flight_guard);
                        drop(_helper_guard);
                        gov.trigger_drain(sink_bg, db_bg, acp_bg);
                    });
                    // Wait only until the turn is durably running or dispatch fails
                    // before turn start; the spawned task continues the turn itself.
                    match turn_started_rx.await {
                        Ok(Ok(())) => {
                            resumed_count += 1;
                            items.push(ResumeInterruptedSessionItem {
                                session_id: sid,
                                status: "resumed".to_string(),
                                detail: None,
                            });
                        }
                        Ok(Err(err)) => {
                            restore_interrupted_after_dispatch_failure(
                                sink.as_ref(),
                                db,
                                acp_manager,
                                &sid,
                                &original_error,
                            )
                            .await;
                            skipped_count += 1;
                            items.push(ResumeInterruptedSessionItem {
                                session_id: sid,
                                status: "error".to_string(),
                                detail: Some(err),
                            });
                        }
                        Err(_) => {
                            let err =
                                "Resume dispatch task ended before the turn started".to_string();
                            restore_interrupted_after_dispatch_failure(
                                sink.as_ref(),
                                db,
                                acp_manager,
                                &sid,
                                &original_error,
                            )
                            .await;
                            skipped_count += 1;
                            items.push(ResumeInterruptedSessionItem {
                                session_id: sid,
                                status: "error".to_string(),
                                detail: Some(err),
                            });
                        }
                    }
                }
            }
            Ok(SubmitWorkstreamOutcome::Queued(summary)) => {
                // Leave the persisted `interrupted` state (and crash-loop counter) intact
                // while the nudge sits in the in-memory governor queue: if the app crashes
                // before the queued turn starts, the session is still recoverable on the
                // next startup. `mark_session_turn_started` transitions it to `running`
                // (and clears the in-memory `interrupted` marker) when the nudge runs.
                queued_count += 1;
                items.push(ResumeInterruptedSessionItem {
                    session_id: sid,
                    status: "queued".to_string(),
                    detail: Some(summary.reason_detail),
                });
            }
            Err(err) => {
                skipped_count += 1;
                items.push(ResumeInterruptedSessionItem {
                    session_id: sid,
                    status: "error".to_string(),
                    detail: Some(err),
                });
            }
        }
    }

    if resumed_count > 0 || queued_count > 0 {
        emit_interrupted_sessions_updated(sink.as_ref(), "resumed");
    }

    Ok(ResumeInterruptedSessionsResult {
        resumed_count,
        queued_count,
        skipped_count,
        items,
    })
}

/// Check the persisted `auto_resume_interrupted_sessions` UI preference on startup and,
/// if opted in, automatically resume eligible interrupted sessions with crash-loop
/// guardrails and `LocalWorkstreamGovernor` throttling.
pub async fn maybe_auto_resume_interrupted_sessions(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<Option<ResumeInterruptedSessionsResult>, String> {
    let settings = crate::ui_preferences::get_ui_settings(&db).await;
    if !settings.auto_resume_interrupted_sessions {
        return Ok(None);
    }
    let result = resume_interrupted_sessions(sink, &db, &acp_manager, None, true).await?;
    Ok(Some(result))
}
