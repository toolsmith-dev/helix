use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::events::EventSink;
use crate::service;
use crate::theme_ai::{
    CustomThemeRecord, CUSTOM_THEMES_APP_SETTING_KEY, DARK_PRESET_IDS, LIGHT_PRESET_IDS,
};

pub const UI_SETTINGS_APP_SETTING_KEY: &str = "ui_settings_v1";
pub const UI_APPEARANCE_APP_SETTING_KEY: &str = "ui_appearance_v1";
pub const UI_PINNED_SESSIONS_APP_SETTING_KEY: &str = "ui_pinned_sessions_v1";
pub const UI_PREFERENCES_UPDATED_EVENT: &str = "ui-preferences-updated";

pub const MAX_PINNED_SESSIONS: usize = 500;
const MAX_CUSTOM_THEME_ID_LEN: usize = 128;

pub const DEFAULT_MAX_CONCURRENT_LOCAL_WORKSTREAMS: u32 = 3;
pub const MIN_CONCURRENT_LOCAL_WORKSTREAMS: u32 = 1;
pub const MAX_CONCURRENT_LOCAL_WORKSTREAMS: u32 = 12;
pub const DEFAULT_RESOURCE_GUARD_MAX_RAM_PERCENT: u32 = 85;
pub const DEFAULT_RESOURCE_GUARD_MAX_CPU_PERCENT: u32 = 90;
pub const DEFAULT_RESOURCE_GUARD_MIN_FREE_DISK_GB: u32 = 10;
pub const DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES: bool = true;
pub const DEFAULT_LOW_DISK_SPACE_WARNING_GB: u32 = 15;
pub const MAX_LOW_DISK_SPACE_WARNING_GB: u32 = 1000;

const VALID_CONTEXT_TRANSFER_DEFAULTS: [&str; 5] = ["ask", "compacted", "recent", "full", "fresh"];
const VALID_CAPTAIN_DELEGATION_PREFERENCES: [&str; 3] = ["auto", "standard", "teamwork"];
const VALID_SOUND_ALERT_PRESETS: [&str; 3] = ["soft-chime", "crisp-ping", "subtle-pop"];
const VALID_COLOR_MODES: [&str; 3] = ["system", "dark", "light"];
const VALID_ACCENT_COLORS: [&str; 9] = [
    "preset", "blue", "violet", "emerald", "amber", "rose", "cyan", "orange", "custom",
];
const VALID_FONT_SIZES: [&str; 4] = ["compact", "default", "comfortable", "large"];
const VALID_CORNER_RADII: [&str; 3] = ["sharp", "default", "rounded"];
const VALID_UI_MODES: [&str; 2] = ["simple", "advanced"];

fn default_true() -> bool {
    true
}

fn default_context_transfer_default() -> String {
    "ask".to_string()
}

fn default_sound_alert_preset() -> String {
    "crisp-ping".to_string()
}

fn default_sound_alert_volume() -> f64 {
    0.5
}

fn default_ui_mode() -> String {
    "advanced".to_string()
}

fn default_color_mode() -> String {
    "dark".to_string()
}

fn default_dark_preset() -> String {
    "tron-grid".to_string()
}

fn default_light_preset() -> String {
    "helix-paper".to_string()
}

fn default_accent_color() -> String {
    "preset".to_string()
}

fn default_custom_accent_hex() -> String {
    "#3b82f6".to_string()
}

fn default_font_size() -> String {
    "default".to_string()
}

fn default_corner_radius() -> String {
    "sharp".to_string()
}

fn default_shortcut_mission_control() -> String {
    "Ctrl+Shift+M".to_string()
}

fn default_shortcut_inbox() -> String {
    "Ctrl+Shift+I".to_string()
}

fn default_shortcut_pull_requests() -> String {
    "Ctrl+Shift+P".to_string()
}

fn default_shortcut_issues() -> String {
    "Ctrl+Shift+U".to_string()
}

fn default_shortcut_toggle_sidebar() -> String {
    "Ctrl+B".to_string()
}

fn default_shortcut_toggle_terminal() -> String {
    "Ctrl+J".to_string()
}

fn default_shortcut_toggle_diff_review() -> String {
    "Ctrl+Alt+D".to_string()
}

fn default_shortcut_previous_tab() -> String {
    "Ctrl+Shift+[".to_string()
}

fn default_shortcut_next_tab() -> String {
    "Ctrl+Shift+]".to_string()
}

fn default_shortcut_open_shortcuts_modal() -> String {
    "Ctrl+/".to_string()
}

fn default_shortcut_cycle_mode() -> String {
    "Shift+Tab".to_string()
}

fn default_shortcut_decrease_effort() -> String {
    "Ctrl+Shift+,".to_string()
}

fn default_shortcut_increase_effort() -> String {
    "Ctrl+Shift+.".to_string()
}

fn default_shortcut_open_model_picker() -> String {
    "Ctrl+Alt+M".to_string()
}

fn default_shortcut_stop_turn() -> String {
    "Escape".to_string()
}

