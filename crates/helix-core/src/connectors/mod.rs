pub mod audio;
pub mod manager;
pub mod router;
pub mod telegram;

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration as StdDuration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as, query_scalar};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;

pub use audio::{ParakeetVoiceTranscriber, VoiceTranscribeError, VoiceTranscriber};
pub use manager::{
    ConnectorContext, ConnectorFactory, ConnectorManager, ConnectorStatusReporter,
    PendingPermissionMessage, PendingWorkflowGateMessage, PendingWorkflowGateNotePrompt,
};
pub use router::{ConnectorRouter, PromptExecutionOutcome, PromptExecutor, ServicePromptExecutor};
pub use telegram::TelegramConnector;

pub const PLATFORM_TELEGRAM: &str = "telegram";

pub const PERMISSION_POLICY_INTERACTIVE: &str = "interactive";
pub const PERMISSION_POLICY_SAFE: &str = "safe";
pub const PERMISSION_POLICY_ALLOW_ALL: &str = "allow-all";
pub const PERMISSION_POLICY_DENY_ALL: &str = "deny-all";

pub const BINDING_KIND_CAPTAIN: &str = "captain";
pub const BINDING_KIND_SESSION: &str = "session";

pub const MESSAGE_DIRECTION_INBOUND: &str = "inbound";
pub const MESSAGE_DIRECTION_OUTBOUND: &str = "outbound";

pub const CONNECTOR_STATUS_CHANGED_EVENT: &str = "connector-status-changed";
pub const CONNECTOR_EVENT_LOGGED_EVENT: &str = "connector-event-logged";
pub const CONNECTOR_UPDATED_EVENT: &str = "connector-updated";

pub const CONNECTOR_MODE_CAPTAIN: &str = "captain";
pub const CONNECTOR_MODE_DIRECT: &str = "direct";
pub const CONNECTOR_MODE_TASK_QUEUE: &str = "task_queue";

pub const CALLBACK_TOKEN_PREFIX: &str = "cb:";
pub const MAX_CALLBACK_DATA_BYTES: usize = 64;
const DEFAULT_CALLBACK_TOKEN_CAPACITY: usize = 4096;
const DEFAULT_CALLBACK_TOKEN_TTL_SECS: u64 = 86_400;

pub const DEFAULT_PAIRING_TTL_SECS: i64 = 600;
const MIN_PAIRING_TTL_SECS: i64 = 30;
const MAX_PAIRING_TTL_SECS: i64 = 86_400;

fn deserialize_nullable_opt<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

fn default_true() -> bool {
    true
}

fn default_permission_policy() -> String {
    PERMISSION_POLICY_INTERACTIVE.to_string()
}

fn default_empty_json() -> String {
    "{}".to_string()
}

fn default_sender_role() -> String {
    "user".to_string()
}

fn normalize_optional_str(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn normalize_platform(platform: &str) -> Result<String, String> {
    let normalized = platform.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Err("Connector platform cannot be empty".to_string());
    }
    if !normalized
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    {
        return Err(format!(
            "Invalid connector platform '{}'. Only lowercase letters, numbers, '_' and '-' are allowed.",
            platform
        ));
    }
    Ok(normalized)
}

pub fn normalize_permission_policy(policy: &str) -> Result<String, String> {
    match policy.trim().to_ascii_lowercase().as_str() {
        "" | "interactive" => Ok(PERMISSION_POLICY_INTERACTIVE.to_string()),
        "safe" => Ok(PERMISSION_POLICY_SAFE.to_string()),
        "allow-all" | "allow_all" | "auto-approve" | "auto_approve" => {
            Ok(PERMISSION_POLICY_ALLOW_ALL.to_string())
        }
        "deny-all" | "deny_all" | "read-only" | "read_only" => {
            Ok(PERMISSION_POLICY_DENY_ALL.to_string())
        }
        other => Err(format!(
            "Invalid permission_policy '{}'. Expected 'interactive', 'safe', 'allow-all', or 'deny-all'.",
            other
        )),
    }
}

pub fn normalize_binding_kind(kind: &str) -> Result<String, String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "" | "session" => Ok(BINDING_KIND_SESSION.to_string()),
        "captain" | "dispatcher" => Ok(BINDING_KIND_CAPTAIN.to_string()),
        other => Err(format!(
            "Invalid binding_kind '{}'. Expected 'session' or 'captain'.",
            other
        )),
    }
}

fn normalize_connector_mode_opt(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "captain" | "dispatcher" => Some(CONNECTOR_MODE_CAPTAIN),
        "direct" | "direct_session" | "direct-session" | "session" => Some(CONNECTOR_MODE_DIRECT),
        "task_queue" | "task-queue" | "direct_task" | "direct-task" | "task" => {
            Some(CONNECTOR_MODE_TASK_QUEUE)
        }
        _ => None,
    }
}

/// Normalize a connector execution mode string into its canonical value
/// (`"captain"`, `"direct"`, or `"task_queue"`).
/// Legacy `"dispatcher"` is accepted as a silent alias for `"captain"`.
pub fn normalize_connector_mode(raw: &str) -> Result<String, String> {
    normalize_connector_mode_opt(raw)
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "Invalid connector mode '{}'. Expected 'captain', 'direct', or 'task_queue'.",
                raw.trim()
            )
        })
}

/// Parse the canonical connector execution mode from `config_json`, checking
/// `executionMode`, `execution_mode`, and `mode`.
pub fn parse_connector_mode(config_json: &str) -> Option<String> {
    let val = serde_json::from_str::<Value>(config_json).ok()?;
    let obj = val.as_object()?;
    for key in ["executionMode", "execution_mode", "mode"] {
        if let Some(raw) = obj.get(key).and_then(|v| v.as_str()) {
            if let Some(canonical) = normalize_connector_mode_opt(raw) {
                return Some(canonical.to_string());
            }
        }
    }
    None
}

/// Update `config_json` with a validated connector mode, writing both `mode` and
/// `executionMode` in sync (and clearing legacy `execution_mode`).
pub fn set_connector_mode_in_config_json(config_json: &str, mode: &str) -> Result<String, String> {
    let canonical = normalize_connector_mode(mode)?;
    let mut obj = parse_json_object(config_json)?;
    obj.insert("mode".to_string(), Value::String(canonical.clone()));
    obj.insert("executionMode".to_string(), Value::String(canonical));
    obj.remove("execution_mode");
    serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())
}

