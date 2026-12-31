use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, FixedOffset, Local, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::activity;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::Project;
use crate::notifications::{
    self, CreateNotificationInput, NOTIFICATION_KIND_COMPLETION, NOTIFICATION_KIND_ERROR,
    NOTIFICATION_KIND_WEBHOOK_FAILURE, NOTIFICATION_URGENCY_INFO,
};
use crate::secrets::SecretStore;
use crate::service::{self, AcpSessionManager, HeadlessPermissionPolicy};
use crate::task_queue::{self, CreateQueuedTaskInput};
use crate::teamwork::{self, StartTeamworkRunInput};
use crate::webhooks::{self, WebhookEventContext};
use crate::worker::delegate::{delegate_remote_task, DelegateRemoteTaskInput};

pub const EXECUTION_MODE_PROMPT: &str = "prompt";
pub const EXECUTION_MODE_TEAMWORK: &str = "teamwork";
pub const EXECUTION_MODE_ENQUEUE_TASK: &str = "enqueue_task";

pub const TRIGGER_TYPE_SCHEDULE: &str = "schedule";
pub const TRIGGER_TYPE_WEBHOOK: &str = "webhook";
pub const TRIGGER_TYPE_SOURCE_CONTROL_EVENT: &str = "source_control_event";

pub const RUN_TRIGGER_SCHEDULE: &str = "schedule";
pub const RUN_TRIGGER_MANUAL: &str = "manual";
pub const RUN_TRIGGER_WEBHOOK: &str = "webhook";
pub const RUN_TRIGGER_SOURCE_CONTROL_EVENT: &str = "source_control_event";

pub const RUN_STATUS_RUNNING: &str = "running";
pub const RUN_STATUS_COMPLETED: &str = "completed";
pub const RUN_STATUS_FAILED: &str = "failed";
pub const RUN_STATUS_CANCELLED: &str = "cancelled";

pub const EMPTY_OUTPUT_DIAGNOSTIC_ERROR: &str =
    "Automation session completed with empty assistant output (check permissionPolicy or agent logs)";

const SCHEDULER_POLL_INTERVAL_SECS: u64 = 15;
const AUTOMATION_PROMPT_TIMEOUT_SECS: u64 = 1800;

// ---------------------------------------------------------------------------
// 5-Field Cron Parser & Timezone Scheduler
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronField {
    pub values: Vec<u32>,
    pub is_wildcard: bool,
}

impl CronField {
    fn contains(&self, v: u32) -> bool {
        self.values.binary_search(&v).is_ok()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    pub raw: String,
    pub minute: CronField,
    pub hour: CronField,
    pub day_of_month: CronField,
    pub month: CronField,
    pub day_of_week: CronField,
}

fn expand_cron_alias(expr: &str) -> &str {
    match expr.trim() {
        "@hourly" => "0 * * * *",
        "@daily" | "@midnight" => "0 0 * * *",
        "@weekly" => "0 0 * * 0",
        "@monthly" => "0 0 1 * *",
        "@yearly" | "@annually" => "0 0 1 1 *",
        other => other,
    }
}

fn parse_named_value(token: &str, names: &[(&str, u32)]) -> Option<u32> {
    let upper = token.to_ascii_uppercase();
    for (name, val) in names {
        if upper == *name {
            return Some(*val);
        }
    }
    None
}

fn parse_field_token(
    token: &str,
    min: u32,
    max: u32,
    names: &[(&str, u32)],
    map_seven_to_zero: bool,
) -> Result<u32, String> {
    let v = if let Some(named) = parse_named_value(token, names) {
        named
    } else {
        token
            .parse::<u32>()
            .map_err(|_| format!("Invalid cron number '{}'", token))?
    };
    let normalized = if map_seven_to_zero && v == 7 { 0 } else { v };
    if normalized < min || normalized > max {
        return Err(format!(
            "Cron value {} out of range {}..={}",
            v, min, max
        ));
    }
    Ok(normalized)
}

fn parse_cron_field(
    raw: &str,
    min: u32,
    max: u32,
    names: &[(&str, u32)],
    map_seven_to_zero: bool,
) -> Result<CronField, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty cron field".to_string());
    }
    let is_wildcard = trimmed == "*";
    let mut values: Vec<u32> = Vec::new();

    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(format!("Invalid empty list item in cron field '{}'", raw));
        }

        let (range_part, step) = if let Some((left, right)) = part.split_once('/') {
            let s = right
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("Invalid cron step '{}'", right))?;
            if s == 0 {
                return Err("Cron step cannot be 0".to_string());
            }
            (left.trim(), s)
        } else {
            (part, 1)
        };

        if range_part == "*" {
            let mut v = min;
            while v <= max {
                values.push(v);
                v = v.saturating_add(step);
                if v == u32::MAX {
                    break;
                }
            }
        } else if let Some((start_str, end_str)) = range_part.split_once('-') {
            let start = parse_field_token(start_str.trim(), min, max, names, map_seven_to_zero)?;
            let end = parse_field_token(end_str.trim(), min, max, names, map_seven_to_zero)?;
            if start > end {
                return Err(format!("Cron range {}-{} is inverted", start, end));
            }
            let mut v = start;
            while v <= end {
                values.push(v);
                v = v.saturating_add(step);
                if v == u32::MAX {
                    break;
                }
            }
        } else {
            let single = parse_field_token(range_part, min, max, names, map_seven_to_zero)?;
            if step == 1 {
                values.push(single);
            } else {
                let mut v = single;
                while v <= max {
                    values.push(v);
                    v = v.saturating_add(step);
                    if v == u32::MAX {
                        break;
                    }
                }
            }
        }
    }

    values.sort_unstable();
    values.dedup();
    if values.is_empty() {
        return Err(format!("Cron field '{}' matched no values", raw));
    }

    Ok(CronField {
        values,
        is_wildcard,
    })
}

const MONTH_NAMES: &[(&str, u32)] = &[
    ("JAN", 1),
    ("FEB", 2),
    ("MAR", 3),
    ("APR", 4),
    ("MAY", 5),
    ("JUN", 6),
    ("JUL", 7),
    ("AUG", 8),
    ("SEP", 9),
    ("OCT", 10),
    ("NOV", 11),
    ("DEC", 12),
];

const DOW_NAMES: &[(&str, u32)] = &[
    ("SUN", 0),
    ("MON", 1),
    ("TUE", 2),
    ("WED", 3),
    ("THU", 4),
    ("FRI", 5),
    ("SAT", 6),
];

#[derive(Debug, Clone)]
pub enum ResolvedTimezone {
    Utc,
    Local,
    Iana(Tz),
    Fixed(FixedOffset),
}

pub fn parse_timezone(tz: &str) -> Result<ResolvedTimezone, String> {
    let trimmed = tz.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("UTC") || trimmed.eq_ignore_ascii_case("GMT") {
        return Ok(ResolvedTimezone::Utc);
    }
    if trimmed.eq_ignore_ascii_case("Local") {
        return Ok(ResolvedTimezone::Local);
    }
    if let Ok(parsed) = Tz::from_str(trimmed) {
        return Ok(ResolvedTimezone::Iana(parsed));
    }
    if let Ok(offset) = FixedOffset::from_str(trimmed) {
        return Ok(ResolvedTimezone::Fixed(offset));
    }
    Err(format!(
        "Invalid timezone '{}'. Use 'UTC', 'Local', an IANA zone like 'America/New_York', or a fixed offset like '+02:00'.",
        trimmed
    ))
}

pub fn normalize_timezone(tz: &str) -> Result<String, String> {
    let trimmed = tz.trim();
    let candidate = if trimmed.is_empty() { "UTC" } else { trimmed };
    let _ = parse_timezone(candidate)?;
    Ok(candidate.to_string())
}

impl CronSchedule {
    pub fn parse(expr: &str) -> Result<Self, String> {
        let expanded = expand_cron_alias(expr);
        let parts: Vec<&str> = expanded.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(format!(
                "Cron expression must have 5 fields (minute hour day-of-month month day-of-week), got {}",
                parts.len()
            ));
        }