fn default_max_concurrent_local_workstreams() -> u32 {
    DEFAULT_MAX_CONCURRENT_LOCAL_WORKSTREAMS
}

fn default_resource_guard_max_ram_percent() -> u32 {
    DEFAULT_RESOURCE_GUARD_MAX_RAM_PERCENT
}

fn default_resource_guard_max_cpu_percent() -> u32 {
    DEFAULT_RESOURCE_GUARD_MAX_CPU_PERCENT
}

fn default_resource_guard_min_free_disk_gb() -> u32 {
    DEFAULT_RESOURCE_GUARD_MIN_FREE_DISK_GB
}

fn default_auto_cleanup_merged_worktrees() -> bool {
    DEFAULT_AUTO_CLEANUP_MERGED_WORKTREES
}

fn default_low_disk_space_warning_gb() -> u32 {
    DEFAULT_LOW_DISK_SPACE_WARNING_GB
}

fn default_max_consecutive_autonomous_wakeups() -> u32 {
    crate::captain::DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS as u32
}

fn default_captain_heartbeat_interval_seconds() -> u32 {
    crate::captain_wakeups::DEFAULT_HEARTBEAT_INTERVAL_SECONDS as u32
}

fn default_captain_delegation_preference() -> String {
    "auto".to_string()
}

fn default_captain_thin_router_soft_tool_limit() -> u32 {
    crate::captain::DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT as u32
}