/// Set or remove a single key/value pair in `config_json.defaultConfigOptions`
/// (migrating any legacy `default_config_options` entries and removing the legacy key).
pub fn set_connector_default_config_option_in_config_json(
    config_json: &str,
    option_id: &str,
    value: &str,
) -> Result<String, String> {
    let key = option_id.trim();
    if key.is_empty() {
        return Err("Config option ID cannot be empty".to_string());
    }
    let val = value.trim();
    let mut obj = parse_json_object(config_json)?;
    let mut merged = serde_json::Map::new();
    for legacy_key in ["default_config_options", "defaultConfigOptions"] {
        if let Some(existing) = obj.get(legacy_key).and_then(|v| v.as_object()) {
            for (k, v) in existing {
                let clean_k = k.trim();
                if clean_k.is_empty() {
                    continue;
                }
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    merged.insert(clean_k.to_string(), Value::String(s.to_string()));
                }
            }
        }
    }
    if val.is_empty() {
        merged.remove(key);
    } else {
        merged.insert(key.to_string(), Value::String(val.to_string()));
    }
    obj.remove("default_config_options");
    if merged.is_empty() {
        obj.remove("defaultConfigOptions");
    } else {
        obj.insert("defaultConfigOptions".to_string(), Value::Object(merged));
    }
    serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())
}

/// Clear `defaultConfigOptions` (and legacy `default_config_options`) from `config_json`.
pub fn clear_connector_default_config_options_in_config_json(
    config_json: &str,
) -> Result<String, String> {
    let mut obj = parse_json_object(config_json)?;
    obj.remove("defaultConfigOptions");
    obj.remove("default_config_options");
    serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())
}

fn sync_connector_mode_object(
    obj: &mut serde_json::Map<String, Value>,
    prev_obj: Option<&serde_json::Map<String, Value>>,
) {
    let new_exec = obj
        .get("executionMode")
        .or_else(|| obj.get("execution_mode"))
        .and_then(|v| v.as_str())
        .and_then(normalize_connector_mode_opt);
    let new_mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .and_then(normalize_connector_mode_opt);

    let resolved = if let Some(prev) = prev_obj {
        let prev_exec = prev
            .get("executionMode")
            .or_else(|| prev.get("execution_mode"))
            .and_then(|v| v.as_str())
            .and_then(normalize_connector_mode_opt);
        let prev_mode = prev
            .get("mode")
            .and_then(|v| v.as_str())
            .and_then(normalize_connector_mode_opt);

        if new_mode.is_some() && new_mode != prev_mode && new_exec == prev_exec {
            new_mode
        } else if new_exec.is_some() && new_exec != prev_exec && new_mode == prev_mode {
            new_exec
        } else {
            new_exec.or(new_mode)
        }
    } else {
        new_exec.or(new_mode)
    };

    if let Some(canonical) = resolved {
        obj.insert("mode".to_string(), Value::String(canonical.to_string()));
        obj.insert(
            "executionMode".to_string(),
            Value::String(canonical.to_string()),
        );
        obj.remove("execution_mode");
    }
}

/// Emit a `"connector-updated"` event with payload `{ "connectorId": "<id>" }`.
pub fn emit_connector_updated(sink: Option<&Arc<dyn EventSink>>, connector_id: &str) {
    if let Some(s) = sink {
        s.emit(
            CONNECTOR_UPDATED_EVENT,
            json!({ "connectorId": connector_id }),
        );
    }
}

// ---------------------------------------------------------------------------
// <=64-Byte Inline Callback Token Store
// ---------------------------------------------------------------------------