        let minute = parse_cron_field(parts[0], 0, 59, &[], false)?;
        let hour = parse_cron_field(parts[1], 0, 23, &[], false)?;
        let day_of_month = parse_cron_field(parts[2], 1, 31, &[], false)?;
        let month = parse_cron_field(parts[3], 1, 12, MONTH_NAMES, false)?;
        let day_of_week = parse_cron_field(parts[4], 0, 6, DOW_NAMES, true)?;

        Ok(Self {
            raw: expr.trim().to_string(),
            minute,
            hour,
            day_of_month,
            month,
            day_of_week,
        })
    }

    pub fn matches_parts(&self, month: u32, dom: u32, dow: u32, hour: u32, minute: u32) -> bool {
        if !self.month.contains(month) || !self.hour.contains(hour) || !self.minute.contains(minute)
        {
            return false;
        }
        let dom_match = self.day_of_month.contains(dom);
        let dow_match = self.day_of_week.contains(dow);
        if !self.day_of_month.is_wildcard && !self.day_of_week.is_wildcard {
            dom_match || dow_match
        } else {
            dom_match && dow_match
        }
    }

    /// Compute the next UTC instant strictly after `after_utc` matching this schedule in `timezone`.
    pub fn next_after(
        &self,
        after_utc: DateTime<Utc>,
        timezone: &str,
    ) -> Result<DateTime<Utc>, String> {
        let tz = parse_timezone(timezone)?;
        // Advance to the start of the next whole minute strictly after `after_utc`.
        let base_secs = after_utc.timestamp();
        let next_min_secs = base_secs - base_secs.rem_euclid(60) + 60;
        let mut cursor = Utc
            .timestamp_opt(next_min_secs, 0)
            .single()
            .ok_or_else(|| "Failed to advance cron cursor".to_string())?;

        // Search up to 4 years + 2 days (~2,106,000 minutes) to cover leap years (Feb 29).
        let max_utc = cursor + chrono::Duration::days(366 * 4 + 2);
        while cursor <= max_utc {
            let (month, dom, dow, hour, minute) = match &tz {
                ResolvedTimezone::Utc => (
                    cursor.month(),
                    cursor.day(),
                    cursor.weekday().num_days_from_sunday(),
                    cursor.hour(),
                    cursor.minute(),
                ),
                ResolvedTimezone::Local => {
                    let dt = cursor.with_timezone(&Local);
                    (
                        dt.month(),
                        dt.day(),
                        dt.weekday().num_days_from_sunday(),
                        dt.hour(),
                        dt.minute(),
                    )
                }
                ResolvedTimezone::Iana(iana) => {
                    let dt = cursor.with_timezone(iana);
                    (
                        dt.month(),
                        dt.day(),
                        dt.weekday().num_days_from_sunday(),
                        dt.hour(),
                        dt.minute(),
                    )
                }
                ResolvedTimezone::Fixed(offset) => {
                    let dt = cursor.with_timezone(offset);
                    (
                        dt.month(),
                        dt.day(),
                        dt.weekday().num_days_from_sunday(),
                        dt.hour(),
                        dt.minute(),
                    )
                }
            };

            if self.matches_parts(month, dom, dow, hour, minute) {
                return Ok(cursor);
            }

            // Fast-forward coarse jumps when month/day/hour don't match (while keeping DST-safe).
            if !self.month.contains(month) {
                // Jump forward by 12 hours (DST-safe) until month changes.
                cursor += chrono::Duration::hours(12);
                let s = cursor.timestamp();
                cursor = Utc.timestamp_opt(s - s.rem_euclid(60), 0).single().unwrap_or(cursor);
                continue;
            }
            let day_ok = if !self.day_of_month.is_wildcard && !self.day_of_week.is_wildcard {
                self.day_of_month.contains(dom) || self.day_of_week.contains(dow)
            } else {
                self.day_of_month.contains(dom) && self.day_of_week.contains(dow)
            };
            if !day_ok {
                cursor += chrono::Duration::minutes(30);
                continue;
            }
            if !self.hour.contains(hour) {
                cursor += chrono::Duration::minutes((60 - minute) as i64);
                continue;
            }
            cursor += chrono::Duration::minutes(1);
        }

        Err(format!(
            "No upcoming run found within 4 years for cron '{}'",
            self.raw
        ))
    }

    pub fn describe(&self) -> String {
        let min = &self.minute.values;
        let hr = &self.hour.values;
        let dom = &self.day_of_month;
        let mon = &self.month;
        let dow = &self.day_of_week;

        if self.hour.is_wildcard && dom.is_wildcard && mon.is_wildcard && dow.is_wildcard {
            if self.minute.is_wildcard {
                return "Every minute".to_string();
            }
            if min.len() == 1 {
                return format!("Hourly at :{:02}", min[0]);
            }
            if min.len() > 1 && min[0] == 0 {
                let step = min[1];
                if step > 0 && min.iter().enumerate().all(|(i, &v)| v == (i as u32) * step) {
                    return format!("Every {} minutes", step);
                }
            }
        }

        if hr.len() == 1 && min.len() == 1 && mon.is_wildcard {
            let time_str = format!("{:02}:{:02}", hr[0], min[0]);
            if dom.is_wildcard && dow.is_wildcard {
                return format!("Daily at {}", time_str);
            }
            if dom.is_wildcard && !dow.is_wildcard {
                if dow.values == vec![1, 2, 3, 4, 5] {
                    return format!("Weekdays at {}", time_str);
                }
                if dow.values == vec![0, 6] {
                    return format!("Weekends at {}", time_str);
                }
                let day_names: Vec<&str> = dow
                    .values
                    .iter()
                    .filter_map(|&d| match d {
                        0 => Some("Sun"),
                        1 => Some("Mon"),
                        2 => Some("Tue"),
                        3 => Some("Wed"),
                        4 => Some("Thu"),
                        5 => Some("Fri"),
                        6 => Some("Sat"),
                        _ => None,
                    })
                    .collect();
                return format!("Weekly on {} at {}", day_names.join(", "), time_str);
            }
            if !dom.is_wildcard && dow.is_wildcard && dom.values.len() == 1 {
                return format!("Monthly on day {} at {}", dom.values[0], time_str);
            }
        }

        format!("Cron ({})", self.raw)
    }
}

pub fn preview_cron_schedule(
    cron_expression: &str,
    timezone: &str,
    count: usize,
) -> CronPreviewResult {
    let clamped = count.clamp(1, 10);
    let tz = match normalize_timezone(timezone) {
        Ok(t) => t,
        Err(err) => {
            return CronPreviewResult {
                valid: false,
                description: String::new(),
                next_runs: Vec::new(),
                error: Some(err),
            };
        }
    };
    let schedule = match CronSchedule::parse(cron_expression) {
        Ok(s) => s,
        Err(err) => {
            return CronPreviewResult {
                valid: false,
                description: String::new(),
                next_runs: Vec::new(),
                error: Some(err),
            };
        }
    };
    let mut runs = Vec::with_capacity(clamped);
    let mut cursor = Utc::now();
    for _ in 0..clamped {
        match schedule.next_after(cursor, &tz) {
            Ok(next) => {
                runs.push(next);
                cursor = next;
            }
            Err(err) => {
                return CronPreviewResult {
                    valid: false,
                    description: schedule.describe(),
                    next_runs: runs,
                    error: Some(err),
                };
            }
        }
    }
    CronPreviewResult {
        valid: true,
        description: schedule.describe(),
        next_runs: runs,
        error: None,
    }
}

