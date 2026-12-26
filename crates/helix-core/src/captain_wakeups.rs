use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::app_control::AppControlError;
use crate::captain::{
    is_captain_session, CaptainChildEventKind, CaptainPendingChildEvent,
};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    CaptainWakeup, CAPTAIN_WAKEUP_STATUS_CANCELLED, CAPTAIN_WAKEUP_STATUS_FIRED,
    CAPTAIN_WAKEUP_STATUS_PENDING,
};
use crate::service::AcpSessionManager;

pub const CAPTAIN_WAKEUP_POLL_INTERVAL_SECS: u64 = 2;
pub const MIN_WAKEUP_DELAY_SECONDS: i64 = 5;
pub const MAX_WAKEUP_DELAY_SECONDS: i64 = 86_400;
pub const MIN_WAKEUP_INTERVAL_SECONDS: i64 = 5;
pub const MAX_WAKEUP_INTERVAL_SECONDS: i64 = 86_400;
pub const MAX_WAKEUP_FIRES: i64 = 100;
pub const MAX_WAKEUP_REASON_CHARS: usize = 2000;
pub const MAX_WAKEUP_DEDUPE_KEY_CHARS: usize = 128;

const WAKEUP_SELECT_COLUMNS: &str = "id, session_id, dedupe_key, reason, fire_at, interval_seconds, max_fires, fire_count, status, created_at, updated_at, last_fired_at";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCaptainWakeupInput {
    pub delay_seconds: i64,
    pub reason: String,
    #[serde(default)]
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub interval_seconds: Option<i64>,
    #[serde(default)]
    pub max_fires: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedCaptainWakeup {
    pub wakeup: CaptainWakeup,
    pub fired_at: DateTime<Utc>,
    pub rescheduled: bool,
}

pub fn emit_captain_wakeups_updated(sink: Option<&Arc<dyn EventSink>>, session_id: &str) {
    if let Some(sink) = sink {
        sink.emit(
            "captain-wakeups-updated",
            json!({
                "sessionId": session_id,
                "timestamp": Utc::now().to_rfc3339(),
            }),
        );
    }
}

fn validate_and_normalize_reason(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("reason must be a non-empty string".to_string());
    }
    if trimmed.chars().count() > MAX_WAKEUP_REASON_CHARS {
        return Err(format!(
            "reason exceeds maximum length of {} characters",
            MAX_WAKEUP_REASON_CHARS
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_and_normalize_dedupe_key(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().count() > MAX_WAKEUP_DEDUPE_KEY_CHARS {
        return Err(format!(
            "dedupeKey exceeds maximum length of {} characters",
            MAX_WAKEUP_DEDUPE_KEY_CHARS
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_schedule_bounds(
    delay_seconds: i64,
    interval_seconds: Option<i64>,
    max_fires: Option<i64>,
) -> Result<(), String> {
    if !(MIN_WAKEUP_DELAY_SECONDS..=MAX_WAKEUP_DELAY_SECONDS).contains(&delay_seconds) {
        return Err(format!(
            "delaySeconds must be between {} and {} seconds",
            MIN_WAKEUP_DELAY_SECONDS, MAX_WAKEUP_DELAY_SECONDS
        ));
    }
    if let Some(interval) = interval_seconds {
        if !(MIN_WAKEUP_INTERVAL_SECONDS..=MAX_WAKEUP_INTERVAL_SECONDS).contains(&interval) {
            return Err(format!(
                "intervalSeconds must be between {} and {} seconds",
                MIN_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_INTERVAL_SECONDS
            ));
        }
    }
    if let Some(max) = max_fires {
        if !(1..=MAX_WAKEUP_FIRES).contains(&max) {
            return Err(format!(
                "maxFires must be between 1 and {}",
                MAX_WAKEUP_FIRES
            ));
        }
    }
    Ok(())
}

/// Schedule a Helix-native non-blocking wakeup for a Captain session.
/// If `dedupe_key` is provided, any existing `pending` wakeup for the same
/// `(session_id, dedupe_key)` is cancelled and replaced atomically.
pub async fn schedule_captain_wakeup(
    db: &Db,
    session_id: &str,
    input: ScheduleCaptainWakeupInput,
) -> Result<CaptainWakeup, String> {
    validate_schedule_bounds(
        input.delay_seconds,
        input.interval_seconds,
        input.max_fires,
    )?;
    let reason = validate_and_normalize_reason(&input.reason)?;
    let dedupe_key = validate_and_normalize_dedupe_key(input.dedupe_key.as_deref())?;
    let now = Utc::now();
    let fire_at = now + chrono::Duration::seconds(input.delay_seconds);

    schedule_captain_wakeup_at(
        db,
        session_id,
        now,
        fire_at,
        reason,
        dedupe_key,
        input.interval_seconds,
        input.max_fires,
    )
    .await
}

/// Lower-level scheduler helper accepting explicit `now` and `fire_at` timestamps
/// (also useful for deterministic tests).
#[allow(clippy::too_many_arguments)]
pub async fn schedule_captain_wakeup_at(
    db: &Db,
    session_id: &str,
    now: DateTime<Utc>,
    fire_at: DateTime<Utc>,
    reason: String,
    dedupe_key: Option<String>,
    interval_seconds: Option<i64>,
    max_fires: Option<i64>,
) -> Result<CaptainWakeup, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("session_id must not be empty".to_string());
    }
    let reason = validate_and_normalize_reason(&reason)?;
    let dedupe_key = validate_and_normalize_dedupe_key(dedupe_key.as_deref())?;
    if let Some(interval) = interval_seconds {
        if !(MIN_WAKEUP_INTERVAL_SECONDS..=MAX_WAKEUP_INTERVAL_SECONDS).contains(&interval) {
            return Err(format!(
                "intervalSeconds must be between {} and {} seconds",
                MIN_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_INTERVAL_SECONDS
            ));
        }
    }
    if let Some(max) = max_fires {
        if !(1..=MAX_WAKEUP_FIRES).contains(&max) {
            return Err(format!(
                "maxFires must be between 1 and {}",
                MAX_WAKEUP_FIRES
            ));
        }
    }

    let id = Uuid::new_v4().to_string();
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;

    if let Some(ref key) = dedupe_key {
        sqlx::query(
            "UPDATE captain_wakeups
             SET status = ?, updated_at = ?
             WHERE session_id = ? AND status = ? AND dedupe_key = ?",
        )
        .bind(CAPTAIN_WAKEUP_STATUS_CANCELLED)
        .bind(now)
        .bind(session_id)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .bind(key)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    sqlx::query(
        "INSERT INTO captain_wakeups (
            id, session_id, dedupe_key, reason, fire_at,
            interval_seconds, max_fires, fire_count, status,
            created_at, updated_at, last_fired_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(&dedupe_key)
    .bind(&reason)
    .bind(fire_at)
    .bind(interval_seconds)
    .bind(max_fires)
    .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(CaptainWakeup {
        id,
        session_id: session_id.to_string(),
        dedupe_key,
        reason,
        fire_at,
        interval_seconds,
        max_fires,
        fire_count: 0,
        status: CAPTAIN_WAKEUP_STATUS_PENDING.to_string(),
        created_at: now,
        updated_at: now,
        last_fired_at: None,
    })
}

/// List all active `pending` wakeups for a Captain session, ordered soonest-first.
pub async fn list_pending_captain_wakeups(
    db: &Db,
    session_id: &str,
) -> Result<Vec<CaptainWakeup>, String> {
    let sql = format!(
        "SELECT {} FROM captain_wakeups
         WHERE session_id = ? AND status = ?
         ORDER BY fire_at ASC, created_at ASC",
        WAKEUP_SELECT_COLUMNS
    );
    sqlx::query_as::<_, CaptainWakeup>(&sql)
        .bind(session_id)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

/// Fetch a single wakeup by ID.
pub async fn get_captain_wakeup(db: &Db, id: &str) -> Result<Option<CaptainWakeup>, String> {
    let sql = format!(
        "SELECT {} FROM captain_wakeups WHERE id = ?",
        WAKEUP_SELECT_COLUMNS
    );
    sqlx::query_as::<_, CaptainWakeup>(&sql)
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())
}

/// Cancel pending wakeup(s) for a Captain session by `wakeup_id` or `dedupe_key`.
/// Strictly scoped to `session_id` so a Captain can only cancel its own wakeups.
pub async fn cancel_captain_wakeup(
    db: &Db,
    session_id: &str,
    wakeup_id: Option<&str>,
    dedupe_key: Option<&str>,
) -> Result<Vec<CaptainWakeup>, String> {
    let wakeup_id = wakeup_id.map(str::trim).filter(|s| !s.is_empty());
    let dedupe_key = dedupe_key.map(str::trim).filter(|s| !s.is_empty());
    if wakeup_id.is_none() && dedupe_key.is_none() {
        return Err("Either wakeupId or dedupeKey must be provided".to_string());
    }

    let now = Utc::now();
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;

    let matching: Vec<CaptainWakeup> = if let Some(wid) = wakeup_id {
        let sql = format!(
            "SELECT {} FROM captain_wakeups
             WHERE id = ? AND session_id = ? AND status = ?",
            WAKEUP_SELECT_COLUMNS
        );
        sqlx::query_as::<_, CaptainWakeup>(&sql)
            .bind(wid)
            .bind(session_id)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| e.to_string())?
    } else if let Some(key) = dedupe_key {
        let sql = format!(
            "SELECT {} FROM captain_wakeups
             WHERE session_id = ? AND dedupe_key = ? AND status = ?",
            WAKEUP_SELECT_COLUMNS
        );
        sqlx::query_as::<_, CaptainWakeup>(&sql)
            .bind(session_id)
            .bind(key)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let mut cancelled = Vec::with_capacity(matching.len());
    for mut row in matching {
        let res = sqlx::query(
            "UPDATE captain_wakeups
             SET status = ?, updated_at = ?
             WHERE id = ? AND session_id = ? AND status = ?",
        )
        .bind(CAPTAIN_WAKEUP_STATUS_CANCELLED)
        .bind(now)
        .bind(&row.id)
        .bind(session_id)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

        if res.rows_affected() == 1 {
            row.status = CAPTAIN_WAKEUP_STATUS_CANCELLED.to_string();
            row.updated_at = now;
            cancelled.push(row);
        }
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(cancelled)
}

/// Cancel a single pending wakeup by ID (used by UI / RPC commands).
pub async fn cancel_captain_wakeup_by_id(
    db: &Db,
    wakeup_id: &str,
) -> Result<Option<CaptainWakeup>, String> {
    let wakeup_id = wakeup_id.trim();
    if wakeup_id.is_empty() {
        return Err("wakeupId must not be empty".to_string());
    }
    let now = Utc::now();
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    let sql = format!(
        "SELECT {} FROM captain_wakeups WHERE id = ? AND status = ?",
        WAKEUP_SELECT_COLUMNS
    );
    let existing = sqlx::query_as::<_, CaptainWakeup>(&sql)
        .bind(wakeup_id)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

    let Some(mut row) = existing else {
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok(None);
    };

    let res = sqlx::query(
        "UPDATE captain_wakeups
         SET status = ?, updated_at = ?
         WHERE id = ? AND status = ?",
    )
    .bind(CAPTAIN_WAKEUP_STATUS_CANCELLED)
    .bind(now)
    .bind(&row.id)
    .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    if res.rows_affected() == 1 {
        row.status = CAPTAIN_WAKEUP_STATUS_CANCELLED.to_string();
        row.updated_at = now;
        Ok(Some(row))
    } else {
        Ok(None)
    }
}

/// Atomically claim all `pending` Captain wakeups with `fire_at <= now`.
/// One-shot wakeups (or recurring wakeups reaching `max_fires`) are marked `fired`.
/// Recurring wakeups with remaining fires advance `fire_count` and reschedule
/// `fire_at = now + interval_seconds` while remaining `pending`.
pub async fn claim_due_captain_wakeups(
    db: &Db,
    now: DateTime<Utc>,
) -> Result<Vec<ClaimedCaptainWakeup>, String> {
    let sql = format!(
        "SELECT {} FROM captain_wakeups
         WHERE status = ? AND fire_at <= ?
         ORDER BY fire_at ASC, created_at ASC",
        WAKEUP_SELECT_COLUMNS
    );
    let due_rows = sqlx::query_as::<_, CaptainWakeup>(&sql)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .bind(now)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;

    let mut claimed = Vec::new();
    for mut row in due_rows {
        let next_fire_count = row.fire_count + 1;
        let should_reschedule = row.interval_seconds.is_some()
            && row.max_fires.map_or(true, |max| next_fire_count < max);

        if should_reschedule {
            let interval_secs = row.interval_seconds.unwrap_or(MIN_WAKEUP_INTERVAL_SECONDS);
            let next_fire_at = now + chrono::Duration::seconds(interval_secs);
            let res = sqlx::query(
                "UPDATE captain_wakeups
                 SET fire_count = ?, fire_at = ?, last_fired_at = ?, updated_at = ?, status = ?
                 WHERE id = ? AND status = ? AND fire_at <= ?",
            )
            .bind(next_fire_count)
            .bind(next_fire_at)
            .bind(now)
            .bind(now)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .bind(&row.id)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .bind(now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            if res.rows_affected() == 1 {
                row.fire_count = next_fire_count;
                row.fire_at = next_fire_at;
                row.last_fired_at = Some(now);
                row.updated_at = now;
                row.status = CAPTAIN_WAKEUP_STATUS_PENDING.to_string();
                claimed.push(ClaimedCaptainWakeup {
                    wakeup: row,
                    fired_at: now,
                    rescheduled: true,
                });
            }
        } else {
            let res = sqlx::query(
                "UPDATE captain_wakeups
                 SET fire_count = ?, last_fired_at = ?, updated_at = ?, status = ?
                 WHERE id = ? AND status = ? AND fire_at <= ?",
            )
            .bind(next_fire_count)
            .bind(now)
            .bind(now)
            .bind(CAPTAIN_WAKEUP_STATUS_FIRED)
            .bind(&row.id)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .bind(now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;

            if res.rows_affected() == 1 {
                row.fire_count = next_fire_count;
                row.last_fired_at = Some(now);
                row.updated_at = now;
                row.status = CAPTAIN_WAKEUP_STATUS_FIRED.to_string();
                claimed.push(ClaimedCaptainWakeup {
                    wakeup: row,
                    fired_at: now,
                    rescheduled: false,
                });
            }
        }
    }

    Ok(claimed)
}

fn format_claimed_wakeup_summary(claimed: &ClaimedCaptainWakeup) -> String {
    let mut meta = Vec::new();
    if let Some(ref key) = claimed.wakeup.dedupe_key {
        meta.push(format!("dedupeKey={}", key));
    }
    if let Some(max) = claimed.wakeup.max_fires {
        meta.push(format!("fire={}/{}", claimed.wakeup.fire_count, max));
    } else if claimed.wakeup.interval_seconds.is_some() {
        meta.push(format!("fire={}", claimed.wakeup.fire_count));
    }
    if claimed.rescheduled {
        meta.push(format!("nextFireAt={}", claimed.wakeup.fire_at.to_rfc3339()));
    }
    if meta.is_empty() {
        claimed.wakeup.reason.clone()
    } else {
        format!("{} [{}]", claimed.wakeup.reason, meta.join(", "))
    }
}

/// Process one scheduler tick: claim due Captain wakeups and enqueue them into each
/// Captain session's existing `[Captain Event Batch]` / autonomous wakeup coalescer.
///
/// Because `CaptainManager::enqueue_child_event` checks `is_in_turn` and
/// `pending_messages.has_pending_unpaused_or_priority`, due wakeups never collide
/// with an active direct user turn — they are buffered and automatically flushed
/// via `flush_deferred_wakeups_if_any` as soon as the turn finishes.
pub async fn process_due_captain_wakeups_tick(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    now: DateTime<Utc>,
) -> Result<Vec<ClaimedCaptainWakeup>, String> {
    let claimed = claim_due_captain_wakeups(db, now).await?;
    for item in &claimed {
        let session_id = &item.wakeup.session_id;
        emit_captain_wakeups_updated(sink, session_id);

        if !is_captain_session(db, session_id).await {
            continue;
        }

        let title = match item.wakeup.dedupe_key.as_deref() {
            Some(key) => format!("Scheduled Wakeup ({})", key),
            None => "Scheduled Wakeup".to_string(),
        };

        let event = CaptainPendingChildEvent {
            captain_session_id: session_id.clone(),
            child_session_id: format!("wakeup:{}", item.wakeup.id),
            child_title: title,
            project_id: None,
            project_name: None,
            worktree_branch: None,
            event_kind: CaptainChildEventKind::ScheduledWakeup,
            summary: Some(format_claimed_wakeup_summary(item)),
            timestamp: item.fired_at.to_rfc3339(),
        };

        acp_manager.captain_manager.enqueue_child_event(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
            event,
        );
    }

    Ok(claimed)
}

/// Start the lightweight background Tokio loop that polls SQLite for due Captain
/// wakeups and delivers them through the Captain event batch mechanism.
pub fn spawn_captain_wakeup_scheduler(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) {
    tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_secs(CAPTAIN_WAKEUP_POLL_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let _ = process_due_captain_wakeups_tick(&db, &acp_manager, sink.as_ref(), Utc::now())
                .await;
        }
    });
}

/// MCP handler for `captain_schedule_wakeup`.
/// Strictly scoped to the calling Captain's `session_id`.
pub async fn handle_captain_schedule_wakeup(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let delay_seconds = args
        .get("delaySeconds")
        .and_then(Value::as_i64)
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'delaySeconds'."))?;
    let reason = args
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'reason'."))?
        .to_string();
    let dedupe_key = args
        .get("dedupeKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let interval_seconds = args.get("intervalSeconds").and_then(Value::as_i64);
    let max_fires = args.get("maxFires").and_then(Value::as_i64);

    let wakeup = schedule_captain_wakeup(
        db,
        session_id,
        ScheduleCaptainWakeupInput {
            delay_seconds,
            reason,
            dedupe_key,
            interval_seconds,
            max_fires,
        },
    )
    .await
    .map_err(AppControlError::invalid_params)?;

    emit_captain_wakeups_updated(sink, session_id);

    Ok(json!({
        "id": wakeup.id,
        "sessionId": wakeup.session_id,
        "fireAt": wakeup.fire_at.to_rfc3339(),
        "status": wakeup.status,
        "reason": wakeup.reason,
        "dedupeKey": wakeup.dedupe_key,
        "intervalSeconds": wakeup.interval_seconds,
        "maxFires": wakeup.max_fires,
        "fireCount": wakeup.fire_count,
    }))
}

/// MCP handler for `captain_list_wakeups`.
/// Strictly scoped to the calling Captain's `session_id`.
pub async fn handle_captain_list_wakeups(
    db: &Db,
    session_id: &str,
) -> Result<Value, AppControlError> {
    let wakeups = list_pending_captain_wakeups(db, session_id)
        .await
        .map_err(AppControlError::internal)?;

    Ok(json!({
        "sessionId": session_id,
        "wakeups": wakeups,
        "count": wakeups.len(),
    }))
}

/// MCP handler for `captain_cancel_wakeup`.
/// Strictly scoped to the calling Captain's `session_id`.
pub async fn handle_captain_cancel_wakeup(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let wakeup_id = args
        .get("wakeupId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let dedupe_key = args
        .get("dedupeKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let cancelled = cancel_captain_wakeup(db, session_id, wakeup_id, dedupe_key)
        .await
        .map_err(AppControlError::invalid_params)?;

    if !cancelled.is_empty() {
        emit_captain_wakeups_updated(sink, session_id);
    }

    Ok(json!({
        "sessionId": session_id,
        "cancelled": cancelled,
        "cancelledCount": cancelled.len(),
    }))
}
