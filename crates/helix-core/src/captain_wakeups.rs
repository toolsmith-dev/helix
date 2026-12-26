use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::app_control::AppControlError;
use crate::captain::{
    is_captain_session, CaptainChildEventKind, CaptainPendingChildEvent,
};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    CaptainWakeup, CAPTAIN_WAKEUP_STATUS_CANCELLED, CAPTAIN_WAKEUP_STATUS_FIRED,
    CAPTAIN_WAKEUP_STATUS_PENDING, CAPTAIN_WAKEUP_WAKE_ON_EXIT_0,
    CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO, CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED,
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
pub const MAX_WAKEUP_CHECK_COMMAND_CHARS: usize = 2000;
pub const MAX_WAKEUP_CHECK_CWD_CHARS: usize = 1024;
pub const MIN_WAKEUP_MAX_CHECKS: i64 = 1;
pub const MAX_WAKEUP_MAX_CHECKS: i64 = 1000;
pub const DEFAULT_WAKEUP_MAX_CHECKS: i64 = 60;
pub const MIN_WAKEUP_CHECK_TIMEOUT_SECONDS: i64 = 1;
pub const MAX_WAKEUP_CHECK_TIMEOUT_SECONDS: i64 = 30;
pub const DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS: i64 = 15;
pub const DEFAULT_CONDITIONAL_FALLBACK_INTERVAL_SECONDS: i64 = 60;
pub const MAX_CHECK_OUTPUT_BYTES: usize = 2048;
pub const MAX_WAKEUP_LAST_STDERR_CHARS: usize = 200;
pub const MAX_WAKEUP_PREVIEW_CHARS: usize = 400;

const WAKEUP_SELECT_COLUMNS: &str = "id, session_id, dedupe_key, reason, fire_at, interval_seconds, max_fires, fire_count, status, created_at, updated_at, last_fired_at, check_command, check_cwd, wake_on, last_check_output_hash, check_count, max_checks, check_timeout_seconds, last_check_exit_code, last_check_stderr";

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionalWakeupOptions {
    #[serde(default)]
    pub check_command: Option<String>,
    #[serde(default)]
    pub check_cwd: Option<String>,
    #[serde(default)]
    pub wake_on: Option<String>,
    #[serde(default)]
    pub max_checks: Option<i64>,
    #[serde(default)]
    pub check_timeout_seconds: Option<i64>,
}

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
    #[serde(default)]
    pub check_command: Option<String>,
    #[serde(default)]
    pub check_cwd: Option<String>,
    #[serde(default)]
    pub wake_on: Option<String>,
    #[serde(default)]
    pub max_checks: Option<i64>,
    #[serde(default)]
    pub check_timeout_seconds: Option<i64>,
    #[serde(default)]
    pub validate: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialCheckResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stdout_preview: String,
    pub stderr_preview: String,
    pub matched: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledCaptainWakeup {
    pub wakeup: CaptainWakeup,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_check: Option<InitialCheckResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeupPreCheckResult {
    pub status: String,
    pub wake_on: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub spawn_error: Option<String>,
    pub check_count: i64,
    pub max_checks: i64,
    pub stdout: String,
    pub stderr: String,
    pub output_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedCaptainWakeup {
    pub wakeup: CaptainWakeup,
    pub fired_at: DateTime<Utc>,
    pub rescheduled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_check: Option<WakeupPreCheckResult>,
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

fn validate_and_normalize_conditional_options(
    options: ConditionalWakeupOptions,
) -> Result<ConditionalWakeupOptions, String> {
    let check_command = options
        .check_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref cmd) = check_command {
        if cmd.chars().count() > MAX_WAKEUP_CHECK_COMMAND_CHARS {
            return Err(format!(
                "checkCommand exceeds maximum length of {} characters",
                MAX_WAKEUP_CHECK_COMMAND_CHARS
            ));
        }
    }

    let check_cwd = options
        .check_cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref cwd) = check_cwd {
        if cwd.chars().count() > MAX_WAKEUP_CHECK_CWD_CHARS {
            return Err(format!(
                "checkCwd exceeds maximum length of {} characters",
                MAX_WAKEUP_CHECK_CWD_CHARS
            ));
        }
    }

    let wake_on = match options
        .wake_on
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0) => Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string()),
        Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO) => {
            Some(CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO.to_string())
        }
        Some(CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED) => {
            Some(CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED.to_string())
        }
        Some(other) => {
            return Err(format!(
                "Invalid wakeOn '{}'. Expected 'exit_0', 'exit_nonzero', or 'output_changed'",
                other
            ));
        }
        None => None,
    };

    if let Some(max_checks) = options.max_checks {
        if !(MIN_WAKEUP_MAX_CHECKS..=MAX_WAKEUP_MAX_CHECKS).contains(&max_checks) {
            return Err(format!(
                "maxChecks must be between {} and {}",
                MIN_WAKEUP_MAX_CHECKS, MAX_WAKEUP_MAX_CHECKS
            ));
        }
    }

    if let Some(timeout) = options.check_timeout_seconds {
        if !(MIN_WAKEUP_CHECK_TIMEOUT_SECONDS..=MAX_WAKEUP_CHECK_TIMEOUT_SECONDS)
            .contains(&timeout)
        {
            return Err(format!(
                "checkTimeoutSeconds must be between {} and {} seconds",
                MIN_WAKEUP_CHECK_TIMEOUT_SECONDS, MAX_WAKEUP_CHECK_TIMEOUT_SECONDS
            ));
        }
    }

    if check_command.is_none() {
        if check_cwd.is_some()
            || wake_on.is_some()
            || options.max_checks.is_some()
            || options.check_timeout_seconds.is_some()
        {
            return Err(
                "checkCwd, wakeOn, maxChecks, and checkTimeoutSeconds require checkCommand to be set"
                    .to_string(),
            );
        }
        return Ok(ConditionalWakeupOptions::default());
    }

    Ok(ConditionalWakeupOptions {
        check_command,
        check_cwd,
        wake_on: Some(wake_on.unwrap_or_else(|| CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string())),
        max_checks: Some(options.max_checks.unwrap_or(DEFAULT_WAKEUP_MAX_CHECKS)),
        check_timeout_seconds: Some(
            options
                .check_timeout_seconds
                .unwrap_or(DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS),
        ),
    })
}