pub fn render_prompt_template(
    template: &str,
    automation_name: &str,
    project_name: Option<&str>,
    now_utc: DateTime<Utc>,
    timezone: &str,
) -> String {
    let (date_str, time_str, datetime_str) = match parse_timezone(timezone) {
        Ok(ResolvedTimezone::Iana(iana)) => {
            let dt = now_utc.with_timezone(&iana);
            (
                dt.format("%Y-%m-%d").to_string(),
                dt.format("%H:%M").to_string(),
                dt.to_rfc3339(),
            )
        }
        Ok(ResolvedTimezone::Local) => {
            let dt = now_utc.with_timezone(&Local);
            (
                dt.format("%Y-%m-%d").to_string(),
                dt.format("%H:%M").to_string(),
                dt.to_rfc3339(),
            )
        }
        Ok(ResolvedTimezone::Fixed(offset)) => {
            let dt = now_utc.with_timezone(&offset);
            (
                dt.format("%Y-%m-%d").to_string(),
                dt.format("%H:%M").to_string(),
                dt.to_rfc3339(),
            )
        }
        _ => (
            now_utc.format("%Y-%m-%d").to_string(),
            now_utc.format("%H:%M").to_string(),
            now_utc.to_rfc3339(),
        ),
    };

    template
        .replace("{{date}}", &date_str)
        .replace("{{time}}", &time_str)
        .replace("{{datetime}}", &datetime_str)
        .replace("{{automation}}", automation_name)
        .replace("{{project}}", project_name.unwrap_or("Workspace"))
}

// ---------------------------------------------------------------------------
// Models & Inputs
// ---------------------------------------------------------------------------

const AUTOMATION_SELECT_COLS: &str = "a.id, a.name, a.description, a.project_id, a.working_dir, a.execution_mode,
    a.agent_connection_id, a.config_options_json, a.team_preset_id,
    a.prompt_template, a.cron_expression, a.timezone, a.enabled,
    a.target_node_id, a.use_worktree, a.permission_policy,
    a.notify_on_completion, a.notify_on_failure,
    a.last_run_at, a.next_run_at, a.last_status,
    a.trigger_type, a.webhook_trigger_id, a.webhook_provider,
    (a.webhook_secret_ciphertext IS NOT NULL AND a.webhook_secret_nonce IS NOT NULL) AS has_webhook_secret,
    a.webhook_secret_preview, a.event_filter_json, a.rate_limit_per_minute,
    a.render_markdown,
    a.created_at, a.updated_at";

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub description: String,
    pub project_id: Option<String>,
    pub working_dir: Option<String>,
    pub execution_mode: String,
    pub agent_connection_id: Option<String>,
    pub config_options_json: String,
    pub team_preset_id: Option<String>,
    pub prompt_template: String,
    pub cron_expression: String,
    pub timezone: String,
    pub enabled: bool,
    pub target_node_id: Option<String>,
    pub use_worktree: bool,
    pub permission_policy: String,
    pub notify_on_completion: bool,
    pub notify_on_failure: bool,
    pub last_run_at: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub last_status: Option<String>,
    pub trigger_type: String,
    pub webhook_trigger_id: Option<String>,
    pub webhook_provider: String,
    pub has_webhook_secret: bool,
    pub webhook_secret_preview: Option<String>,
    pub event_filter_json: String,
    pub rate_limit_per_minute: i64,
    /// True only for agent/MCP-authored automation prompts (app_manage_automation).
    #[serde(default)]
    pub render_markdown: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: String,
    pub automation_id: String,
    pub trigger: String,
    pub status: String,
    pub session_id: Option<String>,
    pub teamwork_run_id: Option<String>,
    pub remote_task_id: Option<String>,
    pub queued_task_id: Option<String>,
    pub webhook_delivery_id: Option<String>,
    pub resolved_prompt: String,
    pub output_summary: Option<String>,
    pub error: Option<String>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronPreviewResult {
    pub valid: bool,
    pub description: String,
    pub next_runs: Vec<DateTime<Utc>>,
    pub error: Option<String>,
}

fn default_execution_mode() -> String {
    EXECUTION_MODE_PROMPT.to_string()
}

fn default_timezone() -> String {
    "UTC".to_string()
}

fn default_true() -> bool {
    true
}

fn default_permission_policy() -> String {
    "allow-all".to_string()
}

fn default_empty_json() -> String {
    "{}".to_string()
}

fn default_trigger_type() -> String {
    TRIGGER_TYPE_SCHEDULE.to_string()
}

fn default_webhook_provider() -> String {
    webhooks::WEBHOOK_PROVIDER_GENERIC.to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAutomationInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default = "default_execution_mode", alias = "targetAction")]
    pub execution_mode: String,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default = "default_empty_json")]
    pub config_options_json: String,
    #[serde(default)]
    pub team_preset_id: Option<String>,
    pub prompt_template: String,
    #[serde(default)]
    pub cron_expression: String,
    #[serde(default = "default_timezone")]
    pub timezone: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub use_worktree: bool,
    #[serde(default = "default_permission_policy")]
    pub permission_policy: String,
    #[serde(default = "default_true")]
    pub notify_on_completion: bool,
    #[serde(default = "default_true")]
    pub notify_on_failure: bool,
    #[serde(default = "default_trigger_type")]
    pub trigger_type: String,
    #[serde(default = "default_webhook_provider")]
    pub webhook_provider: String,
    #[serde(default)]
    pub webhook_secret: Option<String>,
    #[serde(default = "default_empty_json")]
    pub event_filter_json: String,
    #[serde(default)]
    pub rate_limit_per_minute: Option<i64>,
    /// Set true only by agent/MCP callers when replacing the prompt template.
    #[serde(default)]
    pub render_markdown: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAutomationInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub project_id: Option<Option<String>>,
    pub working_dir: Option<Option<String>>,
    #[serde(alias = "targetAction")]
    pub execution_mode: Option<String>,
    pub agent_connection_id: Option<Option<String>>,
    pub config_options_json: Option<String>,
    pub team_preset_id: Option<Option<String>>,
    pub prompt_template: Option<String>,
    pub cron_expression: Option<String>,
    pub timezone: Option<String>,
    pub enabled: Option<bool>,
    pub target_node_id: Option<Option<String>>,
    pub use_worktree: Option<bool>,
    pub permission_policy: Option<String>,
    pub notify_on_completion: Option<bool>,
    pub notify_on_failure: Option<bool>,
    pub trigger_type: Option<String>,
    pub webhook_provider: Option<String>,
    pub webhook_secret: Option<String>,
    pub event_filter_json: Option<String>,
    pub rate_limit_per_minute: Option<i64>,
    /// `Some(true)` only when an agent/MCP tool replaces the prompt template;
    /// `None` from human UI clears the flag when a prompt is edited.
    pub render_markdown: Option<bool>,
}

fn normalize_execution_mode(mode: &str) -> Result<String, String> {
    match mode.trim() {
        "" | EXECUTION_MODE_PROMPT => Ok(EXECUTION_MODE_PROMPT.to_string()),
        EXECUTION_MODE_TEAMWORK => Ok(EXECUTION_MODE_TEAMWORK.to_string()),
        EXECUTION_MODE_ENQUEUE_TASK => Ok(EXECUTION_MODE_ENQUEUE_TASK.to_string()),
        other => Err(format!(
            "Invalid executionMode '{}'. Expected 'prompt', 'teamwork', or 'enqueue_task'.",
            other
        )),
    }
}

pub fn normalize_trigger_type(trigger_type: &str) -> Result<String, String> {
    match trigger_type.trim().to_ascii_lowercase().as_str() {
        "" | TRIGGER_TYPE_SCHEDULE => Ok(TRIGGER_TYPE_SCHEDULE.to_string()),
        TRIGGER_TYPE_WEBHOOK => Ok(TRIGGER_TYPE_WEBHOOK.to_string()),
        TRIGGER_TYPE_SOURCE_CONTROL_EVENT => Ok(TRIGGER_TYPE_SOURCE_CONTROL_EVENT.to_string()),
        other => Err(format!(
            "Invalid triggerType '{}'. Expected 'schedule', 'webhook', or 'source_control_event'.",
            other
        )),
    }
}

fn is_webhook_trigger_type(trigger_type: &str) -> bool {
    trigger_type == TRIGGER_TYPE_WEBHOOK || trigger_type == TRIGGER_TYPE_SOURCE_CONTROL_EVENT
}