fn default_captain_thin_router_hard_tool_limit() -> u32 {
    crate::captain::DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT as u32
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkspaceShortcuts {
    #[serde(default = "default_shortcut_mission_control")]
    pub mission_control: String,
    #[serde(default = "default_shortcut_inbox")]
    pub inbox: String,
    #[serde(default = "default_shortcut_pull_requests")]
    pub pull_requests: String,
    #[serde(default = "default_shortcut_issues")]
    pub issues: String,
    #[serde(default = "default_shortcut_toggle_sidebar")]
    pub toggle_sidebar: String,
    #[serde(default = "default_shortcut_toggle_terminal")]
    pub toggle_terminal: String,
    #[serde(default = "default_shortcut_toggle_diff_review")]
    pub toggle_diff_review: String,
    #[serde(default = "default_shortcut_previous_tab")]
    pub previous_tab: String,
    #[serde(default = "default_shortcut_next_tab")]
    pub next_tab: String,
    #[serde(default = "default_shortcut_open_shortcuts_modal")]
    pub open_shortcuts_modal: String,
    #[serde(default = "default_shortcut_cycle_mode")]
    pub cycle_mode: String,
    #[serde(default = "default_shortcut_decrease_effort")]
    pub decrease_effort: String,
    #[serde(default = "default_shortcut_increase_effort")]
    pub increase_effort: String,
    #[serde(default = "default_shortcut_open_model_picker")]
    pub open_model_picker: String,
    #[serde(default = "default_shortcut_stop_turn")]
    pub stop_turn: String,
}

impl Default for WorkspaceShortcuts {
    fn default() -> Self {
        Self {
            mission_control: default_shortcut_mission_control(),
            inbox: default_shortcut_inbox(),
            pull_requests: default_shortcut_pull_requests(),
            issues: default_shortcut_issues(),
            toggle_sidebar: default_shortcut_toggle_sidebar(),
            toggle_terminal: default_shortcut_toggle_terminal(),
            toggle_diff_review: default_shortcut_toggle_diff_review(),
            previous_tab: default_shortcut_previous_tab(),
            next_tab: default_shortcut_next_tab(),
            open_shortcuts_modal: default_shortcut_open_shortcuts_modal(),
            cycle_mode: default_shortcut_cycle_mode(),
            decrease_effort: default_shortcut_decrease_effort(),
            increase_effort: default_shortcut_increase_effort(),
            open_model_picker: default_shortcut_open_model_picker(),
            stop_turn: default_shortcut_stop_turn(),
        }
    }
}

/// Client UI settings persisted in SQLite (`app_settings` key `ui_settings_v1`).
/// Field names and defaults match `AppSettings` / `DEFAULT_SETTINGS` in `src/settings.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct UiSettings {
    #[serde(default = "default_true")]
    pub show_thinking: bool,
    #[serde(default = "default_true")]
    pub show_tool_calls: bool,
    #[serde(default = "default_true")]
    pub show_file_diffs: bool,
    #[serde(default)]
    pub expand_file_diffs_by_default: bool,
    #[serde(default = "default_true")]
    pub auto_scroll_chat: bool,
    #[serde(default)]
    pub compact_messages: bool,
    #[serde(default = "default_true")]
    pub auto_open_browser_panel: bool,
    #[serde(default = "default_true")]
    pub remember_open_sessions: bool,
    #[serde(default)]
    pub default_use_worktree: bool,
    #[serde(default = "default_true")]
    pub worktree_checkpoints_enabled: bool,
    #[serde(default = "default_context_transfer_default")]
    pub context_transfer_default: String,
    #[serde(default = "default_true")]
    pub sound_alerts_enabled: bool,
    #[serde(default = "default_true")]
    pub sound_alert_on_finish: bool,
    #[serde(default = "default_true")]
    pub sound_alert_on_error: bool,
    #[serde(default = "default_true")]
    pub sound_alert_on_permission: bool,
    #[serde(default = "default_true")]
    pub sound_alert_only_when_unfocused: bool,
    #[serde(default = "default_sound_alert_preset")]
    pub sound_alert_preset: String,
    #[serde(default = "default_sound_alert_volume")]
    pub sound_alert_volume: f64,
    #[serde(default)]
    pub desktop_notifications_enabled: bool,
    #[serde(default)]
    pub experimental_project_worker_sync: bool,
    #[serde(default = "default_true")]
    pub show_sidebar_mission_control: bool,
    #[serde(default = "default_true")]
    pub show_sidebar_workflows: bool,
    #[serde(default = "default_true")]
    pub show_sidebar_inbox: bool,
    #[serde(default = "default_true")]
    pub show_sidebar_pull_requests: bool,
    #[serde(default = "default_true")]
    pub show_sidebar_issues: bool,
    #[serde(default)]
    pub workspace_shortcuts: WorkspaceShortcuts,
    #[serde(default = "default_ui_mode")]
    pub ui_mode: String,
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default = "default_max_concurrent_local_workstreams")]
    pub max_concurrent_local_workstreams: u32,
    #[serde(default = "default_resource_guard_max_ram_percent")]
    pub resource_guard_max_ram_percent: u32,
    #[serde(default = "default_resource_guard_max_cpu_percent")]
    pub resource_guard_max_cpu_percent: u32,
    #[serde(default = "default_resource_guard_min_free_disk_gb")]
    pub resource_guard_min_free_disk_gb: u32,
    #[serde(default = "default_auto_cleanup_merged_worktrees")]
    pub auto_cleanup_merged_worktrees: bool,
    #[serde(default = "default_low_disk_space_warning_gb")]
    pub low_disk_space_warning_gb: u32,
    /// Max consecutive autonomous Captain wakeups without user input before the loop guard
    /// pauses monitoring. `0` means unlimited. Clamped to `0..=1000` on save.
    #[serde(default = "default_max_consecutive_autonomous_wakeups")]
    pub max_consecutive_autonomous_wakeups: u32,
    /// Default cadence for built-in Captain child-liveness heartbeat wakeups
    /// (`wakeOn: "child_state_changed"`) when `intervalSeconds` is omitted.
    #[serde(default = "default_captain_heartbeat_interval_seconds")]
    pub captain_heartbeat_interval_seconds: u32,
    /// Global default for Captain delegation mode (`"auto"`, `"standard"`, or `"teamwork"`).
    #[serde(default = "default_captain_delegation_preference")]
    pub captain_delegation_preference: String,
    /// Enable the Captain thin-router guardrail (soft delegation nudges and hard turn interrupts).
    #[serde(default = "default_true")]
    pub captain_thin_router_guardrail_enabled: bool,
    /// Tool calls since the last user update or delegation before the thin-router guard
    /// appends a soft reminder to the next helix-app MCP tool result.
    #[serde(default = "default_captain_thin_router_soft_tool_limit")]
    pub captain_thin_router_soft_tool_limit: u32,
    /// Tool calls since the last reset before the thin-router guard interrupts the turn once.
    #[serde(default = "default_captain_thin_router_hard_tool_limit")]
    pub captain_thin_router_hard_tool_limit: u32,
    /// Only append soft delegation reminders; never hard-interrupt the Captain turn.
    #[serde(default)]
    pub captain_thin_router_delegation_reminder_only: bool,
    #[serde(default)]
    pub voice_live_streaming: bool,
    #[serde(default)]
    pub voice_prewarm_model: bool,
    /// Optional default agent connection ID for Captain-spawned child sessions & Teamwork runs.
    /// `None` means "Inherit from Captain".
    #[serde(default)]
    pub captain_default_child_agent_id: Option<String>,
    /// Optional default ACP config options (e.g. model, thought_level, mode) for Captain-spawned
    /// child sessions & Teamwork runs.
    #[serde(default)]
    pub captain_default_child_config_options: HashMap<String, String>,
    /// Opt-in automatic fallback to another model on recoverable provider failures.
    #[serde(default)]
    pub auto_fallback_enabled: bool,
    /// Trigger fallback on credits/quota exhaustion (default true when enabled).
    #[serde(default = "default_true")]
    pub auto_fallback_on_credits: bool,
    /// Trigger fallback on HTTP 429 / rate-limit errors (default true when enabled).
    #[serde(default = "default_true")]
    pub auto_fallback_on_rate_limit: bool,
    /// Trigger fallback on provider unavailable / 5xx errors (default true when enabled).
    #[serde(default = "default_true")]
    pub auto_fallback_on_provider_unavailable: bool,
    /// Trigger fallback on auth expired / unauthorized errors (default true when enabled).
    #[serde(default = "default_true")]
    pub auto_fallback_on_auth: bool,
    /// Ordered cross-agent fallback targets keyed by the SOURCE agent connection id that
    /// sessions run on (`source_agent_id -> [{ agentConnectionId, modelId }, ...]`).
    ///
    /// Legacy `agent_connection_id -> [model_id, ...]` JSON is migrated on read (legacy
    /// strings normalize to same-agent targets); values always serialize as canonical
    /// `{ "agentConnectionId", "modelId" }` objects. No settings SQL migration is needed.
    #[serde(default, deserialize_with = "deserialize_agent_fallback_models")]
    pub agent_fallback_models: BTreeMap<String, Vec<FallbackTarget>>,
    /// Opt-in automatic resumption of sessions interrupted by a crash or restart (default `false`).
    #[serde(default)]
    pub auto_resume_interrupted_sessions: bool,
}

