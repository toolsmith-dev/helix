use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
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
    CaptainWakeup, Session, CAPTAIN_DELEGATION_STATUS_SUPERSEDED,
    CAPTAIN_WAKEUP_STATUS_CANCELLED, CAPTAIN_WAKEUP_STATUS_FIRED, CAPTAIN_WAKEUP_STATUS_PENDING,
    CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED, CAPTAIN_WAKEUP_WAKE_ON_EXIT_0,
    CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO, CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED,
    SESSION_KIND_CAPTAIN, SESSION_KIND_PLANNING,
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
/// Built-in child-liveness heartbeat defaults and bounds.
pub const DEFAULT_HEARTBEAT_INTERVAL_SECONDS: i64 = 300;
pub const DEFAULT_HEARTBEAT_STALE_AFTER_SECONDS: i64 = 1800;
pub const MIN_HEARTBEAT_STALE_AFTER_SECONDS: i64 = 60;
pub const MAX_HEARTBEAT_STALE_AFTER_SECONDS: i64 = 86_400;
pub const DEFAULT_HEARTBEAT_COOLDOWN_SECONDS: i64 = 1800;
pub const MIN_HEARTBEAT_COOLDOWN_SECONDS: i64 = 60;
pub const MAX_HEARTBEAT_COOLDOWN_SECONDS: i64 = 86_400;
pub const MAX_CHECK_OUTPUT_BYTES: usize = 2048;
pub const MAX_WAKEUP_LAST_STDERR_CHARS: usize = 200;
pub const MAX_WAKEUP_PREVIEW_CHARS: usize = 400;
/// Maximum number of concurrent active (pending) wakeups per non-Captain session.
pub const MAX_NORMAL_SESSION_ACTIVE_WAKEUPS: usize = 5;

const WAKEUP_SELECT_COLUMNS: &str = "id, session_id, dedupe_key, reason, fire_at, interval_seconds, max_fires, fire_count, status, created_at, updated_at, last_fired_at, check_command, check_cwd, wake_on, last_check_output_hash, check_count, max_checks, check_timeout_seconds, last_check_exit_code, last_check_stderr, stale_after_seconds, cooldown_seconds, heartbeat_snapshot, heartbeat_notified_key, heartbeat_notified_at";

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
    #[serde(default)]
    pub stale_after_seconds: Option<i64>,
    #[serde(default)]
    pub cooldown_seconds: Option<i64>,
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
    pub stale_after_seconds: Option<i64>,
    #[serde(default)]
    pub cooldown_seconds: Option<i64>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainChildFingerprint {
    pub session_id: String,
    pub is_running: bool,
    pub pending_permission_count: usize,
    pub pending_question: bool,
    pub last_updated_at: String,
    pub last_event_seq: i64,
    pub completion_state: Option<String>,
    pub completion_error: Option<String>,
    pub failure_category: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatChildChange {
    pub session_id: String,
    pub changes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatStaleChild {
    pub session_id: String,
    pub idle_seconds: i64,
    pub threshold_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatErrorChild {
    pub session_id: String,
    pub completion_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_category: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatWakeDetails {
    pub snapshot_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_snapshot_hash: Option<String>,
    pub conditions: Vec<String>,
    pub child_count: usize,
    #[serde(default)]
    pub added_children: Vec<String>,
    #[serde(default)]
    pub removed_children: Vec<String>,
    #[serde(default)]
    pub changed_children: Vec<HeartbeatChildChange>,
    #[serde(default)]
    pub stale_children: Vec<HeartbeatStaleChild>,
    #[serde(default)]
    pub error_children: Vec<HeartbeatErrorChild>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedCaptainWakeup {
    pub wakeup: CaptainWakeup,
    pub fired_at: DateTime<Utc>,
    pub rescheduled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_check: Option<WakeupPreCheckResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heartbeat: Option<HeartbeatWakeDetails>,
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
        Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED) => {
            Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED.to_string())
        }
        Some(other) => {
            return Err(format!(
                "Invalid wakeOn '{}'. Expected 'exit_0', 'exit_nonzero', 'output_changed', or 'child_state_changed'",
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

    if let Some(stale) = options.stale_after_seconds {
        if !(MIN_HEARTBEAT_STALE_AFTER_SECONDS..=MAX_HEARTBEAT_STALE_AFTER_SECONDS)
            .contains(&stale)
        {
            return Err(format!(
                "staleAfterSeconds must be between {} and {} seconds",
                MIN_HEARTBEAT_STALE_AFTER_SECONDS, MAX_HEARTBEAT_STALE_AFTER_SECONDS
            ));
        }
    }

    if let Some(cooldown) = options.cooldown_seconds {
        if !(MIN_HEARTBEAT_COOLDOWN_SECONDS..=MAX_HEARTBEAT_COOLDOWN_SECONDS)
            .contains(&cooldown)
        {
            return Err(format!(
                "cooldownSeconds must be between {} and {} seconds",
                MIN_HEARTBEAT_COOLDOWN_SECONDS, MAX_HEARTBEAT_COOLDOWN_SECONDS
            ));
        }
    }

    if wake_on.as_deref() == Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED) {
        if check_command.is_some() {
            return Err(
                "wakeOn 'child_state_changed' is a built-in child liveness heartbeat and cannot be combined with checkCommand"
                    .to_string(),
            );
        }
        if check_cwd.is_some()
            || options.max_checks.is_some()
            || options.check_timeout_seconds.is_some()
        {
            return Err(
                "checkCwd, maxChecks, and checkTimeoutSeconds are not valid with wakeOn 'child_state_changed'"
                    .to_string(),
            );
        }
        return Ok(ConditionalWakeupOptions {
            check_command: None,
            check_cwd: None,
            wake_on: Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED.to_string()),
            max_checks: None,
            check_timeout_seconds: None,
            stale_after_seconds: Some(
                options
                    .stale_after_seconds
                    .unwrap_or(DEFAULT_HEARTBEAT_STALE_AFTER_SECONDS),
            ),
            cooldown_seconds: Some(
                options
                    .cooldown_seconds
                    .unwrap_or(DEFAULT_HEARTBEAT_COOLDOWN_SECONDS),
            ),
        });
    }

    if options.stale_after_seconds.is_some() || options.cooldown_seconds.is_some() {
        return Err(
            "staleAfterSeconds and cooldownSeconds are only valid with wakeOn 'child_state_changed'"
                .to_string(),
        );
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
        stale_after_seconds: None,
        cooldown_seconds: None,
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
            stale_after_seconds: input.stale_after_seconds,
            cooldown_seconds: input.cooldown_seconds,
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
    let interval_seconds = match (interval_seconds, conditional.wake_on.as_deref()) {
        (None, Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED)) => {
            let settings = crate::ui_preferences::get_ui_settings(db).await;
            Some(settings.captain_heartbeat_interval_seconds as i64)
        }
        (other, _) => other,
    };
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
            last_check_exit_code, last_check_stderr,
            stale_after_seconds, cooldown_seconds,
            heartbeat_snapshot, heartbeat_notified_key, heartbeat_notified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?, ?, NULL, 0, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL)",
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
    .bind(conditional.stale_after_seconds)
    .bind(conditional.cooldown_seconds)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    // Ensure a workstream with an active armed wakeup is never left archived in Completed.
    sqlx::query(
        "UPDATE sessions
         SET workstream_dismissed_at = NULL
         WHERE id = ? AND workstream_dismissed_at IS NOT NULL",
    )
    .bind(session_id)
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
        stale_after_seconds: conditional.stale_after_seconds,
        cooldown_seconds: conditional.cooldown_seconds,
        heartbeat_snapshot: None,
        heartbeat_notified_key: None,
        heartbeat_notified_at: None,
    })
}

/// List all active `pending` wakeups for a session, ordered soonest-first.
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

/// Returns `true` if `session_id` currently has at least one `pending` wakeup armed.
pub async fn has_pending_wakeup(db: &Db, session_id: &str) -> Result<bool, String> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(1) FROM captain_wakeups WHERE session_id = ? AND status = ?",
    )
    .bind(session_id)
    .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