/// Schedule a Helix-native non-blocking wakeup for a Captain session.
/// If `dedupe_key` is provided, any existing `pending` wakeup for the same
/// `(session_id, dedupe_key)` is cancelled and replaced atomically.
pub async fn schedule_captain_wakeup(
    db: &Db,
    session_id: &str,
    input: ScheduleCaptainWakeupInput,
) -> Result<CaptainWakeup, String> {
    schedule_captain_wakeup_with_validation(db, session_id, input)
        .await
        .map(|scheduled| scheduled.wakeup)
}

/// Schedule a Captain wakeup and, when `check_command` is set and `validate` is
/// enabled (default `true`), immediately run a one-shot dry-run pre-check to
/// surface command/shell errors right away, persist `last_check_exit_code` and
/// `last_check_stderr`, and seed `last_check_output_hash` for `output_changed`.
pub async fn schedule_captain_wakeup_with_validation(
    db: &Db,
    session_id: &str,
    input: ScheduleCaptainWakeupInput,
) -> Result<ScheduledCaptainWakeup, String> {
    validate_schedule_bounds(
        input.delay_seconds,
        input.interval_seconds,
        input.max_fires,
    )?;
    let reason = validate_and_normalize_reason(&input.reason)?;
    let dedupe_key = validate_and_normalize_dedupe_key(input.dedupe_key.as_deref())?;
    let now = Utc::now();
    let fire_at = now + chrono::Duration::seconds(input.delay_seconds);
    let should_validate = input.validate.unwrap_or(true);

    let mut wakeup = schedule_captain_wakeup_at_with_check(
        db,
        session_id,
        now,
        fire_at,
        reason,
        dedupe_key,
        input.interval_seconds,
        input.max_fires,
        ConditionalWakeupOptions {
            check_command: input.check_command,
            check_cwd: input.check_cwd,
            wake_on: input.wake_on,
            max_checks: input.max_checks,
            check_timeout_seconds: input.check_timeout_seconds,
        },
    )
    .await?;

    let Some(ref check_cmd) = wakeup.check_command.clone() else {
        return Ok(ScheduledCaptainWakeup {
            wakeup,
            initial_check: None,
        });
    };

    if !should_validate {
        return Ok(ScheduledCaptainWakeup {
            wakeup,
            initial_check: None,
        });
    }

    let wake_on = wakeup
        .wake_on
        .clone()
        .unwrap_or_else(|| CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string());
    let timeout_secs = wakeup
        .check_timeout_seconds
        .unwrap_or(DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS);
    let cwd = resolve_check_cwd(db, &wakeup).await;
    let exec = run_wakeup_pre_check(check_cmd, cwd.as_deref(), timeout_secs).await;

    let matched = evaluate_wake_on(&wake_on, &exec, None);
    let last_stderr = extract_last_check_stderr(&exec);
    let seed_hash = if wake_on == CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED {
        Some(exec.output_hash.clone())
    } else {
        None
    };
    let checked_at = Utc::now();

    sqlx::query(
        "UPDATE captain_wakeups
         SET last_check_exit_code = ?,
             last_check_stderr = ?,
             last_check_output_hash = COALESCE(?, last_check_output_hash),
             updated_at = ?
         WHERE id = ?",
    )
    .bind(exec.exit_code)
    .bind(&last_stderr)
    .bind(&seed_hash)
    .bind(checked_at)
    .bind(&wakeup.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    wakeup.last_check_exit_code = exec.exit_code;
    wakeup.last_check_stderr = last_stderr;
    if let Some(hash) = seed_hash {
        wakeup.last_check_output_hash = Some(hash);
    }
    wakeup.updated_at = checked_at;

    let initial_check = build_initial_check_result(&exec, matched);

    Ok(ScheduledCaptainWakeup {
        wakeup,
        initial_check: Some(initial_check),
    })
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
    schedule_captain_wakeup_at_with_check(
        db,
        session_id,
        now,
        fire_at,
        reason,
        dedupe_key,
        interval_seconds,
        max_fires,
        ConditionalWakeupOptions::default(),
    )
    .await
}

/// Lower-level scheduler helper accepting explicit `now`, `fire_at`, and optional
/// conditional pre-check options (also useful for deterministic tests).
#[allow(clippy::too_many_arguments)]
pub async fn schedule_captain_wakeup_at_with_check(
    db: &Db,
    session_id: &str,
    now: DateTime<Utc>,
    fire_at: DateTime<Utc>,
    reason: String,
    dedupe_key: Option<String>,
    interval_seconds: Option<i64>,
    max_fires: Option<i64>,
    conditional: ConditionalWakeupOptions,
) -> Result<CaptainWakeup, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("session_id must not be empty".to_string());
    }
    let reason = validate_and_normalize_reason(&reason)?;
    let dedupe_key = validate_and_normalize_dedupe_key(dedupe_key.as_deref())?;
    let conditional = validate_and_normalize_conditional_options(conditional)?;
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
            created_at, updated_at, last_fired_at,
            check_command, check_cwd, wake_on, last_check_output_hash,
            check_count, max_checks, check_timeout_seconds,
            last_check_exit_code, last_check_stderr
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?, ?, NULL, 0, ?, ?, NULL, NULL)",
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
    .bind(&conditional.check_command)
    .bind(&conditional.check_cwd)
    .bind(&conditional.wake_on)
    .bind(conditional.max_checks)
    .bind(conditional.check_timeout_seconds)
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
        check_command: conditional.check_command,
        check_cwd: conditional.check_cwd,
        wake_on: conditional.wake_on,
        last_check_output_hash: None,
        check_count: 0,
        max_checks: conditional.max_checks,
        check_timeout_seconds: conditional.check_timeout_seconds,
        last_check_exit_code: None,
        last_check_stderr: None,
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