impl Default for UiSettings {
    fn default() -> Self {
        Self {
            show_thinking: true,
            show_tool_calls: true,
            show_file_diffs: true,
            expand_file_diffs_by_default: false,
            auto_scroll_chat: true,
            compact_messages: false,
            auto_open_browser_panel: true,
            remember_open_sessions: true,
            default_use_worktree: false,
            worktree_checkpoints_enabled: true,
            context_transfer_default: default_context_transfer_default(),
            sound_alerts_enabled: true,
            sound_alert_on_finish: true,
            sound_alert_on_error: true,
            sound_alert_on_permission: true,
            sound_alert_only_when_unfocused: true,
            sound_alert_preset: default_sound_alert_preset(),
            sound_alert_volume: default_sound_alert_volume(),
            desktop_notifications_enabled: false,
            experimental_project_worker_sync: false,
            show_sidebar_mission_control: true,
            show_sidebar_workflows: true,
            show_sidebar_inbox: true,
            show_sidebar_pull_requests: true,
            show_sidebar_issues: true,
            workspace_shortcuts: WorkspaceShortcuts::default(),
            ui_mode: default_ui_mode(),
            onboarding_completed: false,
            max_concurrent_local_workstreams: default_max_concurrent_local_workstreams(),
            resource_guard_max_ram_percent: default_resource_guard_max_ram_percent(),
            resource_guard_max_cpu_percent: default_resource_guard_max_cpu_percent(),
            resource_guard_min_free_disk_gb: default_resource_guard_min_free_disk_gb(),
            auto_cleanup_merged_worktrees: default_auto_cleanup_merged_worktrees(),
            low_disk_space_warning_gb: default_low_disk_space_warning_gb(),
            max_consecutive_autonomous_wakeups:
                default_max_consecutive_autonomous_wakeups(),
            captain_heartbeat_interval_seconds:
                default_captain_heartbeat_interval_seconds(),
            captain_delegation_preference: default_captain_delegation_preference(),
            captain_thin_router_guardrail_enabled: true,
            captain_thin_router_soft_tool_limit: default_captain_thin_router_soft_tool_limit(),
            captain_thin_router_hard_tool_limit: default_captain_thin_router_hard_tool_limit(),
            captain_thin_router_delegation_reminder_only: false,
            voice_live_streaming: false,
            voice_prewarm_model: false,
            captain_default_child_agent_id: None,
            captain_default_child_config_options: HashMap::new(),
            auto_fallback_enabled: false,
            auto_fallback_on_credits: true,
            auto_fallback_on_rate_limit: true,
            auto_fallback_on_provider_unavailable: true,
            auto_fallback_on_auth: true,
            agent_fallback_models: BTreeMap::new(),
            auto_resume_interrupted_sessions: false,
        }
    }
}