/// Cancel all `pending` wakeups belonging to any of `session_ids` (used on session deletion).
pub async fn cancel_all_pending_wakeups_for_sessions(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_ids: &[String],
) -> Result<u64, String> {
    if session_ids.is_empty() {
        return Ok(0);
    }
    let now = Utc::now();
    let mut total_cancelled = 0u64;
    for sid in session_ids {
        let trimmed = sid.trim();
        if trimmed.is_empty() {
            continue;
        }
        let res = sqlx::query(
            "UPDATE captain_wakeups
             SET status = ?, updated_at = ?
             WHERE session_id = ? AND status = ?",
        )
        .bind(CAPTAIN_WAKEUP_STATUS_CANCELLED)
        .bind(now)
        .bind(trimmed)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        if res.rows_affected() > 0 {
            total_cancelled += res.rows_affected();
            emit_captain_wakeups_updated(sink, trimmed);
        }
    }
    Ok(total_cancelled)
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

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn is_error_completion_state(state: &str) -> bool {
    matches!(
        state.trim().to_ascii_lowercase().as_str(),
        "failed" | "error" | "credits_exceeded" | "quota_exceeded"
    )
}

fn is_terminal_completion_state(state: &str) -> bool {
    let trimmed = state.trim();
    !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("running")
}

fn option_value(raw: Option<&str>) -> String {
    raw.map(|s| format!("\"{}\"", s)).unwrap_or_else(|| "none".to_string())
}

fn diff_child_fingerprints(
    prev: &CaptainChildFingerprint,
    cur: &CaptainChildFingerprint,
) -> Vec<String> {
    let mut changes = Vec::new();
    if prev.is_running != cur.is_running {
        changes.push(format!(
            "isRunning: {} -> {}",
            prev.is_running, cur.is_running
        ));
    }
    if prev.pending_permission_count != cur.pending_permission_count {
        changes.push(format!(
            "pendingPermissionCount: {} -> {}",
            prev.pending_permission_count, cur.pending_permission_count
        ));
    }
    if prev.pending_question != cur.pending_question {
        changes.push(format!(
            "pendingQuestion: {} -> {}",
            prev.pending_question, cur.pending_question
        ));
    }
    if prev.last_updated_at != cur.last_updated_at {
        changes.push(format!(
            "lastUpdatedAt: {} -> {}",
            prev.last_updated_at, cur.last_updated_at
        ));
    }
    if prev.last_event_seq != cur.last_event_seq {
        changes.push(format!(
            "lastEventSeq: {} -> {}",
            prev.last_event_seq, cur.last_event_seq
        ));
    }
    if prev.completion_state != cur.completion_state {
        changes.push(format!(
            "completionState: {} -> {}",
            option_value(prev.completion_state.as_deref()),
            option_value(cur.completion_state.as_deref())
        ));
    }
    if prev.completion_error != cur.completion_error {
        changes.push(format!(
            "completionError: {} -> {}",
            option_value(prev.completion_error.as_deref()),
            option_value(cur.completion_error.as_deref())
        ));
    }
    if prev.failure_category != cur.failure_category {
        changes.push(format!(
            "failureCategory: {} -> {}",
            option_value(prev.failure_category.as_deref()),
            option_value(cur.failure_category.as_deref())
        ));
    }
    changes
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    if raw.chars().count() <= max_chars {
        return raw.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let prefix: String = raw.chars().take(keep).collect();
    format!("{}…", prefix)
}

/// Compute a stable, sorted fingerprint of a Captain's child sessions.
///
/// Includes direct child workstreams plus delegated Project Captain sessions.
/// Runtime-only signals (`active_turns`, governor in-flight/queue state, pending
/// permissions, `CaptainManager` turns) are incorporated when an `AcpSessionManager`
/// is available; the persistence/scheduler path always supplies one.
pub async fn compute_captain_child_fingerprints(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    captain_session_id: &str,
) -> Result<Vec<CaptainChildFingerprint>, String> {
    let mut children: Vec<Session> = sqlx::query_as::<_, Session>(
        "SELECT * FROM sessions
         WHERE parent_session_id = ? AND LOWER(session_kind) != ?
         ORDER BY id ASC",
    )
    .bind(captain_session_id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let delegated_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT project_captain_session_id FROM captain_delegations
         WHERE workspace_captain_session_id = ? AND status != ?",
    )
    .bind(captain_session_id)
    .bind(CAPTAIN_DELEGATION_STATUS_SUPERSEDED)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    let mut seen: HashSet<String> = children.iter().map(|s| s.id.clone()).collect();
    for pc_id in delegated_ids {
        if !seen.insert(pc_id.clone()) {
            continue;
        }
        if let Ok(session) = crate::service::get_session(db, pc_id).await {
            children.push(session);
        }
    }
    children.sort_by(|a, b| a.id.cmp(&b.id));
    if children.is_empty() {
        return Ok(Vec::new());
    }

    let mut active_ids: HashSet<String> = HashSet::new();
    let mut active_turn_started_ms: HashMap<String, i64> = HashMap::new();
    let mut queued_sessions: HashSet<String> = HashSet::new();
    let mut pending_permission_counts: HashMap<String, usize> = HashMap::new();
    let mut captain_manager: Option<&crate::captain::CaptainManager> = None;

    if let Some(acp) = acp_manager {
        if let Ok(map) = acp.active_turns.lock() {
            for (sid, entry) in map.iter() {
                active_ids.insert(sid.clone());
                active_turn_started_ms.insert(sid.clone(), entry.started_at_ms);
            }
        }
        active_ids.extend(acp.workstream_governor.in_flight_session_ids());
        queued_sessions.extend(acp.workstream_governor.queued_by_session().into_keys());
        {
            let perms = acp.pending_permissions.lock().await;
            for perm in perms.values() {
                *pending_permission_counts
                    .entry(perm.session_id.clone())
                    .or_insert(0) += 1;
                if let Some(parent_id) = perm
                    .event_payload
                    .get("parentSessionId")
                    .and_then(Value::as_str)
                {
                    if !parent_id.is_empty() && parent_id != perm.session_id {
                        *pending_permission_counts
                            .entry(parent_id.to_string())
                            .or_insert(0) += 1;
                    }
                }
            }
        }
        captain_manager = Some(acp.captain_manager.as_ref());
    }

    let active_teamwork_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM teamwork_runs
         WHERE status IN ('planning', 'running', 'synthesizing')",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();
    active_ids.extend(active_teamwork_sessions.iter().cloned());

    let pending_question_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM pending_session_questions",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();

    let child_ids: Vec<String> = children.iter().map(|c| c.id.clone()).collect();
    let placeholders = vec!["?"; child_ids.len()].join(", ");
    let nested_sql = format!(
        "SELECT id, parent_session_id FROM sessions
         WHERE parent_session_id IN ({}) AND LOWER(session_kind) != ?",
        placeholders
    );
    let mut nested_query = sqlx::query_as::<_, (String, Option<String>)>(&nested_sql);
    for cid in &child_ids {
        nested_query = nested_query.bind(cid);
    }
    nested_query = nested_query.bind(SESSION_KIND_PLANNING);
    let mut nested_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for (nested_id, parent_opt) in nested_query.fetch_all(db).await.unwrap_or_default() {
        if let Some(parent_id) = parent_opt {
            nested_by_parent
                .entry(parent_id)
                .or_default()
                .push(nested_id);
        }
    }

    let mut out = Vec::with_capacity(children.len());
    for child in children {
        let id = child.id.clone();
        let is_project_captain = child.session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN);
        let nested = nested_by_parent.get(&id);
        let nested_active = nested.is_some_and(|ids| {
            ids.iter().any(|nid| {
                active_ids.contains(nid)
                    || active_teamwork_sessions.contains(nid)
                    || captain_manager.is_some_and(|mgr| mgr.is_in_turn(nid))
            })
        });
        let in_turn = captain_manager.is_some_and(|mgr| mgr.is_in_turn(&id));
        let is_running = !queued_sessions.contains(&id)
            && (active_ids.contains(&id)
                || active_teamwork_sessions.contains(&id)
                || in_turn
                || (is_project_captain && nested_active));
        let pending_permission_count = pending_permission_counts.get(&id).copied().unwrap_or(0);
        let pending_question = pending_question_sessions.contains(&id)
            || (is_project_captain
                && nested.is_some_and(|ids| {
                    ids.iter()
                        .any(|nid| pending_question_sessions.contains(nid))
                }));
        let last_event_seq: i64 = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE session_id = ?",
        )
        .bind(&id)
        .fetch_one(db)
        .await
        .unwrap_or(0);
        let mut last_activity = child.updated_at;
        if let Some(&started_ms) = active_turn_started_ms.get(&id) {
            if started_ms > 0 {
                if let Some(started) = Utc.timestamp_millis_opt(started_ms).single() {
                    if started > last_activity {
                        last_activity = started;
                    }
                }
            }
        }
        let (completion_state, completion_error, failure_category) =
            match acp_manager.and_then(|acp| acp.get_completion_state(&id)) {
                Some(record) => (
                    Some(record.state),
                    record.error,
                    record.failure_category,
                ),
                None => (
                    child.completion_state.clone(),
                    child.completion_error.clone(),
                    child.failure_category.clone(),
                ),
            };
        out.push(CaptainChildFingerprint {
            session_id: id,
            is_running,
            pending_permission_count,
            pending_question,
            last_updated_at: last_activity.to_rfc3339_opts(SecondsFormat::Millis, true),
            last_event_seq,
            completion_state,
            completion_error,
            failure_category,
        });
    }
    Ok(out)
}