struct RawPreCheckExecution {
    exit_code: Option<i32>,
    timed_out: bool,
    spawn_error: Option<String>,
    stdout: String,
    stderr: String,
    output_hash: String,
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    let trimmed = s.trim_end_matches(['\r', '\n']);
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (truncated)", &trimmed[..end])
}

pub fn sanitize_check_snippet(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut normalized = String::with_capacity(raw.len().min(max_chars + 16));
    let mut prev_space = true;
    for ch in raw.chars() {
        let mapped = match ch {
            '\r' | '\n' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        };
        if let Some(c) = mapped {
            if c.is_whitespace() {
                if !prev_space {
                    normalized.push(' ');
                    prev_space = true;
                }
            } else {
                normalized.push(c);
                prev_space = false;
            }
        }
    }
    let trimmed = normalized.trim();
    let char_count = trimmed.chars().count();
    if char_count <= max_chars {
        return trimmed.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let prefix: String = trimmed.chars().take(keep).collect();
    format!("{}…", prefix.trim_end())
}

fn extract_last_check_stderr(exec: &RawPreCheckExecution) -> Option<String> {
    let primary = sanitize_check_snippet(&exec.stderr, MAX_WAKEUP_LAST_STDERR_CHARS);
    if !primary.is_empty() {
        return Some(primary);
    }
    if let Some(ref err) = exec.spawn_error {
        let fallback = sanitize_check_snippet(err, MAX_WAKEUP_LAST_STDERR_CHARS);
        if !fallback.is_empty() {
            return Some(fallback);
        }
    }
    None
}

fn build_initial_check_result(exec: &RawPreCheckExecution, matched: bool) -> InitialCheckResult {
    let stdout_preview = sanitize_check_snippet(&exec.stdout, MAX_WAKEUP_PREVIEW_CHARS);
    let stderr_source = if !exec.stderr.trim().is_empty() {
        exec.stderr.as_str()
    } else {
        exec.spawn_error.as_deref().unwrap_or("")
    };
    let stderr_preview = sanitize_check_snippet(stderr_source, MAX_WAKEUP_PREVIEW_CHARS);
    InitialCheckResult {
        exit_code: exec.exit_code,
        timed_out: exec.timed_out,
        stdout_preview,
        stderr_preview,
        matched,
    }
}

fn capture_bounded_outputs(raw_stdout: &[u8], raw_stderr: &[u8]) -> (String, String) {
    let stdout_lossy = String::from_utf8_lossy(raw_stdout);
    let stderr_lossy = String::from_utf8_lossy(raw_stderr);
    let stdout_trimmed = stdout_lossy.trim_end_matches(['\r', '\n']);
    let stderr_trimmed = stderr_lossy.trim_end_matches(['\r', '\n']);

    if stdout_trimmed.len() + stderr_trimmed.len() <= MAX_CHECK_OUTPUT_BYTES {
        return (stdout_trimmed.to_string(), stderr_trimmed.to_string());
    }

    let stderr_budget = if stdout_trimmed.is_empty() {
        MAX_CHECK_OUTPUT_BYTES
    } else {
        stderr_trimmed.len().min(MAX_CHECK_OUTPUT_BYTES / 4)
    };
    let stdout_budget = MAX_CHECK_OUTPUT_BYTES.saturating_sub(stderr_budget);
    (
        truncate_utf8_bytes(stdout_trimmed, stdout_budget),
        truncate_utf8_bytes(stderr_trimmed, stderr_budget),
    )
}

async fn resolve_check_cwd(db: &Db, wakeup: &CaptainWakeup) -> Option<String> {
    if let Some(cwd) = wakeup
        .check_cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(cwd.to_string());
    }

    let session_dir: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(TRIM(s.worktree_path), ''), NULLIF(TRIM(p.working_dir), ''))
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.id = ?",
    )
    .bind(&wakeup.session_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();

    if let Some(dir) = session_dir.filter(|s| !s.trim().is_empty()) {
        return Some(dir);
    }

    std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(str::to_string))
}