impl UiSettings {
    pub fn sanitized(mut self) -> Self {
        if !VALID_CONTEXT_TRANSFER_DEFAULTS.contains(&self.context_transfer_default.as_str()) {
            self.context_transfer_default = default_context_transfer_default();
        }
        if !VALID_SOUND_ALERT_PRESETS.contains(&self.sound_alert_preset.as_str()) {
            self.sound_alert_preset = default_sound_alert_preset();
        }
        if self.sound_alert_volume.is_finite() {
            self.sound_alert_volume = self.sound_alert_volume.clamp(0.0, 1.0);
        } else {
            self.sound_alert_volume = default_sound_alert_volume();
        }
        if !VALID_UI_MODES.contains(&self.ui_mode.as_str()) {
            self.ui_mode = default_ui_mode();
        }
        if !VALID_CAPTAIN_DELEGATION_PREFERENCES
            .contains(&self.captain_delegation_preference.as_str())
        {
            self.captain_delegation_preference = default_captain_delegation_preference();
        }
        self.max_concurrent_local_workstreams = self
            .max_concurrent_local_workstreams
            .clamp(MIN_CONCURRENT_LOCAL_WORKSTREAMS, MAX_CONCURRENT_LOCAL_WORKSTREAMS);
        self.resource_guard_max_ram_percent = self.resource_guard_max_ram_percent.min(100);
        self.resource_guard_max_cpu_percent = self.resource_guard_max_cpu_percent.min(100);
        self.resource_guard_min_free_disk_gb = self
            .resource_guard_min_free_disk_gb
            .min(MAX_LOW_DISK_SPACE_WARNING_GB);
        self.low_disk_space_warning_gb = self
            .low_disk_space_warning_gb
            .min(MAX_LOW_DISK_SPACE_WARNING_GB);
        self.max_consecutive_autonomous_wakeups = self
            .max_consecutive_autonomous_wakeups
            .clamp(
                crate::captain::MIN_CONSECUTIVE_AUTONOMOUS_WAKEUPS as u32,
                crate::captain::MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS as u32,
            );
        self.captain_heartbeat_interval_seconds = self
            .captain_heartbeat_interval_seconds
            .clamp(
                crate::captain_wakeups::MIN_WAKEUP_INTERVAL_SECONDS as u32,
                crate::captain_wakeups::MAX_WAKEUP_INTERVAL_SECONDS as u32,
            );
        self.captain_thin_router_soft_tool_limit = self.captain_thin_router_soft_tool_limit.clamp(
            crate::captain::MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT as u32,
            crate::captain::MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT as u32,
        );
        self.captain_thin_router_hard_tool_limit = self.captain_thin_router_hard_tool_limit.clamp(
            crate::captain::MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT as u32,
            crate::captain::MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT as u32,
        );
        self.captain_default_child_agent_id = self
            .captain_default_child_agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        self.captain_default_child_config_options = self
            .captain_default_child_config_options
            .into_iter()
            .filter_map(|(k, v)| {
                let tk = k.trim();
                let tv = v.trim();
                if tk.is_empty() || tv.is_empty() {
                    None
                } else {
                    Some((tk.to_string(), tv.to_string()))
                }
            })
            .take(64)
            .collect();
        self.agent_fallback_models = sanitize_agent_fallback_models(self.agent_fallback_models);
        self
    }
}

pub const MAX_FALLBACK_CHAINS: usize = 200;
pub const MAX_FALLBACK_TARGETS_PER_CHAIN: usize = 16;
pub const MAX_FALLBACK_AGENT_ID_LEN: usize = 128;
pub const MAX_FALLBACK_MODEL_ID_LEN: usize = 256;

/// A single automatic model fallback target: an explicit target agent connection and model id.
///
/// In `UiSettings::agent_fallback_models` the map key is the SOURCE / chain-owner agent the
/// session runs on; `agent_connection_id` is the (possibly different) agent the session is
/// switched to when the failure triggers fallback. Serializes canonically as
/// `{ "agentConnectionId": "...", "modelId": "..." }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackTarget {
    pub agent_connection_id: String,
    pub model_id: String,
}

impl FallbackTarget {
    pub fn new(agent_connection_id: impl Into<String>, model_id: impl Into<String>) -> Self {
        Self {
            agent_connection_id: agent_connection_id.into(),
            model_id: model_id.into(),
        }
    }
}

/// Normalize one raw fallback entry (legacy model-id string or canonical target object).
/// Legacy strings and objects with a missing/empty `agentConnectionId` map to `source_agent_id`.
fn parse_fallback_target_item(
    item: &serde_json::Value,
    source_agent_id: &str,
) -> Option<FallbackTarget> {
    let source_valid =
        !source_agent_id.is_empty() && source_agent_id.len() <= MAX_FALLBACK_AGENT_ID_LEN;
    match item {
        serde_json::Value::String(raw_model) => {
            if !source_valid {
                return None;
            }
            let model = raw_model.trim();
            if model.is_empty() || model.len() > MAX_FALLBACK_MODEL_ID_LEN {
                return None;
            }
            Some(FallbackTarget::new(source_agent_id, model))
        }
        serde_json::Value::Object(obj) => {
            let agent = match obj.get("agentConnectionId") {
                None | Some(serde_json::Value::Null) => {
                    if !source_valid {
                        return None;
                    }
                    source_agent_id.to_string()
                }
                Some(serde_json::Value::String(raw)) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        if !source_valid {
                            return None;
                        }
                        source_agent_id.to_string()
                    } else if trimmed.len() > MAX_FALLBACK_AGENT_ID_LEN {
                        return None;
                    } else {
                        trimmed.to_string()
                    }
                }
                Some(_) => return None,
            };
            let model = match obj.get("modelId") {
                Some(serde_json::Value::String(raw)) => raw.trim(),
                _ => return None,
            };
            if model.is_empty() || model.len() > MAX_FALLBACK_MODEL_ID_LEN {
                return None;
            }
            Some(FallbackTarget::new(agent, model))
        }
        _ => None,
    }
}

/// Normalize a raw JSON array of legacy string and/or canonical object fallback entries for
/// `source_agent_id`, preserving first-seen order, deduping by `(agentConnectionId, modelId)`,
/// and capping at `MAX_FALLBACK_TARGETS_PER_CHAIN`.
pub fn normalize_fallback_target_items(
    raw_items: &[serde_json::Value],
    source_agent_id: &str,
) -> Vec<FallbackTarget> {
    let source = source_agent_id.trim();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw_items {
        if out.len() >= MAX_FALLBACK_TARGETS_PER_CHAIN {
            break;
        }
        let Some(target) = parse_fallback_target_item(item, source) else {
            continue;
        };
        if seen.insert((target.agent_connection_id.clone(), target.model_id.clone())) {
            out.push(target);
        }
    }
    out
}