fn build_heartbeat_summary(
    added: &[String],
    removed: &[String],
    changed: &[HeartbeatChildChange],
    stale: &[HeartbeatStaleChild],
    errors: &[HeartbeatErrorChild],
) -> String {
    let mut parts = Vec::new();
    for sid in added {
        parts.push(format!("child {} added", sid));
    }
    for sid in removed {
        parts.push(format!("child {} removed", sid));
    }
    for change in changed {
        if change.changes.is_empty() {
            parts.push(format!("child {} changed", change.session_id));
        } else {
            parts.push(format!(
                "child {} changed ({})",
                change.session_id,
                change.changes.join(", ")
            ));
        }
    }
    for stale_child in stale {
        parts.push(format!(
            "child {} stale: running with no progress for {}s (threshold {}s)",
            stale_child.session_id, stale_child.idle_seconds, stale_child.threshold_seconds
        ));
    }
    for error_child in errors {
        let mut detail = format!(
            "child {} error: completionState={}",
            error_child.session_id, error_child.completion_state
        );
        if let Some(category) = &error_child.failure_category {
            detail.push_str(&format!(", failureCategory={}", category));
        }
        if let Some(err) = &error_child.completion_error {
            let trimmed = err.trim();
            if !trimmed.is_empty() {
                detail.push_str(&format!(", error=\"{}\"", truncate_chars(trimmed, 200)));
            }
        }
        parts.push(detail);
    }
    if parts.is_empty() {
        String::new()
    } else {
        truncate_chars(&parts.join("; "), 2000)
    }
}