async fn run_wakeup_pre_check(
    check_command: &str,
    cwd: Option<&str>,
    timeout_secs: i64,
) -> RawPreCheckExecution {
    let clamped_timeout = timeout_secs.clamp(
        MIN_WAKEUP_CHECK_TIMEOUT_SECONDS,
        MAX_WAKEUP_CHECK_TIMEOUT_SECONDS,
    ) as u64;

    #[cfg(target_os = "windows")]
    let mut cmd = {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", check_command]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", check_command]);
        c
    };

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("Failed to spawn pre-check command: {}", err);
            let mut hasher = Sha256::new();
            hasher.update(b"__spawn_error__:");
            hasher.update(msg.as_bytes());
            return RawPreCheckExecution {
                exit_code: None,
                timed_out: false,
                spawn_error: Some(msg),
                stdout: String::new(),
                stderr: String::new(),
                output_hash: hex::encode(hasher.finalize()),
            };
        }
    };

    match tokio::time::timeout(Duration::from_secs(clamped_timeout), child.wait_with_output()).await
    {
        Ok(Ok(output)) => {
            let mut hasher = Sha256::new();
            hasher.update(&output.stdout);
            hasher.update(b"\0");
            hasher.update(&output.stderr);
            let output_hash = hex::encode(hasher.finalize());
            let (stdout, stderr) = capture_bounded_outputs(&output.stdout, &output.stderr);
            RawPreCheckExecution {
                exit_code: output.status.code(),
                timed_out: false,
                spawn_error: None,
                stdout,
                stderr,
                output_hash,
            }
        }
        Ok(Err(err)) => {
            let msg = format!("Pre-check command I/O error: {}", err);
            let mut hasher = Sha256::new();
            hasher.update(b"__io_error__:");
            hasher.update(msg.as_bytes());
            RawPreCheckExecution {
                exit_code: None,
                timed_out: false,
                spawn_error: Some(msg),
                stdout: String::new(),
                stderr: String::new(),
                output_hash: hex::encode(hasher.finalize()),
            }
        }
        Err(_) => {
            // `child.wait_with_output()` future was dropped on timeout; `kill_on_drop(true)`
            // terminates the child process immediately so it never leaks.
            let msg = format!("Pre-check command timed out after {}s", clamped_timeout);
            let mut hasher = Sha256::new();
            hasher.update(b"__timeout__:");
            hasher.update(clamped_timeout.to_string().as_bytes());
            RawPreCheckExecution {
                exit_code: None,
                timed_out: true,
                spawn_error: Some(msg),
                stdout: String::new(),
                stderr: String::new(),
                output_hash: hex::encode(hasher.finalize()),
            }
        }
    }
}