/// Structured action payload stored behind a short (`<= 64`-byte) inline
/// keyboard callback token (`"cb:<hex>"`) so arbitrarily long ACP agent,
/// model, config option, value, or project IDs never get truncated by
/// Telegram's 64-byte `callback_data` limit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConnectorCallbackAction {
    SetConfigOption {
        option_id: String,
        value: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    PickConfigOption {
        option_id: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    SetAgent {
        agent_connection_id: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    SetPermissionPolicy {
        policy: String,
    },
    SetMode {
        mode: String,
    },
    SetProject {
        project_id: Option<String>,
        #[serde(default)]
        thread_id: Option<String>,
    },
    CancelTask {
        task_id: String,
    },
    RetryTask {
        task_id: String,
    },
    SwitchSession {
        session_id: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    AnswerCaptainQuestion {
        session_id: String,
        #[serde(default)]
        message_id: Option<String>,
        answer: String,
        #[serde(default)]
        original_html: Option<String>,
        #[serde(default)]
        thread_id: Option<String>,
    },
    ResolveWorkflowGate {
        run_id: String,
        task_id: String,
        decision: String,
    },
    Custom {
        action: String,
        payload: Value,
    },
}

struct CallbackTokenEntry {
    connector_id: String,
    action: ConnectorCallbackAction,
    created_at: Instant,
}

struct CallbackTokenStoreInner {
    entries: HashMap<String, CallbackTokenEntry>,
    order: VecDeque<String>,
}

/// Thread-safe, bounded, TTL-expiring registry mapping compact `cb:<hex>`
/// callback tokens (15 bytes, well under Telegram's 64-byte limit) to
/// arbitrary-length [`ConnectorCallbackAction`] payloads.
pub struct CallbackTokenStore {
    inner: Mutex<CallbackTokenStoreInner>,
    max_entries: usize,
    ttl: StdDuration,
}

impl Default for CallbackTokenStore {
    fn default() -> Self {
        Self::new()
    }
}

impl CallbackTokenStore {
    pub fn new() -> Self {
        Self::with_limits(
            DEFAULT_CALLBACK_TOKEN_CAPACITY,
            StdDuration::from_secs(DEFAULT_CALLBACK_TOKEN_TTL_SECS),
        )
    }

    pub fn with_limits(max_entries: usize, ttl: StdDuration) -> Self {
        Self {
            inner: Mutex::new(CallbackTokenStoreInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
            }),
            max_entries: max_entries.max(1),
            ttl,
        }
    }

    /// Returns `true` if `callback_data` uses the short-token prefix (`"cb:"`).
    pub fn is_token(callback_data: &str) -> bool {
        callback_data.trim().starts_with(CALLBACK_TOKEN_PREFIX)
    }

    fn prune_expired_locked(&self, guard: &mut CallbackTokenStoreInner, now: Instant) {
        while let Some(front_key) = guard.order.front() {
            let expired = match guard.entries.get(front_key) {
                Some(entry) => now.saturating_duration_since(entry.created_at) >= self.ttl,
                None => true,
            };
            if expired {
                if let Some(key) = guard.order.pop_front() {
                    guard.entries.remove(&key);
                }
            } else {
                break;
            }
        }
    }

    /// Store `action` scoped to `connector_id` and return a `<= 64`-byte
    /// callback token (`"cb:<12-hex-chars>"`).
    pub fn register(&self, connector_id: &str, action: ConnectorCallbackAction) -> String {
        let now = Instant::now();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.prune_expired_locked(&mut guard, now);

        while guard.entries.len() >= self.max_entries {
            if let Some(oldest) = guard.order.pop_front() {
                guard.entries.remove(&oldest);
            } else {
                break;
            }
        }

        let token = loop {
            let simple = Uuid::new_v4().simple().to_string();
            let candidate = format!("{}{}", CALLBACK_TOKEN_PREFIX, &simple[..12]);
            if !guard.entries.contains_key(&candidate) {
                break candidate;
            }
        };
        debug_assert!(token.len() <= MAX_CALLBACK_DATA_BYTES);

        guard.entries.insert(
            token.clone(),
            CallbackTokenEntry {
                connector_id: connector_id.to_string(),
                action,
                created_at: now,
            },
        );
        guard.order.push_back(token.clone());
        token
    }

    /// Resolve a token for `connector_id` without consuming it (so multiple
    /// buttons on the same message remain clickable until TTL/eviction).
    pub fn resolve(
        &self,
        connector_id: &str,
        callback_data: &str,
    ) -> Option<ConnectorCallbackAction> {
        let key = callback_data.trim();
        if !Self::is_token(key) {
            return None;
        }
        let now = Instant::now();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.prune_expired_locked(&mut guard, now);
        let entry = guard.entries.get(key)?;
        if entry.connector_id != connector_id {
            return None;
        }
        if now.saturating_duration_since(entry.created_at) >= self.ttl {
            guard.entries.remove(key);
            return None;
        }
        Some(entry.action.clone())
    }

    /// Resolve and remove a token for `connector_id` (single-use lookup).
    pub fn take(
        &self,
        connector_id: &str,
        callback_data: &str,
    ) -> Option<ConnectorCallbackAction> {
        let key = callback_data.trim();
        if !Self::is_token(key) {
            return None;
        }
        let now = Instant::now();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.prune_expired_locked(&mut guard, now);
        let matches = guard
            .entries
            .get(key)
            .map(|e| {
                e.connector_id == connector_id
                    && now.saturating_duration_since(e.created_at) < self.ttl
            })
            .unwrap_or(false);
        if !matches {
            return None;
        }
        guard.entries.remove(key).map(|e| e.action)
    }

    pub fn len(&self) -> usize {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Build Telegram inline keyboard button rows for structured `captain_ask_user` options,
/// registering each option as a short `cb:<hex>` token in `callback_tokens`.
pub fn build_captain_ask_user_buttons(
    callback_tokens: &CallbackTokenStore,
    connector_id: &str,
    session_id: &str,
    message_id: Option<&str>,
    original_html: &str,
    thread_id: Option<&str>,
    options: &[crate::captain::CaptainAskOption],
) -> Vec<Vec<OutboundActionButton>> {
    if options.is_empty() {
        return Vec::new();
    }
    let all_short = options.len() <= 4 && options.iter().all(|o| o.label.chars().count() <= 18);
    let per_row = if all_short { 2 } else { 1 };
    let mut rows: Vec<Vec<OutboundActionButton>> = Vec::new();
    let mut current_row: Vec<OutboundActionButton> = Vec::new();

    for opt in options {
        let token = callback_tokens.register(
            connector_id,
            ConnectorCallbackAction::AnswerCaptainQuestion {
                session_id: session_id.to_string(),
                message_id: message_id.map(str::to_string),
                answer: opt.label.clone(),
                original_html: Some(original_html.to_string()),
                thread_id: thread_id.map(str::to_string),
            },
        );
        let label = if opt.label.chars().count() > 48 {
            let prefix: String = opt.label.chars().take(47).collect();
            format!("{}…", prefix)
        } else {
            opt.label.clone()
        };
        current_row.push(OutboundActionButton {
            label,
            callback_data: token,
        });
        if current_row.len() >= per_row {
            rows.push(std::mem::take(&mut current_row));
        }
    }
    if !current_row.is_empty() {
        rows.push(current_row);
    }
    rows
}

fn format_gate_button_label(prefix: &str, raw_label: &str, fallback: &str) -> String {
    let trimmed = raw_label.trim();
    let base = if trimmed.is_empty() {
        fallback
    } else {
        trimmed
    };
    let already_prefixed = base.starts_with('✓')
        || base.starts_with('✅')
        || base.starts_with('✎')
        || base.starts_with('✏')
        || base.starts_with('✕')
        || base.starts_with('❌');
    let full = if already_prefixed {
        base.to_string()
    } else {
        format!("{} {}", prefix, base)
    };
    if full.chars().count() > 36 {
        let clipped: String = full.chars().take(35).collect();
        format!("{}…", clipped)
    } else {
        full
    }
}

/// Build Telegram inline keyboard button rows for a paused workflow `human_gate`,
/// encoding each decision as a compact `cb:<hex>` token (`<= 64` bytes) in `callback_tokens`.
pub fn build_workflow_gate_buttons(
    callback_tokens: &CallbackTokenStore,
    connector_id: &str,
    payload: &crate::teamwork::WorkflowGatePayload,
) -> Vec<Vec<OutboundActionButton>> {
    let mut primary_row: Vec<OutboundActionButton> = Vec::new();
    let mut secondary_row: Vec<OutboundActionButton> = Vec::new();

    if payload.available_actions.approve.enabled {
        let token = callback_tokens.register(
            connector_id,
            ConnectorCallbackAction::ResolveWorkflowGate {
                run_id: payload.run_id.clone(),
                task_id: payload.task_id.clone(),
                decision: "approve".to_string(),
            },
        );
        primary_row.push(OutboundActionButton {
            label: format_gate_button_label("✓", &payload.available_actions.approve.label, "Approve"),
            callback_data: token,
        });
    }

    if payload.available_actions.request_changes.enabled {
        let token = callback_tokens.register(
            connector_id,
            ConnectorCallbackAction::ResolveWorkflowGate {
                run_id: payload.run_id.clone(),
                task_id: payload.task_id.clone(),
                decision: "request_changes".to_string(),
            },
        );
        primary_row.push(OutboundActionButton {
            label: format_gate_button_label(
                "✎",
                &payload.available_actions.request_changes.label,
                "Request Changes",
            ),
            callback_data: token,
        });
    }

    if payload.available_actions.abort.enabled {
        let token = callback_tokens.register(
            connector_id,
            ConnectorCallbackAction::ResolveWorkflowGate {
                run_id: payload.run_id.clone(),
                task_id: payload.task_id.clone(),
                decision: "abort".to_string(),
            },
        );
        let btn = OutboundActionButton {
            label: format_gate_button_label("✕", &payload.available_actions.abort.label, "Abort"),
            callback_data: token,
        };
        if primary_row.len() >= 2 {
            secondary_row.push(btn);
        } else {
            primary_row.push(btn);
        }
    }

    let mut rows = Vec::new();
    if !primary_row.is_empty() {
        rows.push(primary_row);
    }
    if !secondary_row.is_empty() {
        rows.push(secondary_row);
    }
    rows
}

// ---------------------------------------------------------------------------
// Database Records & Input DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MessagingConnectorRecord {
    pub id: String,
    pub platform: String,
    pub name: String,
    pub enabled: bool,
    pub token_secret_id: Option<String>,
    pub default_project_id: Option<String>,
    pub default_agent_connection_id: Option<String>,
    pub permission_policy: String,
    pub forward_all_notifications: bool,
    pub mirror_desktop_updates: bool,
    pub config_json: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMessagingConnectorInput {
    pub platform: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub token_secret_id: Option<String>,
    #[serde(default)]
    pub default_project_id: Option<String>,
    #[serde(default)]
    pub default_agent_connection_id: Option<String>,
    #[serde(default = "default_permission_policy")]
    pub permission_policy: String,
    #[serde(default)]
    pub forward_all_notifications: bool,
    #[serde(default = "default_true")]
    pub mirror_desktop_updates: bool,
    #[serde(default = "default_empty_json")]
    pub config_json: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMessagingConnectorInput {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_nullable_opt")]
    pub token_secret_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_opt")]
    pub default_project_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_opt")]
    pub default_agent_connection_id: Option<Option<String>>,
    pub permission_policy: Option<String>,
    pub forward_all_notifications: Option<bool>,
    pub mirror_desktop_updates: Option<bool>,
    pub config_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorAllowedSender {
    pub id: String,
    pub connector_id: String,
    pub platform_user_id: String,
    pub platform_username: Option<String>,
    pub display_name: Option<String>,
    pub role: String,
    pub paired_at: DateTime<Utc>,
    pub last_seen_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddConnectorAllowedSenderInput {
    pub platform_user_id: String,
    #[serde(default)]
    pub platform_username: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default = "default_sender_role")]
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPairingCode {
    pub id: String,
    pub connector_id: String,
    pub code: String,
    pub expires_at: DateTime<Utc>,
    pub consumed_at: Option<DateTime<Utc>>,
    pub consumed_by_platform_user_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorThreadBinding {
    pub id: String,
    pub connector_id: String,
    pub external_chat_id: String,
    pub external_thread_id: String,
    pub session_id: String,
    pub binding_kind: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertThreadBindingInput {
    pub connector_id: String,
    pub external_chat_id: String,
    #[serde(default)]
    pub external_thread_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub binding_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorMessageLink {
    pub id: String,
    pub connector_id: String,
    pub session_id: Option<String>,
    pub message_id: Option<String>,
    pub external_chat_id: String,
    pub external_message_id: String,
    pub direction: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMessageLinkInput {
    pub connector_id: String,
    pub session_id: Option<String>,
    pub message_id: Option<String>,
    pub external_chat_id: String,
    pub external_message_id: String,
    pub direction: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorEvent {
    pub id: String,
    pub connector_id: String,
    pub event_type: String,
    pub level: String,
    pub summary: String,
    pub payload_json: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorRuntimeState {
    Stopped,
    Starting,
    Connected,
    Reconnecting,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    pub connector_id: String,
    pub platform: String,
    pub name: String,
    pub enabled: bool,
    pub state: ConnectorRuntimeState,
    pub bot_username: Option<String>,
    pub last_error: Option<String>,
    pub connected_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorTestResult {
    pub ok: bool,
    pub platform: String,
    pub bot_id: Option<String>,
    pub bot_username: Option<String>,
    pub display_name: Option<String>,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Platform-Agnostic Messaging Abstractions & Async Trait
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundAttachment {
    /// `"voice"`, `"audio"`, `"photo"`, `"document"`, etc.
    pub kind: String,
    pub file_id: String,
    pub file_name: Option<String>,
    pub mime_type: Option<String>,
    pub file_size: Option<u64>,
    pub duration_secs: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundMessage {
    pub connector_id: String,
    pub platform: String,
    pub external_chat_id: String,
    pub external_thread_id: Option<String>,
    pub external_message_id: String,
    pub sender_id: String,
    pub sender_username: Option<String>,
    pub sender_display_name: Option<String>,
    pub text: String,
    pub reply_to_message_id: Option<String>,
    #[serde(default)]
    pub attachments: Vec<InboundAttachment>,
    pub received_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundCallbackAction {
    pub connector_id: String,
    pub platform: String,
    pub callback_id: String,
    pub external_chat_id: String,
    pub external_message_id: Option<String>,
    pub sender_id: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundActionButton {
    pub label: String,
    pub callback_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundMessage {
    pub external_chat_id: String,
    pub external_thread_id: Option<String>,
    pub reply_to_message_id: Option<String>,
    pub text: String,
    pub parse_mode: Option<String>,
    #[serde(default)]
    pub buttons: Vec<Vec<OutboundActionButton>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundSendResult {
    pub external_message_id: String,
}

#[async_trait]
pub trait MessagingConnector: Send + Sync {
    fn connector_id(&self) -> &str;
    fn platform(&self) -> &str;

    async fn start(&self) -> Result<(), String>;
    async fn stop(&self) -> Result<(), String>;
    async fn test_connection(&self) -> Result<ConnectorTestResult, String>;

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String>;

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String>;

    async fn send_typing(&self, _chat_id: &str, _thread_id: Option<&str>) -> Result<(), String> {
        Ok(())
    }

    async fn answer_callback(
        &self,
        _callback_id: &str,
        _text: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn download_file(&self, _file_id: &str) -> Result<(String, Vec<u8>), String> {
        Err("File downloads are not supported by this connector".to_string())
    }
}

/// Handles normalized inbound messages and inline button callbacks delivered by
/// platform adapters (e.g., Telegram long polling).
#[async_trait]
pub trait InboundHandler: Send + Sync {
    async fn handle_message(
        &self,
        connector: Arc<dyn MessagingConnector>,
        msg: InboundMessage,
    ) -> Result<(), String>;

    async fn handle_callback(
        &self,
        connector: Arc<dyn MessagingConnector>,
        callback: InboundCallbackAction,
    ) -> Result<(), String>;
}

/// Registers all built-in messaging connector adapters (currently Telegram) and
/// attaches the default [`ConnectorRouter`] to `acp_manager.connector_manager`.
pub async fn register_builtin_connectors(
    db: Db,
    acp_manager: &Arc<crate::service::AcpSessionManager>,
    event_sink: Option<Arc<dyn EventSink>>,
) {
    let router = Arc::new(ConnectorRouter::new(
        db,
        Arc::downgrade(acp_manager),
        event_sink,
    ));
    acp_manager
        .connector_manager
        .set_inbound_handler(router)
        .await;
    acp_manager
        .connector_manager
        .register_factory(
            PLATFORM_TELEGRAM,
            Arc::new(|ctx: ConnectorContext| {
                let adapter = TelegramConnector::new(ctx)?;
                Ok(Arc::new(adapter) as Arc<dyn MessagingConnector>)
            }),
        )
        .await;
}

// ---------------------------------------------------------------------------
// Connector CRUD
// ---------------------------------------------------------------------------

pub async fn list_connectors(db: &Db) -> Result<Vec<MessagingConnectorRecord>, String> {
    query_as::<_, MessagingConnectorRecord>(
        "SELECT * FROM messaging_connectors ORDER BY created_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_connector(db: &Db, id: &str) -> Result<MessagingConnectorRecord, String> {
    query_as::<_, MessagingConnectorRecord>("SELECT * FROM messaging_connectors WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Messaging connector '{}' not found", id))
}

fn unwrap_secret_ref(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("{{secret:")
        .and_then(|s| s.strip_suffix("}}"))
    {
        inner.trim()
    } else {
        trimmed
    }
}

async fn resolve_token_secret_id(db: &Db, opt: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = normalize_optional_str(opt) else {
        return Ok(None);
    };
    let lookup = unwrap_secret_ref(&raw);
    if lookup.is_empty() {
        return Ok(None);
    }

    let found: Option<String> = query_scalar(
        "SELECT id FROM secrets WHERE id = ? OR name = ? COLLATE NOCASE LIMIT 1",
    )
    .bind(lookup)
    .bind(lookup)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;

    match found {
        Some(id) => Ok(Some(id)),
        None => Err(format!("Bot token secret '{}' was not found", lookup)),
    }
}

async fn validate_default_project_id(
    db: &Db,
    opt: Option<String>,
) -> Result<Option<String>, String> {
    let Some(id) = normalize_optional_str(opt) else {
        return Ok(None);
    };
    let found: Option<String> = query_scalar("SELECT id FROM projects WHERE id = ? LIMIT 1")
        .bind(&id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    match found {
        Some(found_id) => Ok(Some(found_id)),
        None => Err(format!("Default project '{}' was not found", id)),
    }
}

async fn validate_default_agent_connection_id(
    db: &Db,
    opt: Option<String>,
) -> Result<Option<String>, String> {
    let Some(id) = normalize_optional_str(opt) else {
        return Ok(None);
    };
    let found: Option<String> =
        query_scalar("SELECT id FROM agent_connections WHERE id = ? LIMIT 1")
            .bind(&id)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?;

    match found {
        Some(found_id) => Ok(Some(found_id)),
        None => Err(format!("Default agent connection '{}' was not found", id)),
    }
}

pub async fn create_connector(
    db: &Db,
    input: CreateMessagingConnectorInput,
) -> Result<MessagingConnectorRecord, String> {
    let platform = normalize_platform(&input.platform)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Connector name cannot be empty".to_string());
    }
    let permission_policy = normalize_permission_policy(&input.permission_policy)?;
    let mut cfg_obj = parse_json_object(&input.config_json)?;
    sync_connector_mode_object(&mut cfg_obj, None);
    let config_json = serde_json::to_string(&Value::Object(cfg_obj)).map_err(|e| e.to_string())?;
    let token_secret_id = resolve_token_secret_id(db, input.token_secret_id).await?;
    let default_project_id = validate_default_project_id(db, input.default_project_id).await?;
    let default_agent_connection_id =
        validate_default_agent_connection_id(db, input.default_agent_connection_id).await?;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO messaging_connectors (
            id, platform, name, enabled, token_secret_id,
            default_project_id, default_agent_connection_id,
            permission_policy, forward_all_notifications, mirror_desktop_updates,
            config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&platform)
    .bind(&name)
    .bind(input.enabled)
    .bind(&token_secret_id)
    .bind(&default_project_id)
    .bind(&default_agent_connection_id)
    .bind(&permission_policy)
    .bind(input.forward_all_notifications)
    .bind(input.mirror_desktop_updates)
    .bind(&config_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_connector(db, &id).await
}

pub async fn update_connector(
    db: &Db,
    id: &str,
    input: UpdateMessagingConnectorInput,
) -> Result<MessagingConnectorRecord, String> {
    let existing = get_connector(db, id).await?;

    let name = match input.name {
        Some(n) => {
            let trimmed = n.trim().to_string();
            if trimmed.is_empty() {
                return Err("Connector name cannot be empty".to_string());
            }
            trimmed
        }
        None => existing.name,
    };
    let enabled = input.enabled.unwrap_or(existing.enabled);
    let token_secret_id = match input.token_secret_id {
        Some(opt) => resolve_token_secret_id(db, opt).await?,
        None => existing.token_secret_id,
    };
    let default_project_id = match input.default_project_id {
        Some(opt) => validate_default_project_id(db, opt).await?,
        None => existing.default_project_id,
    };
    let default_agent_connection_id = match input.default_agent_connection_id {
        Some(opt) => validate_default_agent_connection_id(db, opt).await?,
        None => existing.default_agent_connection_id,
    };
    let permission_policy = match input.permission_policy {
        Some(p) => normalize_permission_policy(&p)?,
        None => existing.permission_policy,
    };
    let forward_all_notifications = input
        .forward_all_notifications
        .unwrap_or(existing.forward_all_notifications);
    let mirror_desktop_updates = input
        .mirror_desktop_updates
        .unwrap_or(existing.mirror_desktop_updates);
    let config_json = match input.config_json {
        Some(raw) => {
            let prev_obj = parse_json_object(&existing.config_json).unwrap_or_default();
            let mut next_obj = parse_json_object(&raw)?;
            sync_connector_mode_object(&mut next_obj, Some(&prev_obj));
            serde_json::to_string(&Value::Object(next_obj)).map_err(|e| e.to_string())?
        }
        None => existing.config_json,
    };
    let now = Utc::now();

    query(
        "UPDATE messaging_connectors SET
            name = ?, enabled = ?, token_secret_id = ?,
            default_project_id = ?, default_agent_connection_id = ?,
            permission_policy = ?, forward_all_notifications = ?,
            mirror_desktop_updates = ?, config_json = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&name)
    .bind(enabled)
    .bind(&token_secret_id)
    .bind(&default_project_id)
    .bind(&default_agent_connection_id)
    .bind(&permission_policy)
    .bind(forward_all_notifications)
    .bind(mirror_desktop_updates)
    .bind(&config_json)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_connector(db, id).await
}

/// Update a connector's settings and emit a `"connector-updated"` event via `sink`.
pub async fn update_connector_with_sink(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
    input: UpdateMessagingConnectorInput,
) -> Result<MessagingConnectorRecord, String> {
    let record = update_connector(db, id, input).await?;
    emit_connector_updated(sink, &record.id);
    Ok(record)
}

pub async fn delete_connector(db: &Db, id: &str) -> Result<(), String> {
    let res = query("DELETE FROM messaging_connectors WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    if res.rows_affected() == 0 {
        return Err(format!("Messaging connector '{}' not found", id));
    }
    Ok(())
}

/// Merge key-value pairs into a connector's `config_json` object in SQLite without
/// overwriting unrelated keys (used e.g. to persist Telegram `lastUpdateId`).
/// Keeps `mode` and `executionMode` synchronized when either is updated.
pub async fn patch_connector_config_json(
    db: &Db,
    id: &str,
    patch: serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let existing = get_connector(db, id).await?;
    let prev_obj = serde_json::from_str::<Value>(&existing.config_json)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut obj = prev_obj.clone();
    for (k, v) in patch {
        obj.insert(k, v);
    }
    sync_connector_mode_object(&mut obj, Some(&prev_obj));
    let merged = Value::Object(obj);
    let serialized = serde_json::to_string(&merged).map_err(|e| e.to_string())?;
    let now = Utc::now();
    query("UPDATE messaging_connectors SET config_json = ?, updated_at = ? WHERE id = ?")
        .bind(&serialized)
        .bind(&now)
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(merged)
}

/// Merge key-value pairs into a connector's `config_json` object and emit a
/// `"connector-updated"` event via `sink`.
pub async fn patch_connector_config_json_with_sink(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    id: &str,
    patch: serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let merged = patch_connector_config_json(db, id, patch).await?;
    emit_connector_updated(sink, id);
    Ok(merged)
}

// ---------------------------------------------------------------------------
// Allowed Senders & Pairing Codes
// ---------------------------------------------------------------------------

pub async fn list_allowed_senders(
    db: &Db,
    connector_id: &str,
) -> Result<Vec<ConnectorAllowedSender>, String> {
    let _ = get_connector(db, connector_id).await?;
    query_as::<_, ConnectorAllowedSender>(
        "SELECT * FROM connector_allowed_senders
         WHERE connector_id = ?
         ORDER BY paired_at DESC",
    )
    .bind(connector_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn is_sender_allowed(
    db: &Db,
    connector_id: &str,
    platform_user_id: &str,
) -> Result<bool, String> {
    let count: i64 = query_scalar(
        "SELECT COUNT(*) FROM connector_allowed_senders
         WHERE connector_id = ? AND platform_user_id = ?",
    )
    .bind(connector_id)
    .bind(platform_user_id.trim())
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

pub async fn add_allowed_sender(
    db: &Db,
    connector_id: &str,
    input: AddConnectorAllowedSenderInput,
) -> Result<ConnectorAllowedSender, String> {
    let _ = get_connector(db, connector_id).await?;
    let platform_user_id = input.platform_user_id.trim().to_string();
    if platform_user_id.is_empty() {
        return Err("platformUserId cannot be empty".to_string());
    }
    let role = match input.role.trim().to_ascii_lowercase().as_str() {
        "" | "user" => "user".to_string(),
        "admin" => "admin".to_string(),
        other => {
            return Err(format!(
                "Invalid sender role '{}'. Expected 'user' or 'admin'.",
                other
            ));
        }
    };
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO connector_allowed_senders (
            id, connector_id, platform_user_id, platform_username, display_name, role, paired_at, last_seen_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connector_id, platform_user_id) DO UPDATE SET
            platform_username = COALESCE(excluded.platform_username, connector_allowed_senders.platform_username),
            display_name = COALESCE(excluded.display_name, connector_allowed_senders.display_name),
            role = excluded.role,
            last_seen_at = excluded.last_seen_at",
    )
    .bind(&id)
    .bind(connector_id)
    .bind(&platform_user_id)
    .bind(normalize_optional_str(input.platform_username))
    .bind(normalize_optional_str(input.display_name))
    .bind(&role)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, ConnectorAllowedSender>(
        "SELECT * FROM connector_allowed_senders
         WHERE connector_id = ? AND platform_user_id = ?",
    )
    .bind(connector_id)
    .bind(&platform_user_id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn touch_allowed_sender(
    db: &Db,
    connector_id: &str,
    platform_user_id: &str,
) -> Result<(), String> {
    let now = Utc::now();
    query(
        "UPDATE connector_allowed_senders SET last_seen_at = ?
         WHERE connector_id = ? AND platform_user_id = ?",
    )
    .bind(&now)
    .bind(connector_id)
    .bind(platform_user_id.trim())
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn remove_allowed_sender(
    db: &Db,
    connector_id: &str,
    sender_id: &str,
) -> Result<(), String> {
    let res = query(
        "DELETE FROM connector_allowed_senders
         WHERE connector_id = ? AND (id = ? OR platform_user_id = ?)",
    )
    .bind(connector_id)
    .bind(sender_id.trim())
    .bind(sender_id.trim())
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    if res.rows_affected() == 0 {
        return Err(format!(
            "Allowed sender '{}' not found for connector '{}'",
            sender_id, connector_id
        ));
    }
    Ok(())
}

fn generate_pairing_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw = Uuid::new_v4();
    let bytes = raw.as_bytes();
    let mut suffix = String::with_capacity(6);
    for b in bytes.iter().take(6) {
        let idx = (*b as usize) % ALPHABET.len();
        suffix.push(ALPHABET[idx] as char);
    }
    format!("HLX-{}", suffix)
}

pub async fn create_pairing_code(
    db: &Db,
    connector_id: &str,
    ttl_seconds: Option<i64>,
) -> Result<ConnectorPairingCode, String> {
    let _ = get_connector(db, connector_id).await?;
    let ttl = ttl_seconds
        .unwrap_or(DEFAULT_PAIRING_TTL_SECS)
        .clamp(MIN_PAIRING_TTL_SECS, MAX_PAIRING_TTL_SECS);
    let id = Uuid::new_v4().to_string();
    let code = generate_pairing_code();
    let now = Utc::now();
    let expires_at = now + Duration::seconds(ttl);

    query(
        "INSERT INTO connector_pairing_codes (
            id, connector_id, code, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(connector_id)
    .bind(&code)
    .bind(&expires_at)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, ConnectorPairingCode>("SELECT * FROM connector_pairing_codes WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn consume_pairing_code(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    connector_id: &str,
    code: &str,
    platform_user_id: &str,
    platform_username: Option<String>,
    display_name: Option<String>,
) -> Result<ConnectorAllowedSender, String> {
    let clean_code = code.trim().to_ascii_uppercase();
    if clean_code.is_empty() {
        return Err("Pairing code cannot be empty".to_string());
    }
    let clean_user = platform_user_id.trim();
    if clean_user.is_empty() {
        return Err("platform_user_id cannot be empty".to_string());
    }

    let existing = query_as::<_, ConnectorPairingCode>(
        "SELECT * FROM connector_pairing_codes
         WHERE connector_id = ? AND UPPER(code) = ?",
    )
    .bind(connector_id)
    .bind(&clean_code)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "Invalid pairing code".to_string())?;

    if existing.consumed_at.is_some() {
        return Err("Pairing code has already been used".to_string());
    }

    let now = Utc::now();
    if existing.expires_at < now {
        return Err("Pairing code has expired".to_string());
    }

    let updated = query(
        "UPDATE connector_pairing_codes
         SET consumed_at = ?, consumed_by_platform_user_id = ?
         WHERE id = ? AND consumed_at IS NULL",
    )
    .bind(&now)
    .bind(clean_user)
    .bind(&existing.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if updated.rows_affected() == 0 {
        return Err("Pairing code has already been used".to_string());
    }

    let sender = add_allowed_sender(
        db,
        connector_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: clean_user.to_string(),
            platform_username: platform_username.clone(),
            display_name: display_name.clone(),
            role: "user".to_string(),
        },
    )
    .await?;

    let _ = record_connector_event(
        db,
        sink,
        connector_id,
        "paired",
        "info",
        &format!("Paired sender '{}'", clean_user),
        json!({
            "platformUserId": clean_user,
            "platformUsername": platform_username,
            "displayName": display_name,
        }),
    )
    .await;

    Ok(sender)
}

// ---------------------------------------------------------------------------
// Thread Bindings
// ---------------------------------------------------------------------------

pub async fn get_thread_binding(
    db: &Db,
    connector_id: &str,
    external_chat_id: &str,
    external_thread_id: Option<&str>,
) -> Result<Option<ConnectorThreadBinding>, String> {
    let thread_key = external_thread_id.map(str::trim).unwrap_or("");
    query_as::<_, ConnectorThreadBinding>(
        "SELECT * FROM connector_thread_bindings
         WHERE connector_id = ? AND external_chat_id = ? AND external_thread_id = ?",
    )
    .bind(connector_id)
    .bind(external_chat_id.trim())
    .bind(thread_key)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_thread_binding_by_session(
    db: &Db,
    session_id: &str,
) -> Result<Option<ConnectorThreadBinding>, String> {
    query_as::<_, ConnectorThreadBinding>(
        "SELECT * FROM connector_thread_bindings
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn list_thread_bindings_for_session(
    db: &Db,
    session_id: &str,
) -> Result<Vec<ConnectorThreadBinding>, String> {
    query_as::<_, ConnectorThreadBinding>(
        "SELECT * FROM connector_thread_bindings
         WHERE session_id = ?
         ORDER BY updated_at DESC",
    )
    .bind(session_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

/// Resolve the connector `permission_policy` governing `session_id` if the session is
/// bound to (or originated from) an enabled messaging connector.
pub async fn get_connector_policy_for_session(db: &Db, session_id: &str) -> Option<String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(Some(policy)) = query_scalar::<_, String>(
        "SELECT mc.permission_policy
         FROM connector_thread_bindings b
         JOIN messaging_connectors mc ON mc.id = b.connector_id
         WHERE b.session_id = ?
         ORDER BY b.updated_at DESC
         LIMIT 1",
    )
    .bind(trimmed)
    .fetch_optional(db)
    .await
    {
        return Some(policy);
    }

    query_scalar::<_, String>(
        "SELECT mc.permission_policy
         FROM sessions s
         JOIN messaging_connectors mc ON mc.id = s.origin_connector_id
         WHERE s.id = ?
         LIMIT 1",
    )
    .bind(trimmed)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()
}

/// Extract per-connector ACP config option overrides (e.g. `model`, `thought_level`) from `config_json`.
pub fn parse_connector_default_config_options(
    config_json: &str,
) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let Ok(val) = serde_json::from_str::<serde_json::Value>(config_json) else {
        return out;
    };
    let Some(map) = val
        .get("defaultConfigOptions")
        .or_else(|| val.get("default_config_options"))
        .and_then(|v| v.as_object())
    else {
        return out;
    };
    for (k, v) in map {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            out.insert(key.to_string(), s.to_string());
        }
    }
    out
}

/// Resolve per-connector default ACP config options (model, thinking, etc.) for a session
/// bound to or originated from a messaging connector.
pub async fn get_connector_default_config_options_for_session(
    db: &Db,
    session_id: &str,
) -> std::collections::HashMap<String, String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return std::collections::HashMap::new();
    }
    if let Ok(Some(cfg_json)) = query_scalar::<_, String>(
        "SELECT mc.config_json
         FROM connector_thread_bindings b
         JOIN messaging_connectors mc ON mc.id = b.connector_id
         WHERE b.session_id = ?
         ORDER BY b.updated_at DESC
         LIMIT 1",
    )
    .bind(trimmed)
    .fetch_optional(db)
    .await
    {
        let parsed = parse_connector_default_config_options(&cfg_json);
        if !parsed.is_empty() {
            return parsed;
        }
    }

    if let Ok(Some(cfg_json)) = query_scalar::<_, String>(
        "SELECT mc.config_json
         FROM sessions s
         JOIN messaging_connectors mc ON mc.id = s.origin_connector_id
         WHERE s.id = ?
         LIMIT 1",
    )
    .bind(trimmed)
    .fetch_optional(db)
    .await
    {
        return parse_connector_default_config_options(&cfg_json);
    }

    std::collections::HashMap::new()
}

pub async fn has_message_link_for_message_id(
    db: &Db,
    connector_id: &str,
    message_id: &str,
) -> bool {
    let count: i64 = query_scalar(
        "SELECT COUNT(*) FROM connector_message_links
         WHERE connector_id = ? AND message_id = ?",
    )
    .bind(connector_id)
    .bind(message_id.trim())
    .fetch_one(db)
    .await
    .unwrap_or(0);
    count > 0
}

pub async fn list_thread_bindings_for_connector(
    db: &Db,
    connector_id: &str,
) -> Result<Vec<ConnectorThreadBinding>, String> {
    query_as::<_, ConnectorThreadBinding>(
        "SELECT * FROM connector_thread_bindings
         WHERE connector_id = ?
         ORDER BY updated_at DESC",
    )
    .bind(connector_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn upsert_thread_binding(
    db: &Db,
    input: UpsertThreadBindingInput,
) -> Result<ConnectorThreadBinding, String> {
    let chat_id = input.external_chat_id.trim().to_string();
    if chat_id.is_empty() {
        return Err("externalChatId cannot be empty".to_string());
    }
    let thread_id = input
        .external_thread_id
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let binding_kind = normalize_binding_kind(
        input
            .binding_kind
            .as_deref()
            .unwrap_or(BINDING_KIND_SESSION),
    )?;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO connector_thread_bindings (
            id, connector_id, external_chat_id, external_thread_id,
            session_id, binding_kind, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connector_id, external_chat_id, external_thread_id) DO UPDATE SET
            session_id = excluded.session_id,
            binding_kind = excluded.binding_kind,
            updated_at = excluded.updated_at",
    )
    .bind(&id)
    .bind(&input.connector_id)
    .bind(&chat_id)
    .bind(&thread_id)
    .bind(&input.session_id)
    .bind(&binding_kind)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_thread_binding(db, &input.connector_id, &chat_id, Some(&thread_id))
        .await?
        .ok_or_else(|| "Failed to read upserted thread binding".to_string())
}

pub async fn delete_thread_binding(
    db: &Db,
    connector_id: &str,
    external_chat_id: &str,
    external_thread_id: Option<&str>,
) -> Result<(), String> {
    let thread_key = external_thread_id.map(str::trim).unwrap_or("");
    query(
        "DELETE FROM connector_thread_bindings
         WHERE connector_id = ? AND external_chat_id = ? AND external_thread_id = ?",
    )
    .bind(connector_id)
    .bind(external_chat_id.trim())
    .bind(thread_key)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Persist `origin_connector_id` and `origin_platform` on an existing session.
pub async fn set_session_origin(
    db: &Db,
    session_id: &str,
    connector_id: &str,
    platform: &str,
) -> Result<(), String> {
    let now = Utc::now();
    query(
        "UPDATE sessions SET origin_connector_id = ?, origin_platform = ?, updated_at = ? WHERE id = ?",
    )
    .bind(connector_id)
    .bind(platform)
    .bind(&now)
    .bind(session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Message Links
// ---------------------------------------------------------------------------

pub async fn create_message_link(
    db: &Db,
    input: CreateMessageLinkInput,
) -> Result<ConnectorMessageLink, String> {
    let direction = match input.direction.trim().to_ascii_lowercase().as_str() {
        "inbound" => MESSAGE_DIRECTION_INBOUND.to_string(),
        "outbound" => MESSAGE_DIRECTION_OUTBOUND.to_string(),
        other => {
            return Err(format!(
                "Invalid message link direction '{}'. Expected 'inbound' or 'outbound'.",
                other
            ));
        }
    };
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO connector_message_links (
            id, connector_id, session_id, message_id,
            external_chat_id, external_message_id, direction, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&input.connector_id)
    .bind(normalize_optional_str(input.session_id))
    .bind(normalize_optional_str(input.message_id))
    .bind(input.external_chat_id.trim())
    .bind(input.external_message_id.trim())
    .bind(&direction)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, ConnectorMessageLink>("SELECT * FROM connector_message_links WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn list_message_links_for_session(
    db: &Db,
    session_id: &str,
    limit: Option<i64>,
) -> Result<Vec<ConnectorMessageLink>, String> {
    let lim = limit.unwrap_or(100).clamp(1, 500);
    query_as::<_, ConnectorMessageLink>(
        "SELECT * FROM connector_message_links
         WHERE session_id = ?
         ORDER BY created_at DESC
         LIMIT ?",
    )
    .bind(session_id)
    .bind(lim)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn find_message_link_by_external_id(
    db: &Db,
    connector_id: &str,
    external_chat_id: &str,
    external_message_id: &str,
) -> Result<Option<ConnectorMessageLink>, String> {
    query_as::<_, ConnectorMessageLink>(
        "SELECT * FROM connector_message_links
         WHERE connector_id = ? AND external_chat_id = ? AND external_message_id = ?
         ORDER BY created_at DESC
         LIMIT 1",
    )
    .bind(connector_id)
    .bind(external_chat_id.trim())
    .bind(external_message_id.trim())
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Audit Events
// ---------------------------------------------------------------------------

pub async fn record_connector_event(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    connector_id: &str,
    event_type: &str,
    level: &str,
    summary: &str,
    payload: Value,
) -> Result<ConnectorEvent, String> {
    let level_clean = match level.trim().to_ascii_lowercase().as_str() {
        "warn" | "warning" => "warn",
        "error" => "error",
        _ => "info",
    };
    let payload_json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        "INSERT INTO connector_events (
            id, connector_id, event_type, level, summary, payload_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(connector_id)
    .bind(event_type.trim())
    .bind(level_clean)
    .bind(summary.trim())
    .bind(&payload_json)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let event = query_as::<_, ConnectorEvent>("SELECT * FROM connector_events WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(s) = sink {
        s.emit(
            CONNECTOR_EVENT_LOGGED_EVENT,
            serde_json::to_value(&event).unwrap_or_else(|_| json!({ "connectorId": connector_id })),
        );
    }

    Ok(event)
}

pub async fn list_connector_events(
    db: &Db,
    connector_id: &str,
    limit: Option<i64>,
) -> Result<Vec<ConnectorEvent>, String> {
    let _ = get_connector(db, connector_id).await?;
    let lim = limit.unwrap_or(100).clamp(1, 500);
    query_as::<_, ConnectorEvent>(
        "SELECT * FROM connector_events
         WHERE connector_id = ?
         ORDER BY created_at DESC
         LIMIT ?",
    )
    .bind(connector_id)
    .bind(lim)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

fn parse_json_object(raw: &str) -> Result<serde_json::Map<String, Value>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(serde_json::Map::new());
    }
    let val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("Invalid configJson: {}", e))?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err("configJson must be a JSON object".to_string()),
    }
}