fn normalize_optional_str(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

// ---------------------------------------------------------------------------
// CRUD Queries
// ---------------------------------------------------------------------------

pub async fn list_automations(
    db: &Db,
    project_id: Option<String>,
) -> Result<Vec<Automation>, String> {
    if let Some(pid) = normalize_optional_str(project_id) {
        let sql = format!(
            "SELECT {} FROM automations a WHERE a.project_id = ? ORDER BY a.created_at DESC",
            AUTOMATION_SELECT_COLS
        );
        query_as::<_, Automation>(&sql)
            .bind(pid)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())
    } else {
        let sql = format!(
            "SELECT {} FROM automations a ORDER BY a.created_at DESC",
            AUTOMATION_SELECT_COLS
        );
        query_as::<_, Automation>(&sql)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())
    }
}

pub async fn get_automation(db: &Db, id: &str) -> Result<Automation, String> {
    let sql = format!(
        "SELECT {} FROM automations a WHERE a.id = ?",
        AUTOMATION_SELECT_COLS
    );
    query_as::<_, Automation>(&sql)
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Automation '{}' not found", id))
}

pub async fn get_automation_by_webhook_trigger_id(
    db: &Db,
    trigger_id: &str,
) -> Result<Option<Automation>, String> {
    let trimmed = trigger_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {} FROM automations a WHERE a.webhook_trigger_id = ?",
        AUTOMATION_SELECT_COLS
    );
    query_as::<_, Automation>(&sql)
        .bind(trimmed)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn create_automation(
    db: &Db,
    input: CreateAutomationInput,
) -> Result<Automation, String> {
    create_automation_with_secrets(db, None, input).await
}

pub async fn create_automation_with_secrets(
    db: &Db,
    secret_store: Option<&SecretStore>,
    input: CreateAutomationInput,
) -> Result<Automation, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Automation name cannot be empty".to_string());
    }
    let prompt_template = input.prompt_template.trim().to_string();
    if prompt_template.is_empty() {
        return Err("Prompt template cannot be empty".to_string());
    }
    let execution_mode = normalize_execution_mode(&input.execution_mode)?;
    let trigger_type = normalize_trigger_type(&input.trigger_type)?;
    let webhook_provider = webhooks::normalize_webhook_provider(&input.webhook_provider)?;
    let event_filter_json = webhooks::validate_event_filter_json(&input.event_filter_json)?;
    let rate_limit_per_minute = webhooks::normalize_rate_limit(input.rate_limit_per_minute);
    let timezone = normalize_timezone(&input.timezone)?;
    let permission_policy = if input.permission_policy.trim().is_empty() {
        default_permission_policy()
    } else {
        input.permission_policy.trim().to_string()
    };
    let _ = HeadlessPermissionPolicy::parse(&permission_policy)?;

    let now = Utc::now();
    let (cron_expression, next_run_at) = if is_webhook_trigger_type(&trigger_type) {
        (input.cron_expression.trim().to_string(), None)
    } else {
        let schedule = CronSchedule::parse(&input.cron_expression)?;
        let next = if input.enabled {
            Some(schedule.next_after(now, &timezone)?)
        } else {
            None
        };
        (input.cron_expression.trim().to_string(), next)
    };

    let webhook_trigger_id = if is_webhook_trigger_type(&trigger_type) {
        Some(webhooks::generate_webhook_trigger_id())
    } else {
        None
    };

    let (secret_ciphertext, secret_nonce, secret_preview) = if is_webhook_trigger_type(&trigger_type)
    {
        if let Some(store) = secret_store {
            let raw_secret = input
                .webhook_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(webhooks::generate_webhook_secret);
            let (ct, nonce) = store.encrypt(&raw_secret)?;
            let preview = webhooks::format_secret_preview(&raw_secret);
            (Some(ct), Some(nonce), Some(preview))
        } else {
            (None, None, None)
        }
    } else {
        (None, None, None)
    };

    let id = Uuid::new_v4().to_string();
    let project_id = normalize_optional_str(input.project_id);
    if execution_mode == EXECUTION_MODE_ENQUEUE_TASK && project_id.is_none() {
        return Err("Automation with executionMode 'enqueue_task' requires a projectId".to_string());
    }
    let working_dir = normalize_optional_str(input.working_dir);
    let agent_connection_id = normalize_optional_str(input.agent_connection_id);
    let team_preset_id = normalize_optional_str(input.team_preset_id);
    let target_node_id = normalize_optional_str(input.target_node_id);

    query(
        "INSERT INTO automations (
            id, name, description, project_id, working_dir, execution_mode,
            agent_connection_id, config_options_json, team_preset_id,
            prompt_template, cron_expression, timezone, enabled,
            target_node_id, use_worktree, permission_policy,
            notify_on_completion, notify_on_failure,
            last_run_at, next_run_at, last_status,
            trigger_type, webhook_trigger_id, webhook_provider,
            webhook_secret_ciphertext, webhook_secret_nonce, webhook_secret_preview,
            event_filter_json, rate_limit_per_minute, render_markdown,
            created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(input.description.trim())
    .bind(&project_id)
    .bind(&working_dir)
    .bind(&execution_mode)
    .bind(&agent_connection_id)
    .bind(if input.config_options_json.trim().is_empty() {
        "{}"
    } else {
        input.config_options_json.trim()
    })
    .bind(&team_preset_id)
    .bind(&prompt_template)
    .bind(&cron_expression)
    .bind(&timezone)
    .bind(input.enabled)
    .bind(&target_node_id)
    .bind(input.use_worktree)
    .bind(&permission_policy)
    .bind(input.notify_on_completion)
    .bind(input.notify_on_failure)
    .bind(&next_run_at)
    .bind(&trigger_type)
    .bind(&webhook_trigger_id)
    .bind(&webhook_provider)
    .bind(&secret_ciphertext)
    .bind(&secret_nonce)
    .bind(&secret_preview)
    .bind(&event_filter_json)
    .bind(rate_limit_per_minute)
    .bind(input.render_markdown)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_automation(db, &id).await
}

pub async fn update_automation(
    db: &Db,
    id: &str,
    input: UpdateAutomationInput,
) -> Result<Automation, String> {
    update_automation_with_secrets(db, None, id, input).await
}