fn evaluate_wake_on(
    wake_on: &str,
    exec: &RawPreCheckExecution,
    previous_hash: Option<&str>,
) -> bool {
    match wake_on {
        CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO => {
            exec.timed_out || exec.spawn_error.is_some() || exec.exit_code != Some(0)
        }
        CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED => match previous_hash {
            Some(prev) => prev != exec.output_hash,
            None => false,
        },
        _ => !exec.timed_out && exec.spawn_error.is_none() && exec.exit_code == Some(0),
    }
}

fn conditional_reschedule_interval_secs(row: &CaptainWakeup) -> i64 {
    if let Some(interval) = row.interval_seconds {
        return interval.clamp(MIN_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_INTERVAL_SECONDS);
    }
    let inferred = (row.fire_at - row.updated_at).num_seconds();
    if (MIN_WAKEUP_INTERVAL_SECONDS..=MAX_WAKEUP_INTERVAL_SECONDS).contains(&inferred) {
        inferred
    } else {
        DEFAULT_CONDITIONAL_FALLBACK_INTERVAL_SECONDS
    }
}

struct EvaluatedDueWakeups {
    claimed: Vec<ClaimedCaptainWakeup>,
    silently_rescheduled_sessions: Vec<String>,
}

async fn evaluate_due_captain_wakeups(
    db: &Db,
    now: DateTime<Utc>,
) -> Result<EvaluatedDueWakeups, String> {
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
    let mut silently_rescheduled_sessions = Vec::new();

    for mut row in due_rows {
        if let Some(ref check_cmd) = row.check_command.clone() {
            let wake_on = row
                .wake_on
                .clone()
                .unwrap_or_else(|| CAPTAIN_WAKEUP_WAKE_ON_EXIT_0.to_string());
            let max_checks = row.max_checks.unwrap_or(DEFAULT_WAKEUP_MAX_CHECKS);
            let timeout_secs = row
                .check_timeout_seconds
                .unwrap_or(DEFAULT_WAKEUP_CHECK_TIMEOUT_SECONDS);
            let cwd = resolve_check_cwd(db, &row).await;
            let exec = run_wakeup_pre_check(check_cmd, cwd.as_deref(), timeout_secs).await;

            let next_check_count = row.check_count + 1;
            let matched = evaluate_wake_on(&wake_on, &exec, row.last_check_output_hash.as_deref());
            let exhausted = !matched && next_check_count >= max_checks;
            let last_stderr = extract_last_check_stderr(&exec);

            if !matched && !exhausted {
                let reschedule_secs = conditional_reschedule_interval_secs(&row);
                let next_fire_at = now + chrono::Duration::seconds(reschedule_secs);
                let res = sqlx::query(
                    "UPDATE captain_wakeups
                     SET check_count = ?, last_check_output_hash = ?,
                         last_check_exit_code = ?, last_check_stderr = ?,
                         fire_at = ?, updated_at = ?
                     WHERE id = ? AND status = ? AND fire_at <= ?",
                )
                .bind(next_check_count)
                .bind(&exec.output_hash)
                .bind(exec.exit_code)
                .bind(&last_stderr)
                .bind(next_fire_at)
                .bind(now)
                .bind(&row.id)
                .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
                .bind(now)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;

                if res.rows_affected() == 1 {
                    silently_rescheduled_sessions.push(row.session_id.clone());
                }
                continue;
            }

            let next_fire_count = row.fire_count + 1;
            let should_reschedule = matched
                && row.interval_seconds.is_some()
                && row.max_fires.is_some_and(|max| next_fire_count < max)
                && next_check_count < max_checks;

            let pre_check_result = WakeupPreCheckResult {
                status: if matched {
                    "matched".to_string()
                } else {
                    "exhausted".to_string()
                },
                wake_on,
                exit_code: exec.exit_code,
                timed_out: exec.timed_out,
                spawn_error: exec.spawn_error,
                check_count: next_check_count,
                max_checks,
                stdout: exec.stdout,
                stderr: exec.stderr,
                output_hash: exec.output_hash.clone(),
            };

            if should_reschedule {
                let interval_secs = row.interval_seconds.unwrap_or(MIN_WAKEUP_INTERVAL_SECONDS);
                let next_fire_at = now + chrono::Duration::seconds(interval_secs);
                let res = sqlx::query(
                    "UPDATE captain_wakeups
                     SET fire_count = ?, check_count = ?, last_check_output_hash = ?,
                         last_check_exit_code = ?, last_check_stderr = ?,
                         fire_at = ?, last_fired_at = ?, updated_at = ?, status = ?
                     WHERE id = ? AND status = ? AND fire_at <= ?",
                )
                .bind(next_fire_count)
                .bind(next_check_count)
                .bind(&exec.output_hash)
                .bind(exec.exit_code)
                .bind(&last_stderr)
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
                    row.check_count = next_check_count;
                    row.last_check_output_hash = Some(exec.output_hash);
                    row.last_check_exit_code = exec.exit_code;
                    row.last_check_stderr = last_stderr;
                    row.fire_at = next_fire_at;
                    row.last_fired_at = Some(now);
                    row.updated_at = now;
                    row.status = CAPTAIN_WAKEUP_STATUS_PENDING.to_string();
                    claimed.push(ClaimedCaptainWakeup {
                        wakeup: row,
                        fired_at: now,
                        rescheduled: true,
                        pre_check: Some(pre_check_result),
                    });
                }
            } else {
                let res = sqlx::query(
                    "UPDATE captain_wakeups
                     SET fire_count = ?, check_count = ?, last_check_output_hash = ?,
                         last_check_exit_code = ?, last_check_stderr = ?,
                         last_fired_at = ?, updated_at = ?, status = ?
                     WHERE id = ? AND status = ? AND fire_at <= ?",
                )
                .bind(next_fire_count)
                .bind(next_check_count)
                .bind(&exec.output_hash)
                .bind(exec.exit_code)
                .bind(&last_stderr)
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
                    row.check_count = next_check_count;
                    row.last_check_output_hash = Some(exec.output_hash);
                    row.last_check_exit_code = exec.exit_code;
                    row.last_check_stderr = last_stderr;
                    row.last_fired_at = Some(now);
                    row.updated_at = now;
                    row.status = CAPTAIN_WAKEUP_STATUS_FIRED.to_string();
                    claimed.push(ClaimedCaptainWakeup {
                        wakeup: row,
                        fired_at: now,
                        rescheduled: false,
                        pre_check: Some(pre_check_result),
                    });
                }
            }
            continue;
        }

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
                    pre_check: None,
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
                    pre_check: None,
                });
            }
        }
    }

    Ok(EvaluatedDueWakeups {
        claimed,
        silently_rescheduled_sessions,
    })
}