async fn process_heartbeat_wakeup_row(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    mut row: CaptainWakeup,
    now: DateTime<Utc>,
) -> Result<Option<ClaimedCaptainWakeup>, String> {
    let interval_secs = row
        .interval_seconds
        .unwrap_or(DEFAULT_HEARTBEAT_INTERVAL_SECONDS)
        .clamp(MIN_WAKEUP_INTERVAL_SECONDS, MAX_WAKEUP_INTERVAL_SECONDS);
    let stale_after_seconds = row
        .stale_after_seconds
        .unwrap_or(DEFAULT_HEARTBEAT_STALE_AFTER_SECONDS)
        .clamp(MIN_HEARTBEAT_STALE_AFTER_SECONDS, MAX_HEARTBEAT_STALE_AFTER_SECONDS);
    let cooldown_seconds = row
        .cooldown_seconds
        .unwrap_or(DEFAULT_HEARTBEAT_COOLDOWN_SECONDS)
        .clamp(MIN_HEARTBEAT_COOLDOWN_SECONDS, MAX_HEARTBEAT_COOLDOWN_SECONDS);

    let current =
        compute_captain_child_fingerprints(db, acp_manager, &row.session_id).await?;
    let current_json = serde_json::to_string(&current).map_err(|e| e.to_string())?;
    let current_hash = sha256_hex(current_json.as_bytes());

    let previous: Option<Vec<CaptainChildFingerprint>> = row
        .heartbeat_snapshot
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<CaptainChildFingerprint>>(raw).ok());
    let previous_hash = previous.as_ref().map(|prev| {
        sha256_hex(serde_json::to_string(prev).unwrap_or_default().as_bytes())
    });

    let mut added_children = Vec::new();
    let mut removed_children = Vec::new();
    let mut changed_children = Vec::new();
    let mut completion_children: Vec<String> = Vec::new();

    if let Some(prev) = &previous {
        let prev_by_id: HashMap<&str, &CaptainChildFingerprint> = prev
            .iter()
            .map(|c| (c.session_id.as_str(), c))
            .collect();
        let cur_by_id: HashMap<&str, &CaptainChildFingerprint> = current
            .iter()
            .map(|c| (c.session_id.as_str(), c))
            .collect();
        for child in &current {
            match prev_by_id.get(child.session_id.as_str()) {
                None => {
                    added_children.push(child.session_id.clone());
                    if !child.is_running
                        && child
                            .completion_state
                            .as_deref()
                            .is_some_and(is_terminal_completion_state)
                    {
                        completion_children.push(child.session_id.clone());
                    }
                }
                Some(prev_child) => {
                    let changes = diff_child_fingerprints(prev_child, child);
                    if !changes.is_empty() {
                        if !child.is_running
                            && child
                                .completion_state
                                .as_deref()
                                .is_some_and(is_terminal_completion_state)
                            && prev_child.completion_state != child.completion_state
                        {
                            completion_children.push(child.session_id.clone());
                        }
                        changed_children.push(HeartbeatChildChange {
                            session_id: child.session_id.clone(),
                            changes,
                        });
                    }
                }
            }
        }
        for prev_child in prev {
            if !cur_by_id.contains_key(prev_child.session_id.as_str()) {
                removed_children.push(prev_child.session_id.clone());
            }
        }
    }
    let has_delta = previous.is_some()
        && (!added_children.is_empty()
            || !removed_children.is_empty()
            || !changed_children.is_empty());

    let stale_children: Vec<HeartbeatStaleChild> = current
        .iter()
        .filter(|child| child.is_running)
        .filter_map(|child| {
            let last = DateTime::parse_from_rfc3339(&child.last_updated_at)
                .ok()?
                .with_timezone(&Utc);
            let idle_seconds = (now - last).num_seconds();
            if idle_seconds > stale_after_seconds {
                Some(HeartbeatStaleChild {
                    session_id: child.session_id.clone(),
                    idle_seconds,
                    threshold_seconds: stale_after_seconds,
                })
            } else {
                None
            }
        })
        .collect();

    let error_children: Vec<HeartbeatErrorChild> = current
        .iter()
        .filter(|child| !child.is_running)
        .filter_map(|child| {
            let state = child.completion_state.as_deref()?;
            if is_error_completion_state(state) {
                Some(HeartbeatErrorChild {
                    session_id: child.session_id.clone(),
                    completion_state: state.to_string(),
                    completion_error: child.completion_error.clone(),
                    failure_category: child.failure_category.clone(),
                })
            } else {
                None
            }
        })
        .collect();

    let mut conditions = Vec::new();
    if has_delta {
        conditions.push("delta".to_string());
    }
    if !completion_children.is_empty() {
        conditions.push("completion".to_string());
    }
    if !stale_children.is_empty() {
        conditions.push("stale_running".to_string());
    }
    if !error_children.is_empty() {
        conditions.push("error".to_string());
    }
    let mut persistent_conditions = Vec::new();
    if !stale_children.is_empty() {
        persistent_conditions.push("stale_running");
    }
    if !error_children.is_empty() {
        persistent_conditions.push("error");
    }
    let trigger = has_delta
        || !completion_children.is_empty()
        || !stale_children.is_empty()
        || !error_children.is_empty();
    let notified_key = format!("{}|{}", current_hash, persistent_conditions.join(","));

    let suppressed = trigger
        && row.heartbeat_notified_key.as_deref() == Some(notified_key.as_str())
        && row
            .heartbeat_notified_at
            .is_some_and(|last| (now - last).num_seconds() < cooldown_seconds);

    let next_check_count = row.check_count + 1;
    let next_fire_at = now + chrono::Duration::seconds(interval_secs);

    if !trigger || suppressed {
        let res = if suppressed {
            sqlx::query(
                "UPDATE captain_wakeups
                 SET check_count = ?, fire_at = ?, updated_at = ?
                 WHERE id = ? AND status = ? AND fire_at <= ?",
            )
            .bind(next_check_count)
            .bind(next_fire_at)
            .bind(now)
            .bind(&row.id)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .bind(now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        } else {
            sqlx::query(
                "UPDATE captain_wakeups
                 SET check_count = ?, heartbeat_snapshot = ?, fire_at = ?, updated_at = ?
                 WHERE id = ? AND status = ? AND fire_at <= ?",
            )
            .bind(next_check_count)
            .bind(&current_json)
            .bind(next_fire_at)
            .bind(now)
            .bind(&row.id)
            .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
            .bind(now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
        };
        let _ = res;
        return Ok(None);
    }

    let summary = build_heartbeat_summary(
        &added_children,
        &removed_children,
        &changed_children,
        &stale_children,
        &error_children,
    );
    let details = HeartbeatWakeDetails {
        snapshot_hash: current_hash,
        previous_snapshot_hash: previous_hash,
        conditions: conditions.clone(),
        child_count: current.len(),
        added_children,
        removed_children,
        changed_children,
        stale_children,
        error_children,
        summary,
    };

    let next_fire_count = row.fire_count + 1;
    let should_reschedule = row
        .max_fires
        .map_or(true, |max| next_fire_count < max);

    if should_reschedule {
        let res = sqlx::query(
            "UPDATE captain_wakeups
             SET fire_count = ?, check_count = ?, heartbeat_snapshot = ?,
                 heartbeat_notified_key = ?, heartbeat_notified_at = ?,
                 fire_at = ?, last_fired_at = ?, updated_at = ?, status = ?
             WHERE id = ? AND status = ? AND fire_at <= ?",
        )
        .bind(next_fire_count)
        .bind(next_check_count)
        .bind(&current_json)
        .bind(&notified_key)
        .bind(now)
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
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        row.fire_count = next_fire_count;
        row.check_count = next_check_count;
        row.heartbeat_snapshot = Some(current_json);
        row.heartbeat_notified_key = Some(notified_key);
        row.heartbeat_notified_at = Some(now);
        row.fire_at = next_fire_at;
        row.last_fired_at = Some(now);
        row.updated_at = now;
        row.status = CAPTAIN_WAKEUP_STATUS_PENDING.to_string();
    } else {
        let res = sqlx::query(
            "UPDATE captain_wakeups
             SET fire_count = ?, check_count = ?, heartbeat_snapshot = ?,
                 heartbeat_notified_key = ?, heartbeat_notified_at = ?,
                 last_fired_at = ?, updated_at = ?, status = ?
             WHERE id = ? AND status = ? AND fire_at <= ?",
        )
        .bind(next_fire_count)
        .bind(next_check_count)
        .bind(&current_json)
        .bind(&notified_key)
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(CAPTAIN_WAKEUP_STATUS_FIRED)
        .bind(&row.id)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .bind(now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        row.fire_count = next_fire_count;
        row.check_count = next_check_count;
        row.heartbeat_snapshot = Some(current_json);
        row.heartbeat_notified_key = Some(notified_key);
        row.heartbeat_notified_at = Some(now);
        row.last_fired_at = Some(now);
        row.updated_at = now;
        row.status = CAPTAIN_WAKEUP_STATUS_FIRED.to_string();
    }

    Ok(Some(ClaimedCaptainWakeup {
        wakeup: row,
        fired_at: now,
        rescheduled: should_reschedule,
        pre_check: None,
        heartbeat: Some(details),
    }))
}

struct EvaluatedDueWakeups {
    claimed: Vec<ClaimedCaptainWakeup>,
    wakeup_guards: Vec<Option<crate::service::WakeupDispatchGuard>>,
    silently_rescheduled_sessions: Vec<String>,
}

async fn evaluate_due_captain_wakeups(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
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
    let mut wakeup_guards = Vec::new();
    let mut silently_rescheduled_sessions = Vec::new();

    for mut row in due_rows {
        if row.wake_on.as_deref() == Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED) {
            // While the loop guard is paused, leave heartbeat rows due and
            // untouched (no snapshot/fire_count/check_count advance) so the
            // child-state delta is claimed and delivered after resume instead
            // of being silently consumed.
            if acp_manager.is_some_and(|acp| {
                acp.captain_manager.is_loop_guard_paused(&row.session_id)
            }) {
                continue;
            }
            let session_id = row.session_id.clone();
            match process_heartbeat_wakeup_row(db, acp_manager, row, now).await? {
                Some(claimed_item) => {
                    claimed.push(claimed_item);
                    wakeup_guards.push(None);
                }
                None => silently_rescheduled_sessions.push(session_id),
            }
            continue;
        }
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

            // Acquire the in-flight dispatch guard BEFORE the DB status flips
            // from `pending` -> `fired` so reactive observers (e.g., Teamwork
            // `LocalWorkerExecutor`) never see a gap between claiming and
            // dispatching the wakeup turn.
            let dispatch_guard = acp_manager.map(|acp| acp.begin_wakeup_dispatch(&row.session_id));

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
                        heartbeat: None,
                    });
                    wakeup_guards.push(dispatch_guard);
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
                        heartbeat: None,
                    });
                    wakeup_guards.push(dispatch_guard);
                }
            }
            continue;
        }

        let next_fire_count = row.fire_count + 1;
        let should_reschedule = row.interval_seconds.is_some()
            && row.max_fires.map_or(true, |max| next_fire_count < max);
        let dispatch_guard = acp_manager.map(|acp| acp.begin_wakeup_dispatch(&row.session_id));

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
                    heartbeat: None,
                });
                wakeup_guards.push(dispatch_guard);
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
                    heartbeat: None,
                });
                wakeup_guards.push(dispatch_guard);
            }
        }
    }

    Ok(EvaluatedDueWakeups {
        claimed,
        wakeup_guards,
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
    Ok(evaluate_due_captain_wakeups(db, None, now).await?.claimed)
}

/// Same as [`claim_due_captain_wakeups`], but supplies the live `AcpSessionManager`
/// so heartbeat wakeups can inspect active turns, queued/in-flight launches, and
/// pending permissions. The background scheduler uses this path.
pub async fn claim_due_captain_wakeups_with_acp(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    now: DateTime<Utc>,
) -> Result<Vec<ClaimedCaptainWakeup>, String> {
    Ok(evaluate_due_captain_wakeups(db, acp_manager, now).await?.claimed)
}

pub fn format_claimed_wakeup_summary(claimed: &ClaimedCaptainWakeup) -> String {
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
    if let Some(ref heartbeat) = claimed.heartbeat {
        meta.push(format!(
            "heartbeat={}",
            heartbeat.conditions.join("+")
        ));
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
    if let Some(ref heartbeat) = claimed.heartbeat {
        if !heartbeat.summary.is_empty() {
            summary.push_str(&format!("\nHeartbeat: {}", heartbeat.summary));
        }
    }

    summary
}

/// Format the prompt dispatched to a normal (non-Captain) session when a scheduled
/// wakeup fires.
pub fn format_normal_session_wakeup_prompt(claimed: &ClaimedCaptainWakeup) -> String {
    let header = match claimed.wakeup.dedupe_key.as_deref() {
        Some(key) => format!("[Scheduled Wakeup ({})]", key),
        None => "[Scheduled Wakeup]".to_string(),
    };
    let summary = format_claimed_wakeup_summary(claimed);
    format!(
        "{}\nFired at: {}\n{}\n\nResume your task based on this scheduled wakeup.",
        header,
        claimed.fired_at.to_rfc3339(),
        summary
    )
}

/// Process one scheduler tick: claim due wakeups and deliver them.
///
/// - Captain sessions receive wakeups through their existing `[Captain Event Batch]` /
///   autonomous wakeup coalescer (which defers during active direct user turns).
/// - Normal (non-Captain) sessions receive a `[Scheduled Wakeup]` prompt dispatched
///   asynchronously via `service::send_prompt`.
pub async fn process_due_captain_wakeups_tick(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    now: DateTime<Utc>,
) -> Result<Vec<ClaimedCaptainWakeup>, String> {
    let EvaluatedDueWakeups {
        claimed,
        wakeup_guards,
        silently_rescheduled_sessions,
    } = evaluate_due_captain_wakeups(db, Some(acp_manager.as_ref()), now).await?;
    for session_id in &silently_rescheduled_sessions {
        emit_captain_wakeups_updated(sink, session_id);
    }
    for (item, dispatch_guard) in claimed.iter().zip(wakeup_guards.into_iter()) {
        let session_id = &item.wakeup.session_id;
        emit_captain_wakeups_updated(sink, session_id);

        if is_captain_session(db, session_id).await {
            drop(dispatch_guard);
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
                requeue_on_loop_guard: item.heartbeat.is_some(),
            };

            acp_manager
                .captain_manager
                .enqueue_child_event_durable(
                    db.clone(),
                    Arc::downgrade(acp_manager),
                    sink.cloned(),
                    event,
                )
                .await;
            continue;
        }

        // Normal (non-Captain) session: verify session still exists, then dispatch
        // a clear `[Scheduled Wakeup]` prompt asynchronously so we never block the
        // wakeup scheduler loop. Keep `dispatch_guard` alive until `send_prompt`
        // returns so Teamwork worker continuation loops stay paused cleanly.
        if crate::service::get_session(db, session_id.clone())
            .await
            .is_err()
        {
            drop(dispatch_guard);
            continue;
        }
        let prompt = format_normal_session_wakeup_prompt(item);
        let db_clone = db.clone();
        let acp_clone = Arc::clone(acp_manager);
        let sink_clone = sink.cloned();
        let session_id_clone = session_id.clone();
        tokio::spawn(async move {
            let _wakeup_guard = dispatch_guard;
            let _ = crate::service::send_prompt(
                sink_clone,
                &db_clone,
                &acp_clone,
                session_id_clone,
                prompt,
                None,
            )
            .await;
        });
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
    handle_session_schedule_wakeup(db, sink, session_id, true, args).await
}

/// Shared MCP handler for `app_schedule_wakeup` (normal or Captain sessions) and
/// `captain_schedule_wakeup` (Captain sessions).
///
/// For non-Captain sessions:
/// - Rejects Captain-only heartbeat options (`wakeOn: "child_state_changed"`,
///   `staleAfterSeconds`, `cooldownSeconds`).
/// - Enforces [`MAX_NORMAL_SESSION_ACTIVE_WAKEUPS`] concurrent pending wakeups
///   (replacing an existing pending wakeup with the same `dedupeKey` is allowed).
pub async fn handle_session_schedule_wakeup(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    is_captain: bool,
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
    let stale_after_seconds = args.get("staleAfterSeconds").and_then(Value::as_i64);
    let cooldown_seconds = args.get("cooldownSeconds").and_then(Value::as_i64);
    let validate = args.get("validate").and_then(Value::as_bool);

    if !is_captain {
        if wake_on.as_deref() == Some(CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED) {
            return Err(AppControlError::invalid_params(
                "wakeOn 'child_state_changed' is only available in Captain sessions.",
            ));
        }
        if stale_after_seconds.is_some() || cooldown_seconds.is_some() {
            return Err(AppControlError::invalid_params(
                "'staleAfterSeconds' and 'cooldownSeconds' are only available in Captain sessions.",
            ));
        }
        let pending = list_pending_captain_wakeups(db, session_id)
            .await
            .map_err(AppControlError::internal)?;
        let replacing_existing = dedupe_key.as_deref().is_some_and(|key| {
            pending
                .iter()
                .any(|w| w.dedupe_key.as_deref() == Some(key))
        });
        if !replacing_existing && pending.len() >= MAX_NORMAL_SESSION_ACTIVE_WAKEUPS {
            return Err(AppControlError::invalid_params(format!(
                "Session already has {} active wakeups (maximum {}). Cancel an existing wakeup or reuse a dedupeKey to replace one.",
                pending.len(),
                MAX_NORMAL_SESSION_ACTIVE_WAKEUPS
            )));
        }
    }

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
            stale_after_seconds,
            cooldown_seconds,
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
        "staleAfterSeconds": wakeup.stale_after_seconds,
        "cooldownSeconds": wakeup.cooldown_seconds,
        "heartbeatNotifiedAt": wakeup.heartbeat_notified_at,
    });
    if let Some(initial_check) = scheduled.initial_check {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("initialCheck".to_string(), json!(initial_check));
        }
    }
    Ok(payload)
}