pub async fn update_automation_with_secrets(
    db: &Db,
    secret_store: Option<&SecretStore>,
    id: &str,
    input: UpdateAutomationInput,
) -> Result<Automation, String> {
    let existing = get_automation(db, id).await?;

    let name = match input.name {
        Some(n) => {
            let t = n.trim().to_string();
            if t.is_empty() {
                return Err("Automation name cannot be empty".to_string());
            }
            t
        }
        None => existing.name,
    };
    let description = input
        .description
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.description);
    let project_id = match input.project_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.project_id,
    };
    let working_dir = match input.working_dir {
        Some(opt) => normalize_optional_str(opt),
        None => existing.working_dir,
    };
    let execution_mode = match input.execution_mode {
        Some(m) => normalize_execution_mode(&m)?,
        None => existing.execution_mode,
    };
    if execution_mode == EXECUTION_MODE_ENQUEUE_TASK && project_id.is_none() {
        return Err("Automation with executionMode 'enqueue_task' requires a projectId".to_string());
    }
    let trigger_type = match input.trigger_type {
        Some(t) => normalize_trigger_type(&t)?,
        None => existing.trigger_type,
    };
    let webhook_provider = match input.webhook_provider {
        Some(p) => webhooks::normalize_webhook_provider(&p)?,
        None => existing.webhook_provider,
    };
    let event_filter_json = match input.event_filter_json {
        Some(f) => webhooks::validate_event_filter_json(&f)?,
        None => existing.event_filter_json,
    };
    let rate_limit_per_minute = input
        .rate_limit_per_minute
        .map(|v| webhooks::normalize_rate_limit(Some(v)))
        .unwrap_or(existing.rate_limit_per_minute);
    let agent_connection_id = match input.agent_connection_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.agent_connection_id,
    };
    let config_options_json = input
        .config_options_json
        .map(|s| {
            if s.trim().is_empty() {
                "{}".to_string()
            } else {
                s.trim().to_string()
            }
        })
        .unwrap_or(existing.config_options_json);
    let team_preset_id = match input.team_preset_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.team_preset_id,
    };
    let prompt_template_updated = input.prompt_template.is_some();
    let prompt_template = match input.prompt_template {
        Some(p) => {
            let t = p.trim().to_string();
            if t.is_empty() {
                return Err("Prompt template cannot be empty".to_string());
            }
            t
        }
        None => existing.prompt_template,
    };
    let render_markdown = match input.render_markdown {
        Some(v) => v,
        None if prompt_template_updated => false,
        None => existing.render_markdown,
    };
    let cron_expression = input
        .cron_expression
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.cron_expression);
    let timezone = normalize_timezone(
        input
            .timezone
            .as_deref()
            .unwrap_or(&existing.timezone),
    )?;
    let enabled = input.enabled.unwrap_or(existing.enabled);
    let target_node_id = match input.target_node_id {
        Some(opt) => normalize_optional_str(opt),
        None => existing.target_node_id,
    };
    let use_worktree = input.use_worktree.unwrap_or(existing.use_worktree);
    let permission_policy = input
        .permission_policy
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.permission_policy);
    let _ = HeadlessPermissionPolicy::parse(&permission_policy)?;
    let notify_on_completion = input
        .notify_on_completion
        .unwrap_or(existing.notify_on_completion);
    let notify_on_failure = input
        .notify_on_failure
        .unwrap_or(existing.notify_on_failure);

    let now = Utc::now();
    let next_run_at = if is_webhook_trigger_type(&trigger_type) {
        None
    } else {
        let schedule = CronSchedule::parse(&cron_expression)?;
        if enabled {
            Some(schedule.next_after(now, &timezone)?)
        } else {
            None
        }
    };

    let webhook_trigger_id = if is_webhook_trigger_type(&trigger_type) {
        Some(
            existing
                .webhook_trigger_id
                .unwrap_or_else(webhooks::generate_webhook_trigger_id),
        )
    } else {
        existing.webhook_trigger_id
    };

    query(
        "UPDATE automations SET
            name = ?, description = ?, project_id = ?, working_dir = ?, execution_mode = ?,
            agent_connection_id = ?, config_options_json = ?, team_preset_id = ?,
            prompt_template = ?, cron_expression = ?, timezone = ?, enabled = ?,
            target_node_id = ?, use_worktree = ?, permission_policy = ?,
            notify_on_completion = ?, notify_on_failure = ?,
            next_run_at = ?,
            trigger_type = ?, webhook_trigger_id = ?, webhook_provider = ?,
            event_filter_json = ?, rate_limit_per_minute = ?, render_markdown = ?,
            updated_at = ?
         WHERE id = ?",
    )
    .bind(&name)
    .bind(&description)
    .bind(&project_id)
    .bind(&working_dir)
    .bind(&execution_mode)
    .bind(&agent_connection_id)
    .bind(&config_options_json)
    .bind(&team_preset_id)
    .bind(&prompt_template)
    .bind(&cron_expression)
    .bind(&timezone)
    .bind(enabled)
    .bind(&target_node_id)
    .bind(use_worktree)
    .bind(&permission_policy)
    .bind(notify_on_completion)
    .bind(notify_on_failure)
    .bind(&next_run_at)
    .bind(&trigger_type)
    .bind(&webhook_trigger_id)
    .bind(&webhook_provider)
    .bind(&event_filter_json)
    .bind(rate_limit_per_minute)
    .bind(render_markdown)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if let Some(store) = secret_store {
        let explicit_secret = input
            .webhook_secret
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(raw_secret) = explicit_secret {
            let (ct, nonce) = store.encrypt(&raw_secret)?;
            let preview = webhooks::format_secret_preview(&raw_secret);
            query(
                "UPDATE automations
                 SET webhook_secret_ciphertext = ?, webhook_secret_nonce = ?, webhook_secret_preview = ?, updated_at = ?
                 WHERE id = ?",
            )
            .bind(&ct)
            .bind(&nonce)
            .bind(&preview)
            .bind(&now)
            .bind(id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        } else if is_webhook_trigger_type(&trigger_type) && !existing.has_webhook_secret {
            let raw_secret = webhooks::generate_webhook_secret();
            let (ct, nonce) = store.encrypt(&raw_secret)?;
            let preview = webhooks::format_secret_preview(&raw_secret);
            query(
                "UPDATE automations
                 SET webhook_secret_ciphertext = ?, webhook_secret_nonce = ?, webhook_secret_preview = ?, updated_at = ?
                 WHERE id = ?",
            )
            .bind(&ct)
            .bind(&nonce)
            .bind(&preview)
            .bind(&now)
            .bind(id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    get_automation(db, id).await
}

pub async fn toggle_automation_enabled(
    db: &Db,
    id: &str,
    enabled: bool,
) -> Result<Automation, String> {
    update_automation(
        db,
        id,
        UpdateAutomationInput {
            enabled: Some(enabled),
            ..Default::default()
        },
    )
    .await
}

pub async fn delete_automation(db: &Db, id: &str) -> Result<(), String> {
    let res = query("DELETE FROM automations WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    if res.rows_affected() == 0 {
        return Err(format!("Automation '{}' not found", id));
    }
    Ok(())
}

pub async fn list_automation_runs(
    db: &Db,
    automation_id: &str,
    limit: Option<i64>,
) -> Result<Vec<AutomationRun>, String> {
    let clamped = limit.unwrap_or(50).clamp(1, 200);
    query_as::<_, AutomationRun>(
        "SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?",
    )
    .bind(automation_id)
    .bind(clamped)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Crash-Safe Claiming, Reconciliation & Execution
// ---------------------------------------------------------------------------

pub async fn reconcile_interrupted_automation_runs(db: &Db) -> Result<u64, String> {
    let now = Utc::now();
    let res = query(
        "UPDATE automation_runs
         SET status = ?, error = COALESCE(error, 'Interrupted by server restart'), finished_at = ?
         WHERE status = ?",
    )
    .bind(RUN_STATUS_FAILED)
    .bind(&now)
    .bind(RUN_STATUS_RUNNING)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(res.rows_affected())
}

/// Atomically claim all enabled automations whose `next_run_at <= now_utc`
/// by advancing their `next_run_at` to the next scheduled tick.
/// Automations attached to a project whose `lifecycle_status != 'active'`
/// (`paused` or `archived`) are non-destructively skipped without modifying their config.
pub async fn claim_due_automations(
    db: &Db,
    now_utc: DateTime<Utc>,
) -> Result<Vec<Automation>, String> {
    let sql = format!(
        "SELECT {} FROM automations a
         LEFT JOIN projects p ON p.id = a.project_id
         WHERE a.enabled = 1
           AND COALESCE(a.trigger_type, 'schedule') = 'schedule'
           AND a.next_run_at IS NOT NULL
           AND a.next_run_at <= ?
           AND (a.project_id IS NULL OR COALESCE(p.lifecycle_status, 'active') = 'active')
         ORDER BY a.next_run_at ASC",
        AUTOMATION_SELECT_COLS
    );
    let candidates = query_as::<_, Automation>(&sql)
        .bind(&now_utc)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;

    let mut claimed = Vec::new();
    for auto in candidates {
        let schedule = match CronSchedule::parse(&auto.cron_expression) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let next_run = match schedule.next_after(now_utc, &auto.timezone) {
            Ok(dt) => dt,
            Err(_) => continue,
        };
        let res = query(
            "UPDATE automations
             SET next_run_at = ?, last_run_at = ?, updated_at = ?
             WHERE id = ? AND enabled = 1 AND next_run_at <= ?",
        )
        .bind(&next_run)
        .bind(&now_utc)
        .bind(&now_utc)
        .bind(&auto.id)
        .bind(&now_utc)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

        if res.rows_affected() == 1 {
            let mut updated = auto;
            updated.next_run_at = Some(next_run);
            updated.last_run_at = Some(now_utc);
            claimed.push(updated);
        }
    }
    Ok(claimed)
}

async fn create_automation_run_record(
    db: &Db,
    automation: &Automation,
    trigger: &str,
    resolved_prompt: &str,
    webhook_delivery_id: Option<&str>,
) -> Result<AutomationRun, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO automation_runs (
            id, automation_id, trigger, status, webhook_delivery_id, resolved_prompt, started_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&automation.id)
    .bind(trigger)
    .bind(RUN_STATUS_RUNNING)
    .bind(webhook_delivery_id)
    .bind(resolved_prompt)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, AutomationRun>("SELECT * FROM automation_runs WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
async fn finish_automation_run(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    automation: &Automation,
    run_id: &str,
    trigger: &str,
    webhook_delivery_id: Option<&str>,
    status: &str,
    session_id: Option<&str>,
    teamwork_run_id: Option<&str>,
    remote_task_id: Option<&str>,
    queued_task_id: Option<&str>,
    output_summary: Option<String>,
    error: Option<String>,
) {
    let now = Utc::now();
    let _ = query(
        "UPDATE automation_runs
         SET status = ?, session_id = COALESCE(?, session_id),
             teamwork_run_id = COALESCE(?, teamwork_run_id),
             remote_task_id = COALESCE(?, remote_task_id),
             queued_task_id = COALESCE(?, queued_task_id),
             output_summary = ?, error = ?, finished_at = ?
         WHERE id = ?",
    )
    .bind(status)
    .bind(session_id)
    .bind(teamwork_run_id)
    .bind(remote_task_id)
    .bind(queued_task_id)
    .bind(&output_summary)
    .bind(&error)
    .bind(&now)
    .bind(run_id)
    .execute(db)
    .await;

    if let Some(delivery_id) = webhook_delivery_id {
        let _ = query(
            "UPDATE webhook_deliveries
             SET session_id = COALESCE(?, session_id),
                 teamwork_run_id = COALESCE(?, teamwork_run_id),
                 queued_task_id = COALESCE(?, queued_task_id),
                 processed_at = ?
             WHERE id = ?",
        )
        .bind(session_id)
        .bind(teamwork_run_id)
        .bind(queued_task_id)
        .bind(&now)
        .bind(delivery_id)
        .execute(db)
        .await;
    }

    let _ = query(
        "UPDATE automations SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&now)
    .bind(status)
    .bind(&now)
    .bind(&automation.id)
    .execute(db)
    .await;

    if status == RUN_STATUS_COMPLETED && automation.notify_on_completion {
        let body = output_summary
            .clone()
            .unwrap_or_else(|| "Completed successfully.".to_string());
        let _ = notifications::create_notification(
            db,
            sink,
            CreateNotificationInput {
                project_id: automation.project_id.clone(),
                session_id: session_id.map(str::to_string),
                kind: Some(NOTIFICATION_KIND_COMPLETION.to_string()),
                urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
                title: format!("Automation completed: {}", automation.name),
                body: Some(truncate_summary(&body, 300)),
                action_payload_json: Some(
                    json!({
                        "automationId": automation.id,
                        "runId": run_id,
                        "trigger": trigger,
                        "webhookDeliveryId": webhook_delivery_id,
                    })
                    .to_string(),
                ),
            },
        )
        .await;
    }

    if status == RUN_STATUS_FAILED && automation.notify_on_failure {
        let notif_kind = if trigger == RUN_TRIGGER_WEBHOOK
            || trigger == RUN_TRIGGER_SOURCE_CONTROL_EVENT
        {
            NOTIFICATION_KIND_WEBHOOK_FAILURE
        } else {
            NOTIFICATION_KIND_ERROR
        };
        let body = error
            .clone()
            .unwrap_or_else(|| "Automation run failed.".to_string());
        let _ = notifications::create_notification(
            db,
            sink,
            CreateNotificationInput {
                project_id: automation.project_id.clone(),
                session_id: session_id.map(str::to_string),
                kind: Some(notif_kind.to_string()),
                urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
                title: format!("Automation failed: {}", automation.name),
                body: Some(truncate_summary(&body, 300)),
                action_payload_json: Some(
                    json!({
                        "automationId": automation.id,
                        "runId": run_id,
                        "trigger": trigger,
                        "webhookDeliveryId": webhook_delivery_id,
                    })
                    .to_string(),
                ),
            },
        )
        .await;
    }

    if let Some(sink) = sink {
        sink.emit(
            "automation-run-updated",
            json!({
                "automationId": automation.id,
                "runId": run_id,
                "status": status,
                "sessionId": session_id,
                "teamworkRunId": teamwork_run_id,
                "remoteTaskId": remote_task_id,
                "queuedTaskId": queued_task_id,
                "webhookDeliveryId": webhook_delivery_id,
                "outputSummary": output_summary,
                "error": error,
            }),
        );

        if status == RUN_STATUS_FAILED && automation.notify_on_failure {
            let body = error
                .clone()
                .unwrap_or_else(|| "Automation run failed.".to_string());
            sink.emit(
                "automation-notification",
                json!({
                    "automationId": automation.id,
                    "automationName": automation.name,
                    "runId": run_id,
                    "status": status,
                    "sessionId": session_id,
                    "queuedTaskId": queued_task_id,
                    "title": format!("Automation failed: {}", automation.name),
                    "body": truncate_summary(&body, 220),
                }),
            );
        }
    }
}

fn truncate_summary(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", truncated.trim_end())
}

async fn resolve_automation_project_and_dir(
    db: &Db,
    automation: &Automation,
) -> (Option<Project>, String) {
    let project = match automation.project_id.as_deref() {
        Some(pid) => query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten(),
        None => None,
    };

    let dir = automation
        .working_dir
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            project
                .as_ref()
                .map(|p| p.working_dir.clone())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| ".".to_string())
        });

    (project, dir)
}

/// Inspect the persisted assistant messages for a `prompt`-mode automation
/// session after its live turn finishes. Returns `Ok(summary)` when the turn
/// produced assistant text (or executed tool calls), or `Err(diagnostic)` when
/// the turn produced zero assistant output and zero tool calls so the run is
/// marked `failed` rather than silently `completed` with `outputSummary = ""`.
pub async fn evaluate_prompt_run_output(
    db: &Db,
    session_id: &str,
    turn_output_text: &str,
    cancelled: bool,
) -> Result<String, String> {
    let assistant_rows: Vec<(String,)> = query_as(
        "SELECT content FROM messages
         WHERE session_id = ? AND role = 'assistant'
         ORDER BY created_at DESC",
    )
    .bind(session_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let persisted_text = assistant_rows
        .iter()
        .map(|(content,)| content.trim())
        .find(|c| !c.is_empty())
        .unwrap_or("");

    let effective_text = if !turn_output_text.trim().is_empty() {
        turn_output_text.trim()
    } else {
        persisted_text
    };

    if !effective_text.is_empty() {
        return Ok(truncate_summary(effective_text, 500));
    }

    if cancelled {
        return Err("Automation session was cancelled before producing output".to_string());
    }

    let tool_call_count: i64 = query_as::<_, (i64,)>(
        "SELECT COUNT(*) FROM messages WHERE session_id = ? AND role = 'tool'",
    )
    .bind(session_id)
    .fetch_one(db)
    .await
    .map(|(c,)| c)
    .unwrap_or(0);

    if tool_call_count > 0 {
        return Ok(format!(
            "Completed ({} tool call(s), no text output)",
            tool_call_count
        ));
    }

    Err(EMPTY_OUTPUT_DIAGNOSTIC_ERROR.to_string())
}

async fn insert_session_message(
    db: &Db,
    session_id: &str,
    role: &str,
    content: &str,
    render_markdown: bool,
) {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let metadata_json = if role == "user" {
        crate::service::agent_prompt_metadata_json(render_markdown)
    } else {
        None
    };
    let _ = query(
        "INSERT INTO messages (id, session_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(metadata_json)
    .bind(&now)
    .execute(db)
    .await;
}

pub async fn trigger_automation_now(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    automation_id: &str,
) -> Result<AutomationRun, String> {
    let automation = get_automation(&db, automation_id).await?;
    spawn_automation_execution(db, acp_manager, sink, automation, RUN_TRIGGER_MANUAL).await
}

pub async fn spawn_automation_execution(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    automation: Automation,
    trigger: &str,
) -> Result<AutomationRun, String> {
    spawn_automation_execution_with_context(db, acp_manager, sink, automation, trigger, None, None)
        .await
}

pub async fn spawn_automation_execution_with_context(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    automation: Automation,
    trigger: &str,
    event_ctx: Option<WebhookEventContext>,
    webhook_delivery_id: Option<String>,
) -> Result<AutomationRun, String> {
    let (project, base_dir) = resolve_automation_project_and_dir(&db, &automation).await;
    let (resolved_prompt, _) = webhooks::render_automation_prompt_with_event(
        &automation.prompt_template,
        &automation.name,
        project.as_ref().map(|p| p.name.as_str()),
        Utc::now(),
        &automation.timezone,
        event_ctx.as_ref(),
    );

    let run = create_automation_run_record(
        &db,
        &automation,
        trigger,
        &resolved_prompt,
        webhook_delivery_id.as_deref(),
    )
    .await?;

    if let Some(ref s) = sink {
        s.emit(
            "automation-run-updated",
            json!({
                "automationId": automation.id,
                "runId": run.id,
                "status": RUN_STATUS_RUNNING,
                "trigger": trigger,
                "webhookDeliveryId": webhook_delivery_id,
            }),
        );
    }

    // Target action: enqueue_task — feeds Mission Control's Task Queue directly
    if automation.execution_mode == EXECUTION_MODE_ENQUEUE_TASK {
        let Some(project_id) = automation.project_id.clone() else {
            let err = "Cannot enqueue task: automation has no target projectId".to_string();
            finish_automation_run(
                &db,
                sink.as_ref(),
                &automation,
                &run.id,
                trigger,
                webhook_delivery_id.as_deref(),
                RUN_STATUS_FAILED,
                None,
                None,
                None,
                None,
                None,
                Some(err.clone()),
            )
            .await;
            return Err(err);
        };

        let event_title = event_ctx
            .as_ref()
            .and_then(|c| c.resolve_path("title"))
            .filter(|s| !s.trim().is_empty());
        let task_title = match event_title {
            Some(et) => truncate_summary(&format!("[{}] {}", automation.name, et), 140),
            None => truncate_summary(&format!("[Automation] {}", automation.name), 140),
        };
        let mut parsed_cfg_map = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(
            &automation.config_options_json,
        )
        .unwrap_or_default();
        let queued_mode_override = parsed_cfg_map
            .remove("queuedTaskExecutionMode")
            .and_then(|v| v.as_str().map(String::from));
        let task_exec_mode = if queued_mode_override.as_deref() == Some(EXECUTION_MODE_TEAMWORK)
            || automation.team_preset_id.is_some()
        {
            EXECUTION_MODE_TEAMWORK.to_string()
        } else {
            EXECUTION_MODE_PROMPT.to_string()
        };
        let sanitized_task_config_json = serde_json::to_string(&parsed_cfg_map)
            .unwrap_or_else(|_| "{}".to_string());
        let source_provider = event_ctx
            .as_ref()
            .map(|c| c.provider.clone())
            .filter(|p| p != webhooks::WEBHOOK_PROVIDER_GENERIC);
        let source_issue_key = event_ctx
            .as_ref()
            .and_then(|c| c.resolve_path("number"))
            .filter(|s| !s.trim().is_empty());
        let source_issue_url = event_ctx
            .as_ref()
            .and_then(|c| c.resolve_path("url"))
            .filter(|s| !s.trim().is_empty());
        let source_issue_title = event_ctx
            .as_ref()
            .and_then(|c| c.resolve_path("title"))
            .filter(|s| !s.trim().is_empty());

        let create_input = CreateQueuedTaskInput {
            project_id: project_id.clone(),
            title: task_title,
            description: format!("Triggered by automation '{}' ({})", automation.name, trigger),
            prompt: resolved_prompt.clone(),
            priority: 0,
            execution_mode: task_exec_mode,
            agent_connection_id: automation.agent_connection_id.clone(),
            config_options_json: sanitized_task_config_json,
            team_preset_id: automation.team_preset_id.clone(),
            target_node_id: automation.target_node_id.clone(),
            use_worktree: Some(automation.use_worktree),
            max_retries: 1,
            source_provider,
            source_issue_key,
            source_issue_url,
            source_issue_title,
            origin_connector_id: None,
            origin_platform: None,
            render_markdown: automation.render_markdown,
        };

        match task_queue::create_queued_task(&db, sink.as_ref(), create_input).await {
            Ok(task) => {
                if let Some(ref s) = sink {
                    s.emit(
                        "task-queue-updated",
                        json!({
                            "projectId": project_id,
                            "taskId": task.id,
                            "status": task.status,
                        }),
                    );
                }
                activity::emit_project_activity_updated(
                    &db,
                    &acp_manager,
                    sink.as_ref(),
                    &project_id,
                )
                .await;

                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_COMPLETED,
                    None,
                    None,
                    None,
                    Some(&task.id),
                    Some(format!("Enqueued task '{}' ({})", task.title, task.id)),
                    None,
                )
                .await;

                let updated_run =
                    query_as::<_, AutomationRun>("SELECT * FROM automation_runs WHERE id = ?")
                        .bind(&run.id)
                        .fetch_one(&db)
                        .await
                        .unwrap_or(run);
                return Ok(updated_run);
            }
            Err(err) => {
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_FAILED,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(format!("Failed to enqueue task: {}", err)),
                )
                .await;
                return Err(err);
            }
        }
    }

    let run_clone = run.clone();
    let trigger_owned = trigger.to_string();
    tokio::spawn(async move {
        execute_automation_run(
            db,
            acp_manager,
            sink,
            automation,
            run_clone,
            trigger_owned,
            webhook_delivery_id,
            base_dir,
        )
        .await;
    });

    Ok(run)
}

#[allow(clippy::too_many_arguments)]
async fn execute_automation_run(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    automation: Automation,
    run: AutomationRun,
    trigger: String,
    webhook_delivery_id: Option<String>,
    base_dir: String,
) {
    let prefix = if trigger == RUN_TRIGGER_WEBHOOK || trigger == RUN_TRIGGER_SOURCE_CONTROL_EVENT {
        "Webhook"
    } else {
        "Cron"
    };
    let session_title = format!(
        "[{}] {} ({})",
        prefix,
        automation.name,
        Utc::now().format("%Y-%m-%d %H:%M")
    );
    let session = match service::create_session(
        &db,
        automation.project_id.clone(),
        session_title,
        automation.agent_connection_id.clone(),
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            finish_automation_run(
                &db,
                sink.as_ref(),
                &automation,
                &run.id,
                &trigger,
                webhook_delivery_id.as_deref(),
                RUN_STATUS_FAILED,
                None,
                None,
                None,
                None,
                None,
                Some(format!("Failed to create automation session: {}", err)),
            )
            .await;
            return;
        }
    };

    let _ = query("UPDATE automation_runs SET session_id = ? WHERE id = ?")
        .bind(&session.id)
        .bind(&run.id)
        .execute(&db)
        .await;
    if let Some(ref did) = webhook_delivery_id {
        let _ = query("UPDATE webhook_deliveries SET session_id = ? WHERE id = ?")
            .bind(&session.id)
            .bind(did)
            .execute(&db)
            .await;
    }

    let mut effective_dir = base_dir.clone();
    if automation.use_worktree && automation.target_node_id.is_none() {
        let short_id: String = run.id.chars().take(8).collect();
        let branch = format!("helix/{}-{}", prefix.to_ascii_lowercase(), short_id);
        match service::create_git_worktree(&base_dir, &branch) {
            Ok((wt_path, wt_branch)) => {
                effective_dir = wt_path.clone();
                let _ = query(
                    "UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?",
                )
                .bind(&wt_path)
                .bind(&wt_branch)
                .bind(&session.id)
                .execute(&db)
                .await;
            }
            Err(err) => {
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    &trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_FAILED,
                    Some(&session.id),
                    None,
                    None,
                    None,
                    None,
                    Some(format!("Failed to create git worktree: {}", err)),
                )
                .await;
                return;
            }
        }
    }

    insert_session_message(
        &db,
        &session.id,
        "user",
        &run.resolved_prompt,
        automation.render_markdown,
    )
    .await;

    let config_overrides: HashMap<String, String> =
        serde_json::from_str(&automation.config_options_json).unwrap_or_default();

    // 1. Remote Worker dispatch when target_node_id is configured
    if let Some(ref node_id) = automation.target_node_id {
        let delegate_input = DelegateRemoteTaskInput {
            parent_session_id: session.id.clone(),
            target_node_id: node_id.clone(),
            prompt: run.resolved_prompt.clone(),
            title: Some(format!("[{}] {}", prefix, automation.name)),
            agent_connection_id: automation.agent_connection_id.clone(),
            use_worktree: automation.use_worktree,
            keep_alive: false,
            auto_approve: automation.permission_policy == "allow-all",
            config_options: config_overrides,
            detach: false,
            propagate_skills: None,
            render_markdown: automation.render_markdown,
        };
        match delegate_remote_task(sink.clone(), &db, &acp_manager, delegate_input).await {
            Ok(res) => {
                let ok = res.status == "completed";
                if !res.output.trim().is_empty() {
                    insert_session_message(&db, &session.id, "assistant", &res.output, false).await;
                }
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    &trigger,
                    webhook_delivery_id.as_deref(),
                    if ok {
                        RUN_STATUS_COMPLETED
                    } else {
                        RUN_STATUS_FAILED
                    },
                    Some(&session.id),
                    None,
                    Some(&res.remote_task_id),
                    None,
                    if ok {
                        Some(truncate_summary(&res.output, 500))
                    } else {
                        None
                    },
                    if ok {
                        None
                    } else {
                        res.error
                            .or_else(|| Some(format!("Remote worker exited with {}", res.status)))
                    },
                )
                .await;
            }
            Err(err) => {
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    &trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_FAILED,
                    Some(&session.id),
                    None,
                    None,
                    None,
                    None,
                    Some(err),
                )
                .await;
            }
        }
        return;
    }

    // 2. Teamwork preset run
    if automation.execution_mode == EXECUTION_MODE_TEAMWORK {
        let tw_input = StartTeamworkRunInput {
            session_id: session.id.clone(),
            goal_prompt: run.resolved_prompt.clone(),
            preset_id: automation.team_preset_id.clone(),
            roles: None,
            max_parallel_workers: None,
            max_retries: None,
            auto_run_plan: Some(true),
            auto_approve_workers: Some(automation.permission_policy == "allow-all"),
            auto_merge_worktrees: None,
            auto_roles: automation.team_preset_id.is_none(),
            inherited_config_options: if config_overrides.is_empty() {
                None
            } else {
                Some(config_overrides)
            },
            render_markdown: automation.render_markdown,
        };
        match teamwork::engine::start_teamwork_run(
            sink.clone(),
            db.clone(),
            acp_manager.clone(),
            tw_input,
        )
        .await
        {
            Ok(tw_run) => {
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    &trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_COMPLETED,
                    Some(&session.id),
                    Some(&tw_run.id),
                    None,
                    None,
                    Some(format!("Started Teamwork run {}", tw_run.id)),
                    None,
                )
                .await;
            }
            Err(err) => {
                finish_automation_run(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &run.id,
                    &trigger,
                    webhook_delivery_id.as_deref(),
                    RUN_STATUS_FAILED,
                    Some(&session.id),
                    None,
                    None,
                    None,
                    None,
                    Some(err),
                )
                .await;
            }
        }
        return;
    }

    // 3. Managed live ACP session execution (streaming to Mission Control & Sessions,
    //    attaching internal MCP servers like helix-notifications/helix-memory,
    //    and enforcing HeadlessPermissionPolicy without manual clicks).
    let agent = match service::resolve_agent_by_id_or_name(
        &db,
        automation
            .agent_connection_id
            .as_deref()
            .or(session.agent_connection_id.as_deref()),
    )
    .await
    {
        Ok(a) => a,
        Err(err) => {
            finish_automation_run(
                &db,
                sink.as_ref(),
                &automation,
                &run.id,
                &trigger,
                webhook_delivery_id.as_deref(),
                RUN_STATUS_FAILED,
                Some(&session.id),
                None,
                None,
                None,
                None,
                Some(err),
            )
            .await;
            return;
        }
    };

    if session.agent_connection_id.as_deref() != Some(agent.id.as_str()) {
        let now = Utc::now();
        let _ = query("UPDATE sessions SET agent_connection_id = ?, updated_at = ? WHERE id = ?")
            .bind(&agent.id)
            .bind(&now)
            .bind(&session.id)
            .execute(&db)
            .await;
    }

    if let Some(ref s) = sink {
        if let Ok(updated_session) = service::get_session(&db, session.id.clone()).await {
            if let Ok(val) = serde_json::to_value(updated_session) {
                s.emit("session-updated", val);
            }
        }
    }
    if let Some(ref pid) = automation.project_id {
        activity::emit_project_activity_updated(&db, &acp_manager, sink.as_ref(), pid).await;
    }

    let policy = HeadlessPermissionPolicy::parse(&automation.permission_policy)
        .unwrap_or(HeadlessPermissionPolicy::AllowAll);

    let working_dir_override = if automation.use_worktree {
        None
    } else {
        Some(effective_dir.clone())
    };

    match service::send_managed_headless_prompt(
        sink.clone(),
        &db,
        &acp_manager,
        session.id.clone(),
        run.resolved_prompt.clone(),
        policy,
        working_dir_override,
        config_overrides,
        Duration::from_secs(AUTOMATION_PROMPT_TIMEOUT_SECS),
    )
    .await
    {
        Ok(outcome) => {
            match evaluate_prompt_run_output(
                &db,
                &session.id,
                &outcome.output_text,
                outcome.cancelled,
            )
            .await
            {
                Ok(summary) => {
                    finish_automation_run(
                        &db,
                        sink.as_ref(),
                        &automation,
                        &run.id,
                        &trigger,
                        webhook_delivery_id.as_deref(),
                        RUN_STATUS_COMPLETED,
                        Some(&session.id),
                        None,
                        None,
                        None,
                        Some(summary),
                        None,
                    )
                    .await;
                }
                Err(diagnostic_err) => {
                    finish_automation_run(
                        &db,
                        sink.as_ref(),
                        &automation,
                        &run.id,
                        &trigger,
                        webhook_delivery_id.as_deref(),
                        RUN_STATUS_FAILED,
                        Some(&session.id),
                        None,
                        None,
                        None,
                        None,
                        Some(diagnostic_err),
                    )
                    .await;
                }
            }
        }
        Err(err) => {
            finish_automation_run(
                &db,
                sink.as_ref(),
                &automation,
                &run.id,
                &trigger,
                webhook_delivery_id.as_deref(),
                RUN_STATUS_FAILED,
                Some(&session.id),
                None,
                None,
                None,
                None,
                Some(err),
            )
            .await;
        }
    }
}

/// Spawn the background cron scheduler loop (used in both `helix-server` and desktop `src-tauri`).
pub fn spawn_automation_scheduler(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) {
    tokio::spawn(async move {
        if let Err(err) = reconcile_interrupted_automation_runs(&db).await {
            eprintln!(
                "[helix] Warning: failed to reconcile interrupted automation runs: {}",
                err
            );
        }
        let mut interval = tokio::time::interval(Duration::from_secs(SCHEDULER_POLL_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip immediate tick at t=0 so startup finishes cleanly.
        interval.tick().await;
        loop {
            interval.tick().await;
            match claim_due_automations(&db, Utc::now()).await {
                Ok(due) => {
                    for auto in due {
                        if let Err(err) = spawn_automation_execution(
                            db.clone(),
                            acp_manager.clone(),
                            sink.clone(),
                            auto,
                            RUN_TRIGGER_SCHEDULE,
                        )
                        .await
                        {
                            eprintln!("[helix] Warning: failed to execute due automation: {}", err);
                        }
                    }
                }
                Err(err) => {
                    eprintln!("[helix] Warning: automation scheduler tick failed: {}", err);
                }
            }
        }
    });
}