/// Normalize an optional per-session `fallback_models_override` JSON value (canonical
/// `FallbackTarget[]` or legacy `string[]` mapped to `source_agent_id`).
pub fn normalize_fallback_targets_value(
    raw: &serde_json::Value,
    source_agent_id: &str,
) -> Vec<FallbackTarget> {
    let Some(items) = raw.as_array() else {
        return Vec::new();
    };
    normalize_fallback_target_items(items, source_agent_id)
}

fn normalize_agent_fallback_models_value(
    raw: &serde_json::Value,
) -> BTreeMap<String, Vec<FallbackTarget>> {
    let Some(entries) = raw.as_object() else {
        return BTreeMap::new();
    };
    let mut out: BTreeMap<String, Vec<FallbackTarget>> = BTreeMap::new();
    for (raw_source, raw_targets) in entries {
        let source = raw_source.trim();
        if source.is_empty() || source.len() > MAX_FALLBACK_AGENT_ID_LEN {
            continue;
        }
        let Some(items) = raw_targets.as_array() else {
            continue;
        };
        let is_new_chain = !out.contains_key(source);
        if is_new_chain && out.len() >= MAX_FALLBACK_CHAINS {
            continue;
        }
        let mut seen: HashSet<(String, String)> = out
            .get(source)
            .map(|targets| {
                targets
                    .iter()
                    .map(|t| (t.agent_connection_id.clone(), t.model_id.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let mut chain = out.get(source).cloned().unwrap_or_default();
        for item in items {
            if chain.len() >= MAX_FALLBACK_TARGETS_PER_CHAIN {
                break;
            }
            let Some(target) = parse_fallback_target_item(item, source) else {
                continue;
            };
            if seen.insert((target.agent_connection_id.clone(), target.model_id.clone())) {
                chain.push(target);
            }
        }
        if !chain.is_empty() {
            out.insert(source.to_string(), chain);
        }
    }
    out
}

/// Deserialize `agent_fallback_models` accepting legacy string arrays, mixed arrays, and
/// canonical object arrays. Migration happens on read; serialization emits canonical objects.
fn deserialize_agent_fallback_models<'de, D>(
    deserializer: D,
) -> Result<BTreeMap<String, Vec<FallbackTarget>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = serde_json::Value::deserialize(deserializer)?;
    Ok(normalize_agent_fallback_models_value(&raw))
}

/// Canonical sanitize for `agent_fallback_models`: trims ids, drops empties/oversized entries,
/// caps chains and targets per chain, and dedupes `(agentConnectionId, modelId)` preserving
/// first-seen order.
pub fn sanitize_agent_fallback_models(
    raw: BTreeMap<String, Vec<FallbackTarget>>,
) -> BTreeMap<String, Vec<FallbackTarget>> {
    let mut out: BTreeMap<String, Vec<FallbackTarget>> = BTreeMap::new();
    for (agent_id, targets) in raw {
        let source = agent_id.trim();
        if source.is_empty() || source.len() > MAX_FALLBACK_AGENT_ID_LEN {
            continue;
        }
        let is_new_chain = !out.contains_key(source);
        if is_new_chain && out.len() >= MAX_FALLBACK_CHAINS {
            break;
        }
        let mut seen: HashSet<(String, String)> = out
            .get(source)
            .map(|existing| {
                existing
                    .iter()
                    .map(|t| (t.agent_connection_id.clone(), t.model_id.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let mut chain = out.get(source).cloned().unwrap_or_default();
        for target in targets {
            if chain.len() >= MAX_FALLBACK_TARGETS_PER_CHAIN {
                break;
            }
            let model = target.model_id.trim();
            if model.is_empty() || model.len() > MAX_FALLBACK_MODEL_ID_LEN {
                continue;
            }
            let raw_agent = target.agent_connection_id.trim();
            let agent = if raw_agent.is_empty() {
                source.to_string()
            } else if raw_agent.len() > MAX_FALLBACK_AGENT_ID_LEN {
                continue;
            } else {
                raw_agent.to_string()
            };
            if seen.insert((agent.clone(), model.to_string())) {
                chain.push(FallbackTarget::new(agent, model));
            }
        }
        if !chain.is_empty() {
            out.insert(source.to_string(), chain);
        }
    }
    out
}

/// Client appearance/theme settings persisted in SQLite (`app_settings` key `ui_appearance_v1`).
/// Field names and defaults match `AppearanceSettings` / `DEFAULT_APPEARANCE` in `src/themes.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct UiAppearanceSettings {
    #[serde(default = "default_color_mode")]
    pub color_mode: String,
    #[serde(default = "default_dark_preset")]
    pub dark_preset: String,
    #[serde(default = "default_light_preset")]
    pub light_preset: String,
    #[serde(default = "default_accent_color")]
    pub accent_color: String,
    #[serde(default = "default_custom_accent_hex")]
    pub custom_accent_hex: String,
    #[serde(default = "default_font_size")]
    pub font_size: String,
    #[serde(default = "default_corner_radius")]
    pub corner_radius: String,
}

impl Default for UiAppearanceSettings {
    fn default() -> Self {
        Self {
            color_mode: default_color_mode(),
            dark_preset: default_dark_preset(),
            light_preset: default_light_preset(),
            accent_color: default_accent_color(),
            custom_accent_hex: default_custom_accent_hex(),
            font_size: default_font_size(),
            corner_radius: default_corner_radius(),
        }
    }
}

fn is_valid_custom_theme_id(id: &str) -> bool {
    let trimmed = id.trim();
    trimmed == id
        && trimmed.starts_with("custom-")
        && trimmed.len() > "custom-".len()
        && trimmed.len() <= MAX_CUSTOM_THEME_ID_LEN
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_hex_color(hex: &str) -> bool {
    let bytes = hex.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

impl UiAppearanceSettings {
    pub fn sanitized(mut self) -> Self {
        if !VALID_COLOR_MODES.contains(&self.color_mode.as_str()) {
            self.color_mode = default_color_mode();
        }
        if !DARK_PRESET_IDS.contains(&self.dark_preset.as_str())
            && !is_valid_custom_theme_id(&self.dark_preset)
        {
            self.dark_preset = default_dark_preset();
        }
        if !LIGHT_PRESET_IDS.contains(&self.light_preset.as_str())
            && !is_valid_custom_theme_id(&self.light_preset)
        {
            self.light_preset = default_light_preset();
        }
        if !VALID_ACCENT_COLORS.contains(&self.accent_color.as_str()) {
            self.accent_color = default_accent_color();
        }
        if is_valid_hex_color(&self.custom_accent_hex) {
            self.custom_accent_hex = self.custom_accent_hex.to_ascii_lowercase();
        } else {
            self.custom_accent_hex = default_custom_accent_hex();
        }
        if !VALID_FONT_SIZES.contains(&self.font_size.as_str()) {
            self.font_size = default_font_size();
        }
        if !VALID_CORNER_RADII.contains(&self.corner_radius.as_str()) {
            self.corner_radius = default_corner_radius();
        }
        self
    }
}

/// Combined snapshot of all persisted UI preferences and pinned sessions,
/// along with presence flags so clients can distinguish first-run migration from explicit saves.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferencesSnapshot {
    pub settings: UiSettings,
    pub has_saved_settings: bool,
    pub appearance: UiAppearanceSettings,
    pub has_saved_appearance: bool,
    pub custom_themes: Vec<CustomThemeRecord>,
    pub has_saved_custom_themes: bool,
    pub pinned_session_ids: Vec<String>,
    pub has_saved_pinned_sessions: bool,
}

/// Real-time sync event emitted over `EventSink` (`"ui-preferences-updated"`)
/// whenever any UI preference domain or pinned session list mutates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferencesUpdatedEvent {
    /// One of `"settings"`, `"appearance"`, `"custom_themes"`, or `"pinned_sessions"`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<UiSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub appearance: Option<UiAppearanceSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_themes: Option<Vec<CustomThemeRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_session_ids: Option<Vec<String>>,
    pub updated_at: String,
}

pub fn sanitize_pinned_session_ids(ids: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(ids.len().min(MAX_PINNED_SESSIONS));
    for raw in ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let id = trimmed.to_string();
        if seen.insert(id.clone()) {
            out.push(id);
            if out.len() >= MAX_PINNED_SESSIONS {
                break;
            }
        }
    }
    out
}

pub(crate) fn emit_preferences_updated(
    event_sink: Option<&Arc<dyn EventSink>>,
    payload: UiPreferencesUpdatedEvent,
) {
    if let Some(sink) = event_sink {
        if let Ok(val) = serde_json::to_value(payload) {
            sink.emit(UI_PREFERENCES_UPDATED_EVENT, val);
        }
    }
}

pub async fn get_ui_settings(db: &Db) -> UiSettings {
    let Some(raw) = service::get_app_setting(db, UI_SETTINGS_APP_SETTING_KEY).await else {
        return UiSettings::default();
    };
    serde_json::from_str::<UiSettings>(&raw)
        .map(UiSettings::sanitized)
        .unwrap_or_default()
}

pub async fn save_ui_settings(
    db: &Db,
    settings: UiSettings,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<UiSettings, String> {
    let sanitized = settings.sanitized();
    let json = serde_json::to_string(&sanitized).map_err(|e| e.to_string())?;
    service::set_app_setting(db, UI_SETTINGS_APP_SETTING_KEY, &json).await?;
    emit_preferences_updated(
        event_sink,
        UiPreferencesUpdatedEvent {
            kind: "settings".to_string(),
            settings: Some(sanitized.clone()),
            appearance: None,
            custom_themes: None,
            pinned_session_ids: None,
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    Ok(sanitized)
}

pub async fn get_ui_appearance(db: &Db) -> UiAppearanceSettings {
    let Some(raw) = service::get_app_setting(db, UI_APPEARANCE_APP_SETTING_KEY).await else {
        return UiAppearanceSettings::default();
    };
    serde_json::from_str::<UiAppearanceSettings>(&raw)
        .map(UiAppearanceSettings::sanitized)
        .unwrap_or_default()
}

pub async fn save_ui_appearance(
    db: &Db,
    appearance: UiAppearanceSettings,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<UiAppearanceSettings, String> {
    let sanitized = appearance.sanitized();
    let json = serde_json::to_string(&sanitized).map_err(|e| e.to_string())?;
    service::set_app_setting(db, UI_APPEARANCE_APP_SETTING_KEY, &json).await?;
    emit_preferences_updated(
        event_sink,
        UiPreferencesUpdatedEvent {
            kind: "appearance".to_string(),
            settings: None,
            appearance: Some(sanitized.clone()),
            custom_themes: None,
            pinned_session_ids: None,
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    Ok(sanitized)
}

pub async fn get_pinned_sessions(db: &Db) -> Vec<String> {
    let Some(raw) = service::get_app_setting(db, UI_PINNED_SESSIONS_APP_SETTING_KEY).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw)
        .map(sanitize_pinned_session_ids)
        .unwrap_or_default()
}

pub async fn save_pinned_sessions(
    db: &Db,
    session_ids: Vec<String>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<String>, String> {
    let sanitized = sanitize_pinned_session_ids(session_ids);
    let json = serde_json::to_string(&sanitized).map_err(|e| e.to_string())?;
    service::set_app_setting(db, UI_PINNED_SESSIONS_APP_SETTING_KEY, &json).await?;
    emit_preferences_updated(
        event_sink,
        UiPreferencesUpdatedEvent {
            kind: "pinned_sessions".to_string(),
            settings: None,
            appearance: None,
            custom_themes: None,
            pinned_session_ids: Some(sanitized.clone()),
            updated_at: Utc::now().to_rfc3339(),
        },
    );
    Ok(sanitized)
}

pub async fn toggle_pin_session(
    db: &Db,
    session_id: String,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<String>, String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err("Session ID cannot be empty".to_string());
    }
    let mut current = get_pinned_sessions(db).await;
    if let Some(pos) = current.iter().position(|id| id == trimmed) {
        current.remove(pos);
    } else {
        current.insert(0, trimmed.to_string());
    }
    save_pinned_sessions(db, current, event_sink).await
}

/// Removes any deleted session IDs from the persisted pinned list without creating
/// a `ui_pinned_sessions_v1` row if none existed yet.
pub async fn remove_pinned_sessions(
    db: &Db,
    session_ids_to_remove: &[String],
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<Vec<String>, String> {
    if session_ids_to_remove.is_empty() {
        return Ok(get_pinned_sessions(db).await);
    }
    if service::get_app_setting(db, UI_PINNED_SESSIONS_APP_SETTING_KEY)
        .await
        .is_none()
    {
        return Ok(Vec::new());
    }
    let remove_set: HashSet<&str> = session_ids_to_remove
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if remove_set.is_empty() {
        return Ok(get_pinned_sessions(db).await);
    }
    let current = get_pinned_sessions(db).await;
    let filtered: Vec<String> = current
        .iter()
        .filter(|id| !remove_set.contains(id.as_str()))
        .cloned()
        .collect();
    if filtered.len() == current.len() {
        return Ok(current);
    }
    save_pinned_sessions(db, filtered, event_sink).await
}

pub async fn get_ui_preferences(db: &Db) -> UiPreferencesSnapshot {
    let raw_settings = service::get_app_setting(db, UI_SETTINGS_APP_SETTING_KEY).await;
    let has_saved_settings = raw_settings.is_some();
    let settings = raw_settings
        .and_then(|raw| serde_json::from_str::<UiSettings>(&raw).ok())
        .map(UiSettings::sanitized)
        .unwrap_or_default();

    let raw_appearance = service::get_app_setting(db, UI_APPEARANCE_APP_SETTING_KEY).await;
    let has_saved_appearance = raw_appearance.is_some();
    let appearance = raw_appearance
        .and_then(|raw| serde_json::from_str::<UiAppearanceSettings>(&raw).ok())
        .map(UiAppearanceSettings::sanitized)
        .unwrap_or_default();

    let has_saved_custom_themes = service::get_app_setting(db, CUSTOM_THEMES_APP_SETTING_KEY)
        .await
        .is_some();
    let custom_themes = crate::theme_ai::get_custom_themes(db).await;

    let raw_pinned = service::get_app_setting(db, UI_PINNED_SESSIONS_APP_SETTING_KEY).await;
    let has_saved_pinned_sessions = raw_pinned.is_some();
    let pinned_session_ids = raw_pinned
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .map(sanitize_pinned_session_ids)
        .unwrap_or_default();

    UiPreferencesSnapshot {
        settings,
        has_saved_settings,
        appearance,
        has_saved_appearance,
        custom_themes,
        has_saved_custom_themes,
        pinned_session_ids,
        has_saved_pinned_sessions,
    }
}