/// List all active `pending` wakeups for a session and its direct child sessions,
/// ordered soonest-first.
pub async fn list_pending_captain_wakeups_with_children(
    db: &Db,
    session_id: &str,
) -> Result<Vec<CaptainWakeup>, String> {
    let sql = format!(
        "SELECT {} FROM captain_wakeups
         WHERE status = ?
           AND (
               session_id = ?
               OR session_id IN (SELECT id FROM sessions WHERE parent_session_id = ?)
           )
         ORDER BY fire_at ASC, created_at ASC",
        WAKEUP_SELECT_COLUMNS
    );
    sqlx::query_as::<_, CaptainWakeup>(&sql)
        .bind(CAPTAIN_WAKEUP_STATUS_PENDING)
        .bind(session_id)
        .bind(session_id)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())
}

async fn is_session_descendant_of(
    db: &Db,
    target: &crate::models::Session,
    ancestor_session_id: &str,
) -> bool {
    let mut current = target.parent_session_id.clone();
    let mut depth = 0;
    while let Some(parent_id) = current {
        if parent_id == ancestor_session_id {
            return true;
        }
        if depth >= 8 {
            break;
        }
        depth += 1;
        current = crate::service::get_session(db, parent_id)
            .await
            .ok()
            .and_then(|s| s.parent_session_id);
    }
    false
}