/// Atomically claim all `pending` Captain wakeups with `fire_at <= now`.
/// Conditional wakeups run their local `check_command` first: if unmatched and
/// `check_count < max_checks`, they silently reschedule in SQLite without
/// producing a `ClaimedCaptainWakeup` (zero ACP calls / zero LLM tokens).
/// One-shot wakeups (or recurring wakeups reaching `max_fires`) are marked `fired`.
/// Recurring wakeups with remaining fires advance `fire_count` and reschedule
/// `fire_at = now + interval_seconds` while remaining `pending`.
pub async fn claim_due_captain_wakeups(
    db: &Db,
    now: DateTime<Utc>,
) -> Result<Vec<ClaimedCaptainWakeup>, String> {
    Ok(evaluate_due_captain_wakeups(db, now).await?.claimed)
}

fn format_claimed_wakeup_summary(claimed: &ClaimedCaptainWakeup) -> String {
    let mut meta = Vec::new();
    if let Some(ref key) = claimed.wakeup.dedupe_key {
        meta.push(format!("dedupeKey={}", key));
    }
    if let Some(max) = claimed.wakeup.max_fires {
        meta.push(format!("fire={}/{}", claimed.wakeup.fire_count, max));
    } else if claimed.wakeup.interval_seconds.is_some() && claimed.pre_check.is_none() {
        meta.push(format!("fire={}", claimed.wakeup.fire_count));
    }
    if claimed.rescheduled {
        meta.push(format!("nextFireAt={}", claimed.wakeup.fire_at.to_rfc3339()));
    }
    if let Some(ref check) = claimed.pre_check {
        meta.push(format!("preCheck={}", check.status));
        meta.push(format!("wakeOn={}", check.wake_on));
        meta.push(format!("checks={}/{}", check.check_count, check.max_checks));
        if check.timed_out {
            meta.push("exit=timeout".to_string());
        } else if let Some(code) = check.exit_code {
            meta.push(format!("exitCode={}", code));
        } else {
            meta.push("exit=spawn_error".to_string());
        }
    }

    let mut summary = if meta.is_empty() {
        claimed.wakeup.reason.clone()
    } else {
        format!("{} [{}]", claimed.wakeup.reason, meta.join(", "))
    };

    if let Some(ref check) = claimed.pre_check {
        if let Some(ref err) = check.spawn_error {
            summary.push_str(&format!("\nPre-check error: {}", err));
        }
        if !check.stdout.is_empty() {
            summary.push_str(&format!("\nPre-check stdout:\n{}", check.stdout));
        }
        if !check.stderr.is_empty() {
            summary.push_str(&format!("\nPre-check stderr:\n{}", check.stderr));
        }
    }

    summary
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
    let evaluated = evaluate_due_captain_wakeups(db, now).await?;
    for session_id in &evaluated.silently_rescheduled_sessions {
        emit_captain_wakeups_updated(sink, session_id);
    }
    let claimed = evaluated.claimed;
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
    let check_command = args
        .get("checkCommand")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let check_cwd = args
        .get("checkCwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let wake_on = args
        .get("wakeOn")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let max_checks = args.get("maxChecks").and_then(Value::as_i64);
    let check_timeout_seconds = args.get("checkTimeoutSeconds").and_then(Value::as_i64);
    let validate = args.get("validate").and_then(Value::as_bool);

    let scheduled = schedule_captain_wakeup_with_validation(
        db,
        session_id,
        ScheduleCaptainWakeupInput {
            delay_seconds,
            reason,
            dedupe_key,
            interval_seconds,
            max_fires,
            check_command,
            check_cwd,
            wake_on,
            max_checks,
            check_timeout_seconds,
            validate,
        },
    )
    .await
    .map_err(AppControlError::invalid_params)?;

    emit_captain_wakeups_updated(sink, session_id);

    let wakeup = scheduled.wakeup;
    let mut payload = json!({
        "id": wakeup.id,
        "sessionId": wakeup.session_id,
        "fireAt": wakeup.fire_at.to_rfc3339(),
        "status": wakeup.status,
        "reason": wakeup.reason,
        "dedupeKey": wakeup.dedupe_key,
        "intervalSeconds": wakeup.interval_seconds,
        "maxFires": wakeup.max_fires,
        "fireCount": wakeup.fire_count,
        "checkCommand": wakeup.check_command,
        "checkCwd": wakeup.check_cwd,
        "wakeOn": wakeup.wake_on,
        "lastCheckOutputHash": wakeup.last_check_output_hash,
        "checkCount": wakeup.check_count,
        "maxChecks": wakeup.max_checks,
        "checkTimeoutSeconds": wakeup.check_timeout_seconds,
        "lastCheckExitCode": wakeup.last_check_exit_code,
        "lastCheckStderr": wakeup.last_check_stderr,
    });
    if let Some(initial_check) = scheduled.initial_check {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("initialCheck".to_string(), json!(initial_check));
        }
    }
    Ok(payload)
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