fn serialize_wakeup_with_session_title(
    wakeup: &CaptainWakeup,
    session_title: Option<&str>,
) -> Value {
    let mut val = serde_json::to_value(wakeup).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "sessionTitle".to_string(),
            session_title
                .map(|t| Value::String(t.to_string()))
                .unwrap_or(Value::Null),
        );
    }
    val
}

/// MCP handler for `captain_list_wakeups` / `app_list_wakeups` with optional
/// `sessionId` and `includeChildren` parameters.
///
/// - When `sessionId` is provided: lists active pending wakeups for that target
///   session (with `sessionId` and `sessionTitle` on each wakeup entry). When
///   `allow_any_session` is `false` (sandboxed `helix-wakeups`), only the calling
///   session itself or its descendants may be inspected.
/// - When `includeChildren: true` (and `sessionId` omitted): lists active pending
///   wakeups for the calling session AND its direct child sessions (with
///   `sessionId` and `sessionTitle` on each entry).
/// - Default (neither arg provided): returns calling session's wakeups only
///   (100% backwards-compatible payload).
pub async fn handle_session_list_wakeups(
    db: &Db,
    calling_session_id: &str,
    args: &Map<String, Value>,
    allow_any_session: bool,
) -> Result<Value, AppControlError> {
    let target_session_id = args
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let include_children = args
        .get("includeChildren")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if let Some(target_id) = target_session_id {
        let target = crate::service::get_session(db, target_id.to_string())
            .await
            .map_err(|_| {
                AppControlError::not_found(format!("Session '{}' not found.", target_id))
            })?;
        if !allow_any_session
            && target.id != calling_session_id
            && !is_session_descendant_of(db, &target, calling_session_id).await
        {
            return Err(AppControlError::permission_denied(format!(
                "Session '{}' is not the calling session or a child workstream.",
                target.id
            )));
        }
        let wakeups = list_pending_captain_wakeups(db, &target.id)
            .await
            .map_err(AppControlError::internal)?;
        let serialized: Vec<Value> = wakeups
            .iter()
            .map(|w| serialize_wakeup_with_session_title(w, Some(target.title.as_str())))
            .collect();
        return Ok(json!({
            "sessionId": target.id,
            "sessionTitle": target.title,
            "wakeups": serialized,
            "count": serialized.len(),
        }));
    }

    if include_children {
        let wakeups = list_pending_captain_wakeups_with_children(db, calling_session_id)
            .await
            .map_err(AppControlError::internal)?;
        let mut session_titles: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        if let Ok(caller) = crate::service::get_session(db, calling_session_id.to_string()).await {
            session_titles.insert(caller.id, caller.title);
        }
        if let Ok(children) = sqlx::query_as::<_, (String, String)>(
            "SELECT id, title FROM sessions WHERE parent_session_id = ?",
        )
        .bind(calling_session_id)
        .fetch_all(db)
        .await
        {
            for (cid, title) in children {
                session_titles.insert(cid, title);
            }
        }
        let serialized: Vec<Value> = wakeups
            .iter()
            .map(|w| {
                serialize_wakeup_with_session_title(
                    w,
                    session_titles.get(&w.session_id).map(String::as_str),
                )
            })
            .collect();
        return Ok(json!({
            "sessionId": calling_session_id,
            "includeChildren": true,
            "wakeups": serialized,
            "count": serialized.len(),
        }));
    }

    handle_captain_list_wakeups(db, calling_session_id).await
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
