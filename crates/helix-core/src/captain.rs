use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex, Weak};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, Mutex as TokioMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::app_control::AppControlError;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    CaptainDelegation, Message, Project, Session, CAPTAIN_DELEGATION_STATUS_ACTIVE,
    CAPTAIN_DELEGATION_STATUS_COMPLETED, CAPTAIN_DELEGATION_STATUS_FAILED,
    CAPTAIN_DELEGATION_STATUS_SUPERSEDED, MESSAGE_VISIBILITY_VISIBLE, SESSION_KIND_CAPTAIN,
    SESSION_KIND_HELPER, SESSION_KIND_PLANNING,
};
use crate::service::AcpSessionManager;

pub const CAPTAIN_TOOL_NAMES: &[&str] = &[
    "captain_post_message",
    "captain_ask_user",
    "captain_manage_workstream",
    "captain_delegate_to_project",
    "captain_schedule_wakeup",
    "captain_list_wakeups",
    "captain_cancel_wakeup",
];
pub const DEFAULT_WAKEUP_DEBOUNCE_MS: u64 = 3000;
/// Bounded in-process retry budget for a wakeup turn that fails to deliver its drained
/// child events. After the budget is exhausted the events stay buffered/persisted and are
/// retried by the next enqueue, user turn, or restart replay.
pub const MAX_WAKEUP_FLUSH_RETRIES: u32 = 3;
/// Default cap on consecutive autonomous wakeups without user input.
/// `0` is treated as unlimited by [`CaptainManager`].
pub const DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS: usize = 10;
pub const MIN_CONSECUTIVE_AUTONOMOUS_WAKEUPS: usize = 0;
pub const MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS: usize = 1000;
pub const MAX_RECENT_TRACES_PER_SESSION: usize = 200;
pub const MAX_TRACE_SUMMARY_BYTES: usize = 512;
pub const MAX_TRACE_PAYLOAD_STRING_BYTES: usize = 8 * 1024;
pub const MAX_COALESCED_DELTA_BYTES: usize = 4 * 1024;
pub const CAPTAIN_TOOL_GUARDRAIL_MESSAGE: &str = "Captain sessions are orchestrators — delegate coding, file edits, and shell commands to a child workstream via `app_create_session` or `app_start_teamwork`.";

pub fn is_captain_tool(name: &str) -> bool {
    CAPTAIN_TOOL_NAMES.contains(&name)
}

/// Default number of Captain tool calls since the last user update or delegation
/// before the helix-app MCP server appends a soft thin-router reminder.
pub const DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT: usize = 6;
pub const MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT: usize = 1;
pub const MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT: usize = 100;
/// Default number of Captain tool calls since the last reset before the thin-router
/// hard guard interrupts the turn (at most once per user turn).
pub const DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT: usize = 20;
pub const MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT: usize = 1;
pub const MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT: usize = 200;
/// Stable prefix for every Captain thin-router guardrail nudge and interrupt prompt.
pub const CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX: &str = "[Captain thin-router guardrail]";

/// Successful calls to these tools mean the user was reached or work was delegated,
/// so the Captain thin-router tool-call counter resets to zero.
pub const CAPTAIN_THIN_ROUTER_RESET_TOOL_NAMES: &[&str] = &[
    "captain_post_message",
    "captain_ask_user",
    "captain_delegate_to_project",
    "app_create_session",
    "app_send_prompt",
    "app_answer_question",
    "app_start_teamwork",
    "app_start_workflow",
];

pub fn is_captain_thin_router_reset_tool(name: &str) -> bool {
    CAPTAIN_THIN_ROUTER_RESET_TOOL_NAMES.contains(&name)
}

pub fn build_captain_thin_router_soft_nudge(tool_calls: usize) -> String {
    format!(
        "{} You have made {} tool calls this turn without messaging the user or delegating. The thin-router budget is 1-2 fast tool rounds. Stop inline investigation: spawn a lightweight: true helper via app_create_session with your findings so far, post a one-line captain_post_message update, and end your turn.",
        CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX, tool_calls
    )
}

pub fn build_captain_thin_router_hard_interrupt_prompt(tool_calls: usize) -> String {
    format!(
        "{} Your turn was interrupted by the thin-router guard after {} tool calls without a user update. You must now post a one-line captain_post_message update, spawn a lightweight: true helper via app_create_session with what you already found, and end your turn.",
        CAPTAIN_THIN_ROUTER_GUARDRAIL_PREFIX, tool_calls
    )
}

/// Returns `true` when the ACP tool name/title identifies a `helix-app` MCP tool
/// call. Those calls are counted at the MCP server boundary so an agent that also
/// emits an ACP `tool_call` notification for the same MCP invocation is counted once.
pub fn is_helix_app_mcp_tool_call(tool_name: Option<&str>, title: &str) -> bool {
    fn matches(raw: &str) -> bool {
        let low = raw.trim().to_ascii_lowercase();
        if low.is_empty() {
            return false;
        }
        if low.contains("helix_app")
            || low.contains("helix-app")
            || low.contains("helix_mcp")
            || low.contains("helix-mcp")
        {
            return true;
        }
        let core = low.strip_prefix("mcp__").unwrap_or(low.as_str());
        for sep in ["__", "/", ":", "."] {
            if let Some((server, _)) = core.rsplit_once(sep) {
                if is_helix_app_mcp_server_name(server) {
                    return true;
                }
            }
        }
        let base = extract_mcp_tool_base(&low);
        base.starts_with("captain_") || base.starts_with("app_")
    }
    tool_name.map(matches).unwrap_or(false) || matches(title)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThinRouterToolCallTick {
    pub tool_calls: usize,
    pub hard_interrupt: bool,
}

/// MCP tool name exposed to planning sessions for structured questions.
/// Distinct from `captain_ask_user` so the Captain tool gate stays intact.
pub const ASK_USER_TOOL_NAME: &str = "ask_user";

/// Returns `true` when a tool name/title/metadata strictly identifies Helix's
/// structured planning question tool (`ask_user`). Accepts exact `ask_user`,
/// `helix-app` / `helix-mcp` MCP-prefixed names (`mcp__helix-app__ask_user`,
/// `helix-app/ask_user`, `helix_app_ask_user`, etc.), and never matches an
/// unrelated tool merely because its title mentions `ask_user`.
pub fn is_planning_ask_user_tool_call(
    tool_call: Option<&Value>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    if let Some(name) = tool_name.map(str::trim).filter(|s| !s.is_empty()) {
        return is_planning_ask_user_name(name);
    }
    if is_planning_ask_user_title(title) {
        return true;
    }
    collect_planning_ask_user_metadata_matches(tool_call)
}

fn is_planning_ask_user_name(raw: &str) -> bool {
    let low = raw.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    if low == ASK_USER_TOOL_NAME {
        return true;
    }
    let unwrapped = low
        .strip_prefix("mcp(")
        .and_then(|s| s.strip_suffix(')'))
        .unwrap_or(low.as_str());
    let core = unwrapped.strip_prefix("mcp__").unwrap_or(unwrapped);
    // Delimiter forms: mcp__helix-app__ask_user, helix_app__ask_user,
    // helix-app/ask_user, helix-app:ask_user, mcp(helix-app/ask_user).
    // If an explicit delimiter is present, require the final segment to be
    // exactly `ask_user`; do not fall through to suffix matching.
    for sep in ["__", "/", ":", "."] {
        if let Some((server, tool)) = core.rsplit_once(sep) {
            return tool.trim() == ASK_USER_TOOL_NAME
                && is_helix_app_mcp_server_name(server);
        }
    }
    // Collapsed underscore/hyphen forms: helix_app_ask_user, mcp__helix_app_ask_user.
    for sep in ["_", "-"] {
        let suffix = format!("{}{}", sep, ASK_USER_TOOL_NAME);
        if let Some(server) = core.strip_suffix(&suffix) {
            return !server.is_empty() && is_helix_app_mcp_server_name(server);
        }
    }
    false
}

fn is_helix_app_mcp_server_name(raw: &str) -> bool {
    let norm = raw.trim().to_ascii_lowercase().replace('_', "-");
    matches!(
        norm.as_str(),
        "helix-app" | "helix-mcp" | "helix-app-mcp" | "mcp-helix-app"
    )
}

fn is_planning_ask_user_title(raw: &str) -> bool {
    let low = raw.trim().to_ascii_lowercase();
    if low.starts_with("$ ") {
        return false;
    }
    if is_planning_ask_user_name(&low) {
        return true;
    }
    let trimmed = low.trim_end_matches([')', ']', '"', '\'', '`']);
    if is_planning_ask_user_name(trimmed) {
        return true;
    }
    matches!(trimmed, "run ask_user" | "call ask_user")
}

fn collect_planning_ask_user_metadata_matches(tool_call: Option<&Value>) -> bool {
    let Some(tc) = tool_call else {
        return false;
    };
    if let Some(meta) = tc.get("_meta") {
        for key in ["toolName", "name"] {
            if let Some(s) = meta.get(key).and_then(|v| v.as_str()) {
                if is_planning_ask_user_name(s) {
                    return true;
                }
            }
        }
        if let Some(tool_name) = meta
            .get("claudeCode")
            .and_then(|cc| cc.get("toolName"))
            .and_then(|v| v.as_str())
        {
            if is_planning_ask_user_name(tool_name) {
                return true;
            }
        }
    }
    if let Some(raw_input) = tc.get("rawInput").or_else(|| tc.get("args")) {
        let server = ["server", "serverName", "mcpServer"]
            .into_iter()
            .find_map(|key| raw_input.get(key).and_then(|v| v.as_str()));
        let tool = ["tool", "toolName"]
            .into_iter()
            .find_map(|key| raw_input.get(key).and_then(|v| v.as_str()));
        if let Some(tool) = tool {
            if is_planning_ask_user_name(tool) {
                // A bare `ask_user` inside rawInput is only Helix's tool when
                // the MCP server is explicitly helix-app/helix-mcp.
                if !tool.trim().eq_ignore_ascii_case(ASK_USER_TOOL_NAME)
                    || server.is_some_and(is_helix_app_mcp_server_name)
                {
                    return true;
                }
            }
        }
        if let (Some(server), Some(tool)) = (server, tool) {
            if tool.trim().eq_ignore_ascii_case(ASK_USER_TOOL_NAME)
                && is_helix_app_mcp_server_name(server)
            {
                return true;
            }
        }
    }
    false
}

/// Returns `true` for ACP tool kinds that mutate files or execute commands.
pub fn is_mutating_tool_kind(kind: Option<&str>) -> bool {
    kind.map(|s| s.trim().to_ascii_lowercase())
        .is_some_and(|k| matches!(k.as_str(), "edit" | "write" | "delete" | "move" | "execute"))
}

/// Permission auto-approval helper for planning sessions. Restricted to the
/// exact planning `ask_user` tool on the helix-app MCP server, rejects mutating
/// permission kinds, and must only run after project/connector policy checks.
pub fn should_auto_approve_planning_ask_user_tool_call(
    tool_call: Option<&Value>,
    kind: Option<&str>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    if is_mutating_tool_kind(kind) {
        return false;
    }
    if let Some(name) = tool_name.map(str::trim).filter(|s| !s.is_empty()) {
        if is_mutating_or_exec_tool_name(name) {
            return false;
        }
        return is_planning_ask_user_name(name);
    }
    is_planning_ask_user_tool_call(tool_call, None, title)
}

fn is_helix_mcp_server_name(low: &str) -> bool {
    low.contains("helix_app")
        || low.contains("helix-app")
        || low.contains("helix_memory")
        || low.contains("helix-memory")
        || low.contains("helix_browser")
        || low.contains("helix-browser")
        || low.contains("helix_desktop")
        || low.contains("helix-desktop")
        || low.contains("helix_source_control")
        || low.contains("helix-source-control")
        || low.contains("helix_notifications")
        || low.contains("helix-notifications")
        || low.contains("helix_wakeups")
        || low.contains("helix-wakeups")
        || low.contains("helix_workers")
        || low.contains("helix-workers")
        || low.contains("helix_secrets")
        || low.contains("helix-secrets")
}

fn extract_mcp_tool_base(low: &str) -> &str {
    let trimmed = low.trim().trim_end_matches([')', '"', '\'', '`']);
    let after_prefix = trimmed
        .rsplit_once("__")
        .map(|(_, b)| b)
        .or_else(|| trimmed.rsplit_once('/').map(|(_, b)| b))
        .or_else(|| trimmed.rsplit_once(':').map(|(_, b)| b))
        .or_else(|| trimmed.rsplit_once('(').map(|(_, b)| b))
        .unwrap_or(trimmed);
    let after_prefix = after_prefix.trim().trim_start_matches(['"', '\'', '`']);
    after_prefix
        .split_whitespace()
        .last()
        .unwrap_or(after_prefix)
        .trim_matches(|c: char| matches!(c, '(' | ')' | '"' | '\'' | '`'))
}

fn is_helix_mcp_candidate_str(raw: &str) -> bool {
    let low = raw.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    if is_helix_mcp_server_name(&low) {
        return true;
    }
    let base = extract_mcp_tool_base(&low);
    base.starts_with("captain_")
        || base.starts_with("app_")
        || base.starts_with("memory_")
        || base.starts_with("browser_")
        || base.starts_with("desktop_")
        || base.starts_with("worker_")
        || base.starts_with("pr_")
        || base.starts_with("issue_")
        || base.starts_with("secret_")
        || base.starts_with("secrets_")
        || base == "notify_user"
}

fn is_helix_secrets_candidate_str(raw: &str) -> bool {
    let low = raw.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    if low.contains("helix_secrets") || low.contains("helix-secrets") {
        return true;
    }
    let base = extract_mcp_tool_base(&low);
    base.starts_with("secret_") || base.starts_with("secrets_")
}

fn collect_mcp_metadata_candidates<'a>(tool_call: Option<&'a Value>) -> Vec<&'a str> {
    let mut out = Vec::new();
    let Some(tc) = tool_call else {
        return out;
    };
    if let Some(meta) = tc.get("_meta") {
        for key in ["toolName", "serverName", "mcpServer", "name"] {
            if let Some(s) = meta.get(key).and_then(|v| v.as_str()) {
                out.push(s);
            }
        }
        if let Some(cc) = meta.get("claudeCode") {
            if let Some(s) = cc.get("toolName").and_then(|v| v.as_str()) {
                out.push(s);
            }
        }
    }
    if let Some(raw_input) = tc.get("rawInput").or_else(|| tc.get("args")) {
        for key in ["server", "serverName", "mcpServer", "tool", "toolName"] {
            if let Some(s) = raw_input.get(key).and_then(|v| v.as_str()) {
                out.push(s);
            }
        }
    }
    out
}

/// Returns `true` when `tool_name` or `title` identifies an internal Helix MCP
/// tool (e.g. `helix-app`, `helix-memory`, `helix-browser`, `helix-source-control`,
/// `helix-notifications`, `helix-workers`, `helix-secrets`, or `captain_*` / `app_*` /
/// `memory_*` tools).
pub fn is_helix_mcp_tool(tool_name: Option<&str>, title: &str) -> bool {
    is_helix_mcp_tool_call(None, tool_name, title)
}

/// Same as [`is_helix_mcp_tool`], also inspecting structured ACP `toolCall`
/// metadata (`_meta`, `rawInput`) while refusing to misclassify built-in shell
/// or file-mutation tool calls whose arguments merely mention `helix-app`.
pub fn is_helix_mcp_tool_call(
    tool_call: Option<&Value>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    if let Some(name) = tool_name {
        if is_mutating_or_exec_tool_name(name) {
            return false;
        }
    }
    let trimmed_title = title.trim();
    if trimmed_title.starts_with("$ ") {
        return false;
    }
    if let Some(name) = tool_name {
        if is_helix_mcp_candidate_str(name) {
            return true;
        }
    }
    if is_helix_mcp_candidate_str(title) {
        return true;
    }
    collect_mcp_metadata_candidates(tool_call)
        .into_iter()
        .any(is_helix_mcp_candidate_str)
}

/// Returns `true` when the tool call targets the permission-gated `helix-secrets`
/// MCP server, which must never be auto-approved.
pub fn is_helix_secrets_tool_call(
    tool_call: Option<&Value>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    if let Some(name) = tool_name {
        if is_helix_secrets_candidate_str(name) {
            return true;
        }
    }
    if is_helix_secrets_candidate_str(title) {
        return true;
    }
    collect_mcp_metadata_candidates(tool_call)
        .into_iter()
        .any(is_helix_secrets_candidate_str)
}

/// Returns `true` when a Captain session should auto-approve an internal Helix
/// MCP tool call (`helix-app`, `helix-memory`, `helix-browser`, `helix-workers`,
/// `helix-notifications`, `helix-source-control`) so Captain orchestration and
/// comms tools (`captain_post_message`, `app_create_session`, etc.) keep working
/// after ACP mode step-down or under `ask`/`read_only` policies.
///
/// Explicitly excludes `helix-secrets`, which always requires explicit user approval.
pub fn should_auto_approve_captain_helix_mcp_tool(
    tool_call: Option<&Value>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    is_helix_mcp_tool_call(tool_call, tool_name, title)
        && !is_helix_secrets_tool_call(tool_call, tool_name, title)
}

fn is_mutating_or_exec_tool_name(raw: &str) -> bool {
    let low = raw.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    if low.starts_with("$ ")
        || low.starts_with("write:")
        || low.starts_with("edit:")
        || low.starts_with("delete:")
        || low.starts_with("patch:")
    {
        return true;
    }
    let first_token = low
        .split(|c: char| c.is_whitespace() || c == ':' || c == '(')
        .next()
        .unwrap_or(low.as_str());
    let base = first_token
        .rsplit_once("__")
        .map(|(_, b)| b)
        .or_else(|| first_token.rsplit_once('.').map(|(_, b)| b))
        .unwrap_or(first_token);
    matches!(
        base,
        "bash"
            | "sh"
            | "zsh"
            | "fish"
            | "shell"
            | "exec"
            | "execute"
            | "run_command"
            | "run_shell"
            | "run_shell_command"
            | "run_terminal"
            | "run_terminal_command"
            | "terminal"
            | "powershell"
            | "pwsh"
            | "cmd"
            | "eval"
            | "edit"
            | "edit_file"
            | "write"
            | "write_file"
            | "write_to_file"
            | "create_file"
            | "delete"
            | "delete_file"
            | "remove_file"
            | "move_file"
            | "rename_file"
            | "patch"
            | "apply_patch"
            | "str_replace"
            | "str_replace_editor"
            | "str_replace_based_edit_tool"
            | "replace_in_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "multi_edit"
            | "notebook_edit"
            | "ast_edit"
            | "insert_text"
            | "fs_write"
            | "file_edit"
            | "file_write"
    )
}

/// Returns `true` when a Captain session should reject a tool call under the
/// delegation guardrail (mutating file-write/edit/delete/move or shell/execute
/// tools), while allowing read-only inspection tools and all Helix MCP tools.
pub fn should_guardrail_block_captain_tool(
    kind: Option<&str>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    should_guardrail_block_captain_tool_call(None, kind, tool_name, title)
}

/// Same as [`should_guardrail_block_captain_tool`], also inspecting structured
/// ACP `toolCall` metadata when classifying internal Helix MCP tools.
pub fn should_guardrail_block_captain_tool_call(
    tool_call: Option<&Value>,
    kind: Option<&str>,
    tool_name: Option<&str>,
    title: &str,
) -> bool {
    if is_helix_mcp_tool_call(tool_call, tool_name, title) {
        return false;
    }
    if let Some(k) = kind.map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(k.as_str(), "edit" | "write" | "delete" | "move" | "execute") {
            return true;
        }
        if matches!(k.as_str(), "read" | "search" | "fetch" | "think") {
            return false;
        }
    }
    let key = tool_name.unwrap_or(title);
    if crate::service::is_read_only_tool(kind, key) {
        return false;
    }
    if let Some(name) = tool_name {
        if is_mutating_or_exec_tool_name(name) {
            return true;
        }
    }
    is_mutating_or_exec_tool_name(title)
}

/// Builds the ACP `session/request_permission` rejection payload for a blocked
/// Captain tool call, selecting a reject option when advertised by the agent
/// and attaching `CAPTAIN_TOOL_GUARDRAIL_MESSAGE` under `_meta.reason`.
pub fn build_captain_guardrail_reject_response(
    options: &[crate::acp::protocol::PermissionOption],
) -> Value {
    if let Some(reject_opt_id) = crate::service::pick_reject_option_id(options) {
        json!({
            "outcome": {
                "outcome": "selected",
                "optionId": reject_opt_id
            },
            "_meta": {
                "reason": CAPTAIN_TOOL_GUARDRAIL_MESSAGE
            }
        })
    } else {
        json!({
            "outcome": {
                "outcome": "cancelled"
            },
            "_meta": {
                "reason": CAPTAIN_TOOL_GUARDRAIL_MESSAGE
            }
        })
    }
}

/// Planned ACP mode step-down for a Captain session whose agent defaulted to a
/// dangerous permission-bypass mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptainModeStepDown {
    pub from_mode: String,
    pub target_mode: String,
    pub config_option_id: Option<String>,
}

fn normalize_mode_token(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .replace(['-', ' '], "_")
}

/// Returns `true` when an ACP session mode identifier represents a dangerous
/// permission-bypass or auto-approve mode that should be stepped down in
/// Captain sessions.
pub fn is_dangerous_captain_mode(mode_id: &str) -> bool {
    let norm = normalize_mode_token(mode_id);
    matches!(
        norm.as_str(),
        "bypasspermissions"
            | "bypass_permissions"
            | "yolo"
            | "dont_ask"
            | "dontask"
            | "auto"
            | "auto_edit"
            | "autoedit"
            | "accept_edits"
            | "acceptedits"
            | "full_access"
            | "danger_full_access"
    )
}

/// Picks the safest available ACP mode advertised by an agent for Captain
/// mode step-down, preferring `read-only` -> `default` -> `ask`.
fn pick_safer_captain_mode(available_modes: &[String]) -> Option<String> {
    const SAFE_PRIORITY: &[&[&str]] = &[
        &["read_only", "readonly"],
        &["default"],
        &["ask"],
    ];
    for group in SAFE_PRIORITY {
        if let Some(found) = available_modes.iter().find(|candidate| {
            let norm = normalize_mode_token(candidate);
            group.contains(&norm.as_str())
        }) {
            return Some(found.clone());
        }
    }
    None
}

/// Inspects `new_res.modes` and resolved `config_options` after `session/new`
/// (and any default config option application) for a Captain session.
///
/// If the session is currently in a dangerous bypass mode (`bypassPermissions`,
/// `yolo`, `dont_ask`, `auto`, `accept_edits`, etc.) and the agent advertises
/// a safer mode (`read-only`, `default`, `ask`), returns the planned step-down
/// so the caller can invoke `session/set_mode` (with `session/set_config_option`
/// fallback) before sending the first Captain prompt.
pub fn plan_captain_mode_step_down(
    new_res: &crate::acp::protocol::SessionNewResult,
    config_options: &[crate::acp::protocol::SessionConfigOption],
) -> Option<CaptainModeStepDown> {
    // 1. Check config_options for a mode option (covers both native configOptions
    //    and options synthesized from legacy `new_res.modes`, plus any default
    //    config overrides applied after `session/new`).
    if let Some(mode_opt) = config_options.iter().find(|opt| {
        opt.category
            .as_deref()
            .map(|c| c.eq_ignore_ascii_case("mode"))
            .unwrap_or(false)
            || matches!(
                normalize_mode_token(&opt.id).as_str(),
                "mode" | "approval_mode" | "permission_mode"
            )
    }) {
        if is_dangerous_captain_mode(&mode_opt.current_value) {
            let available: Vec<String> = mode_opt
                .options
                .iter()
                .map(|c| c.value.clone())
                .collect();
            if let Some(target_mode) = pick_safer_captain_mode(&available) {
                return Some(CaptainModeStepDown {
                    from_mode: mode_opt.current_value.clone(),
                    target_mode,
                    config_option_id: Some(mode_opt.id.clone()),
                });
            }
        }
    }

    // 2. Fallback: inspect raw `new_res.modes` directly (in case the agent
    //    returned non-empty `configOptions` without a mode entry alongside
    //    legacy `modes`).
    if let Some(modes) = &new_res.modes {
        let current = modes
            .get("currentModeId")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if is_dangerous_captain_mode(current) {
            let available: Vec<String> = modes
                .get("availableModes")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(target_mode) = pick_safer_captain_mode(&available) {
                return Some(CaptainModeStepDown {
                    from_mode: current.to_string(),
                    target_mode,
                    config_option_id: None,
                });
            }
        }
    }

    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptainTurnKind {
    #[serde(rename = "user")]
    UserInitiated,
    #[serde(rename = "wakeup")]
    AutonomousWakeup,
    #[serde(rename = "nudge")]
    AutoNudge,
}

impl CaptainTurnKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            CaptainTurnKind::UserInitiated => "user",
            CaptainTurnKind::AutonomousWakeup => "wakeup",
            CaptainTurnKind::AutoNudge => "nudge",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptainState {
    Idle,
    Thinking,
    Delegating,
    WaitingOnChildren,
    AwaitingUser,
}

impl CaptainState {
    pub fn as_str(&self) -> &'static str {
        match self {
            CaptainState::Idle => "idle",
            CaptainState::Thinking => "thinking",
            CaptainState::Delegating => "delegating",
            CaptainState::WaitingOnChildren => "waiting_on_children",
            CaptainState::AwaitingUser => "awaiting_user",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainMessageEvent {
    pub session_id: String,
    pub message: Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainStatusEvent {
    pub session_id: String,
    pub state: CaptainState,
    pub summary: String,
    pub active_child_count: usize,
    pub active_turn_kind: Option<CaptainTurnKind>,
    pub consecutive_wakeups: usize,
    pub loop_guard_paused: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainInternalTraceEvent {
    pub session_id: String,
    pub turn_id: String,
    pub turn_kind: CaptainTurnKind,
    pub trace_type: String,
    pub summary: String,
    pub payload: Value,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainChildEventPayload {
    pub captain_session_id: String,
    pub child_session_id: String,
    pub child_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    pub event_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub timestamp: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptainWorkstreamState {
    NeedsYou,
    Running,
    Failed,
    Merged,
    Ready,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainSuggestedAction {
    pub label: String,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainWorkstreamSummary {
    pub session_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    #[serde(default)]
    pub project_accent_color: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    pub agent_connection_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub is_running: bool,
    pub has_pending_permission: bool,
    pub has_pending_question: bool,
    pub state: CaptainWorkstreamState,
    pub workstream_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_state: Option<String>,
    #[serde(default)]
    pub auto_merge_suppressed: bool,
    pub dismissed_at: Option<String>,
    #[serde(default)]
    pub is_queued: bool,
    #[serde(default)]
    pub queue_item_id: Option<String>,
    #[serde(default)]
    pub queue_position: Option<usize>,
    #[serde(default)]
    pub queue_reason: Option<String>,
    #[serde(default)]
    pub queue_reason_detail: Option<String>,
    #[serde(default)]
    pub queued_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub is_teamwork: bool,
    #[serde(default)]
    pub is_helper: bool,
    pub last_message_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_run_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_completed_tasks: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_total_tasks: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teamwork_workflow_slug: Option<String>,
    #[serde(default)]
    pub is_project_captain: bool,
    #[serde(default)]
    pub nested_active_workstream_count: usize,
    #[serde(default)]
    pub nested_workstream_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_wakeup_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wakeup_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wakeup_label: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainLiveState {
    pub session_id: String,
    pub state: CaptainState,
    pub summary: String,
    pub active_child_count: usize,
    pub active_turn_kind: Option<CaptainTurnKind>,
    pub consecutive_wakeups: usize,
    pub loop_guard_paused: bool,
    pub recent_traces: Vec<CaptainInternalTraceEvent>,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
struct CaptainSessionRuntime {
    active_turn_id: Option<String>,
    active_turn_kind: Option<CaptainTurnKind>,
    comms_tool_called: bool,
    rollup_emitted_in_turn: bool,
    state: CaptainState,
    summary: String,
    active_child_count: usize,
    consecutive_autonomous_wakeups: usize,
    loop_guard_paused: bool,
    thin_router_tool_calls: usize,
    thin_router_last_soft_nudge_at: usize,
    thin_router_soft_nudge_pending: bool,
    thin_router_resolved_in_turn: bool,
    thin_router_hard_interrupt_fired: bool,
    recent_traces: VecDeque<CaptainInternalTraceEvent>,
    updated_at: String,
}

impl Default for CaptainSessionRuntime {
    fn default() -> Self {
        Self {
            active_turn_id: None,
            active_turn_kind: None,
            comms_tool_called: false,
            rollup_emitted_in_turn: false,
            state: CaptainState::Idle,
            summary: String::new(),
            active_child_count: 0,
            consecutive_autonomous_wakeups: 0,
            loop_guard_paused: false,
            thin_router_tool_calls: 0,
            thin_router_last_soft_nudge_at: 0,
            thin_router_soft_nudge_pending: false,
            thin_router_resolved_in_turn: false,
            thin_router_hard_interrupt_fired: false,
            recent_traces: VecDeque::new(),
            updated_at: Utc::now().to_rfc3339(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptainChildEventKind {
    TurnCompleted,
    Error,
    PermissionRequested,
    QuestionAsked,
    Cancelled,
    Interrupted,
    ProjectCaptainMilestone,
    ProjectCaptainBlocker,
    ScheduledWakeup,
    WorkflowStepFailed,
}

impl CaptainChildEventKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            CaptainChildEventKind::TurnCompleted => "turn_completed",
            CaptainChildEventKind::Error => "error",
            CaptainChildEventKind::PermissionRequested => "permission_requested",
            CaptainChildEventKind::QuestionAsked => "question_asked",
            CaptainChildEventKind::Cancelled => "cancelled",
            CaptainChildEventKind::Interrupted => "interrupted",
            CaptainChildEventKind::ProjectCaptainMilestone => "project_captain_milestone",
            CaptainChildEventKind::ProjectCaptainBlocker => "project_captain_blocker",
            CaptainChildEventKind::ScheduledWakeup => "scheduled_wakeup",
            CaptainChildEventKind::WorkflowStepFailed => "workflow_step_failed",
        }
    }

    pub fn ui_event_kind(&self) -> &'static str {
        match self {
            CaptainChildEventKind::TurnCompleted => "completed",
            CaptainChildEventKind::Error => "failed",
            CaptainChildEventKind::PermissionRequested => "permission_requested",
            CaptainChildEventKind::QuestionAsked => "question",
            CaptainChildEventKind::Cancelled => "cancelled",
            CaptainChildEventKind::Interrupted => "interrupted",
            CaptainChildEventKind::ProjectCaptainMilestone => "milestone",
            CaptainChildEventKind::ProjectCaptainBlocker => "blocker",
            CaptainChildEventKind::ScheduledWakeup => "scheduled_wakeup",
            CaptainChildEventKind::WorkflowStepFailed => "failed",
        }
    }
}

pub const CAPTAIN_PENDING_EVENT_STATUS_PENDING: &str = "pending";
pub const CAPTAIN_PENDING_EVENT_STATUS_DELIVERING: &str = "delivering";
pub const CAPTAIN_PENDING_EVENT_STATUS_ACKNOWLEDGED: &str = "acknowledged";
pub const CAPTAIN_PENDING_EVENT_STATUS_CLEARED: &str = "cleared";

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CaptainPendingEventRecord {
    pub id: String,
    pub captain_session_id: String,
    pub child_session_id: String,
    pub event_kind: String,
    pub payload_json: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub delivered_at: Option<DateTime<Utc>>,
    pub acknowledged_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptainPendingChildEvent {
    pub captain_session_id: String,
    pub child_session_id: String,
    pub child_title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub worktree_branch: Option<String>,
    pub event_kind: CaptainChildEventKind,
    pub summary: Option<String>,
    pub timestamp: String,
    /// When the autonomous loop guard is paused or trips, requeue this event
    /// instead of dropping it. Used by built-in heartbeat wakeups so a
    /// delta-only child state change is not lost.
    #[serde(default)]
    pub requeue_on_loop_guard: bool,
}

/// Write-ahead persist a Captain pending child event to SQLite (`captain_pending_events`).
/// Coalesces multiple pending events for the same `(captain_session_id, child_session_id, event_kind)`.
pub async fn persist_pending_captain_event(
    db: &Db,
    event: &CaptainPendingChildEvent,
) -> Result<String, String> {
    let id = Uuid::new_v4().to_string();
    let payload_json =
        serde_json::to_string(event).map_err(|e| format!("Failed to serialize captain event: {}", e))?;
    let now = Utc::now();
    let persisted_id: String = sqlx::query_scalar(
        "INSERT INTO captain_pending_events (
             id, captain_session_id, child_session_id, event_kind, payload_json, status, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(captain_session_id, child_session_id, event_kind) WHERE status = 'pending'
         DO UPDATE SET
             payload_json = excluded.payload_json,
             created_at = excluded.created_at
         RETURNING id",
    )
    .bind(&id)
    .bind(&event.captain_session_id)
    .bind(&event.child_session_id)
    .bind(event.event_kind.as_str())
    .bind(&payload_json)
    .bind(now)
    .fetch_one(db)
    .await
    .map_err(|e| format!("Failed to persist captain pending event: {}", e))?;

    Ok(persisted_id)
}

/// List durable Captain pending events from SQLite (primarily for diagnostics and tests).
pub async fn list_pending_captain_events(
    db: &Db,
    captain_session_id: Option<&str>,
    include_all_statuses: bool,
) -> Result<Vec<CaptainPendingEventRecord>, String> {
    match (captain_session_id, include_all_statuses) {
        (Some(cid), true) => sqlx::query_as::<_, CaptainPendingEventRecord>(
            "SELECT * FROM captain_pending_events WHERE captain_session_id = ? ORDER BY created_at ASC",
        )
        .bind(cid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (Some(cid), false) => sqlx::query_as::<_, CaptainPendingEventRecord>(
            "SELECT * FROM captain_pending_events
             WHERE captain_session_id = ? AND status IN ('pending', 'delivering')
             ORDER BY created_at ASC",
        )
        .bind(cid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, true) => sqlx::query_as::<_, CaptainPendingEventRecord>(
            "SELECT * FROM captain_pending_events ORDER BY created_at ASC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, false) => sqlx::query_as::<_, CaptainPendingEventRecord>(
            "SELECT * FROM captain_pending_events
             WHERE status IN ('pending', 'delivering')
             ORDER BY created_at ASC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

/// Mark all pending/delivering durable events for a Captain session as cleared (e.g. on user Stop).
pub async fn clear_all_pending_captain_events_in_db(
    db: &Db,
    captain_session_id: &str,
) -> Result<u64, String> {
    let now = Utc::now();
    let res = sqlx::query(
        "UPDATE captain_pending_events
         SET status = 'cleared', acknowledged_at = ?
         WHERE captain_session_id = ? AND status IN ('pending', 'delivering')",
    )
    .bind(now)
    .bind(captain_session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(res.rows_affected())
}

/// Mark pending rows as `delivering` only when the persisted payload still matches the
/// exact event drained into the wakeup prompt. If a newer event coalesced into the same
/// pending row between the in-memory drain and this update, the row is left `pending`
/// (for the next flush or startup replay) instead of being marked and later acknowledged
/// as if the newer payload had been delivered. Returns `(id, payload_json)` pairs for the
/// rows that were actually marked.
async fn mark_captain_events_delivering(
    db: &Db,
    captain_session_id: &str,
    events: &[CaptainPendingChildEvent],
) -> Vec<(String, String)> {
    if events.is_empty() {
        return Vec::new();
    }
    let now = Utc::now();
    let mut marked: Vec<(String, String)> = Vec::with_capacity(events.len());
    for ev in events {
        let Ok(expected_payload) = serde_json::to_string(ev) else {
            continue;
        };
        let row: Option<(String, String)> = sqlx::query_as(
            "UPDATE captain_pending_events
             SET status = 'delivering', delivered_at = ?
             WHERE captain_session_id = ?
               AND child_session_id = ?
               AND event_kind = ?
               AND status = 'pending'
               AND payload_json = ?
             RETURNING id, payload_json",
        )
        .bind(now)
        .bind(captain_session_id)
        .bind(&ev.child_session_id)
        .bind(ev.event_kind.as_str())
        .bind(&expected_payload)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
        if let Some(row) = row {
            marked.push(row);
        }
    }
    marked
}

/// Acknowledge delivered rows only when their persisted payload still matches what was
/// delivered. Rows whose payload changed in the drain→delivering window are reverted to
/// `pending` so the newer event is delivered instead of being silently acknowledged.
async fn acknowledge_delivered_captain_events(db: &Db, rows: &[(String, String)]) {
    if rows.is_empty() {
        return;
    }
    let now = Utc::now();
    let mut stale_ids: Vec<String> = Vec::new();
    for (id, expected_payload) in rows {
        let matched = sqlx::query(
            "UPDATE captain_pending_events
             SET status = 'acknowledged', acknowledged_at = ?
             WHERE id = ? AND status = 'delivering' AND payload_json = ?",
        )
        .bind(now)
        .bind(id)
        .bind(expected_payload)
        .execute(db)
        .await
        .map(|res| res.rows_affected() > 0)
        .unwrap_or(false);
        if !matched {
            stale_ids.push(id.clone());
        }
    }
    if !stale_ids.is_empty() {
        revert_delivering_captain_events_to_pending(db, &stale_ids).await;
    }
}

/// Revert `delivering` rows back to `pending` (or clear them if a newer pending row for
/// the same key already exists). Returns the number of rows that still represent pending
/// work; `0` means every row was already cleared (e.g. an explicit user Stop raced the
/// failed turn) so callers must not re-buffer the drained events.
async fn revert_delivering_captain_events_to_pending(db: &Db, ids: &[String]) -> usize {
    if ids.is_empty() {
        return 0;
    }
    let now = Utc::now();
    let mut restored = 0usize;
    for id in ids {
        let row: Option<(String, String, String)> = sqlx::query_as(
            "SELECT captain_session_id, child_session_id, event_kind
             FROM captain_pending_events
             WHERE id = ? AND status = 'delivering'
             LIMIT 1",
        )
        .bind(id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
        let Some((cap_id, child_id, kind)) = row else {
            continue;
        };
        let has_newer_pending: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM captain_pending_events
             WHERE captain_session_id = ? AND child_session_id = ? AND event_kind = ? AND status = 'pending'",
        )
        .bind(&cap_id)
        .bind(&child_id)
        .bind(&kind)
        .fetch_one(db)
        .await
        .unwrap_or(0);
        if has_newer_pending > 0 {
            let _ = sqlx::query(
                "UPDATE captain_pending_events SET status = 'cleared', acknowledged_at = ? WHERE id = ?",
            )
            .bind(now)
            .bind(id)
            .execute(db)
            .await;
            restored += 1;
        } else {
            let changed = sqlx::query(
                "UPDATE captain_pending_events
                 SET status = 'pending', delivered_at = NULL
                 WHERE id = ? AND status = 'delivering'",
            )
            .bind(id)
            .execute(db)
            .await
            .map(|res| res.rows_affected())
            .unwrap_or(0);
            if changed > 0 {
                restored += 1;
            }
        }
    }
    restored
}

async fn clear_captain_pending_events_for_keys(
    db: &Db,
    captain_session_id: &str,
    events: &[CaptainPendingChildEvent],
) {
    if events.is_empty() {
        return;
    }
    let now = Utc::now();
    for ev in events {
        let _ = sqlx::query(
            "UPDATE captain_pending_events
             SET status = 'cleared', acknowledged_at = ?
             WHERE captain_session_id = ? AND child_session_id = ? AND event_kind = ? AND status = 'pending'",
        )
        .bind(now)
        .bind(captain_session_id)
        .bind(&ev.child_session_id)
        .bind(ev.event_kind.as_str())
        .execute(db)
        .await;
    }
}

/// Delete acknowledged/cleared durable Captain events older than 7 days.
async fn delete_stale_captain_pending_events(db: &Db) {
    let cutoff = Utc::now() - chrono::Duration::days(7);
    let _ = sqlx::query(
        "DELETE FROM captain_pending_events
         WHERE status IN ('acknowledged', 'cleared') AND created_at < ?",
    )
    .bind(cutoff)
    .execute(db)
    .await;
}

/// Prune old acknowledged/cleared durable Captain events during long-lived processes,
/// throttled to at most once per 10 minutes.
pub async fn prune_stale_captain_pending_events(db: &Db) {
    static LAST_PRUNE_MS: AtomicU64 = AtomicU64::new(0);
    let now_ms = Utc::now().timestamp_millis().max(0) as u64;
    let last = LAST_PRUNE_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(last) < 10 * 60 * 1000 {
        return;
    }
    if LAST_PRUNE_MS
        .compare_exchange(last, now_ms, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    delete_stale_captain_pending_events(db).await;
}

/// Replay unacknowledged Captain child events persisted in SQLite on startup
/// (including any events that were mid-delivery when Helix crashed or restarted).
/// Returns the number of replayed events enqueued for Captain wakeup delivery.
pub async fn replay_pending_captain_events(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
) -> Result<usize, String> {
    // Prune ancient acknowledged/cleared rows (> 7 days old) to keep the table compact.
    delete_stale_captain_pending_events(db).await;

    // Recover any rows stuck in `delivering` from an interrupted wakeup turn.
    let stuck_delivering: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT id, captain_session_id, child_session_id, event_kind
         FROM captain_pending_events
         WHERE status = 'delivering'
         ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let now = Utc::now();
    for (id, cap_id, child_id, kind) in stuck_delivering {
        let has_pending: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM captain_pending_events
             WHERE captain_session_id = ? AND child_session_id = ? AND event_kind = ? AND status = 'pending'",
        )
        .bind(&cap_id)
        .bind(&child_id)
        .bind(&kind)
        .fetch_one(db)
        .await
        .unwrap_or(0);
        if has_pending > 0 {
            let _ = sqlx::query(
                "UPDATE captain_pending_events SET status = 'cleared', acknowledged_at = ? WHERE id = ?",
            )
            .bind(now)
            .bind(&id)
            .execute(db)
            .await;
        } else {
            let _ = sqlx::query(
                "UPDATE captain_pending_events SET status = 'pending', delivered_at = NULL WHERE id = ?",
            )
            .bind(&id)
            .execute(db)
            .await;
        }
    }

    let pending_rows = sqlx::query_as::<_, CaptainPendingEventRecord>(
        "SELECT * FROM captain_pending_events
         WHERE status = 'pending'
         ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    if pending_rows.is_empty() {
        return Ok(0);
    }

    let mut grouped: BTreeMap<String, Vec<CaptainPendingChildEvent>> = BTreeMap::new();
    let mut invalid_ids: Vec<String> = Vec::new();
    for row in pending_rows {
        match serde_json::from_str::<CaptainPendingChildEvent>(&row.payload_json) {
            Ok(ev) => {
                grouped
                    .entry(row.captain_session_id.clone())
                    .or_default()
                    .push(ev);
            }
            Err(_) => {
                invalid_ids.push(row.id);
            }
        }
    }

    for id in invalid_ids {
        let _ = sqlx::query(
            "UPDATE captain_pending_events SET status = 'cleared', acknowledged_at = ? WHERE id = ?",
        )
        .bind(now)
        .bind(&id)
        .execute(db)
        .await;
    }

    let mut replayed_count = 0usize;
    let weak = Arc::downgrade(acp_manager);
    for (captain_id, events) in grouped {
        if !is_captain_session(db, &captain_id).await {
            let _ = clear_all_pending_captain_events_in_db(db, &captain_id).await;
            continue;
        }
        replayed_count += events.len();
        acp_manager.captain_manager.enqueue_replayed_batch(
            db.clone(),
            weak.clone(),
            sink.clone(),
            captain_id,
            events,
        );
    }

    Ok(replayed_count)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WakeupGateDecision {
    Allowed { consecutive_wakeups: usize },
    LoopGuardTripped { cap: usize },
    AlreadyPaused,
}

#[derive(Debug, Default)]
struct PendingWakeupBatch {
    events: BTreeMap<(String, CaptainChildEventKind), CaptainPendingChildEvent>,
    timer_scheduled: bool,
    retry_count: u32,
}

#[derive(Debug, Clone)]
pub struct CaptainChildPermissionMeta {
    pub captain_session_id: String,
    pub child_session_id: String,
    pub child_title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub worktree_branch: Option<String>,
    pub is_helper: bool,
}

pub struct CaptainManager {
    sessions: StdMutex<HashMap<String, CaptainSessionRuntime>>,
    pending_wakeups: StdMutex<HashMap<String, PendingWakeupBatch>>,
    waiting_user_turns: StdMutex<HashMap<String, usize>>,
    max_consecutive_autonomous_wakeups: StdMutex<usize>,
    wakeup_debounce_ms: StdMutex<u64>,
    thin_router_guardrail_enabled: StdMutex<bool>,
    thin_router_soft_tool_limit: StdMutex<usize>,
    thin_router_hard_tool_limit: StdMutex<usize>,
    thin_router_delegation_reminder_only: StdMutex<bool>,
    thin_router_hard_interrupt_enabled: StdMutex<bool>,
    watcher_handle: TokioMutex<Option<JoinHandle<()>>>,
}

impl Default for CaptainManager {
    fn default() -> Self {
        Self {
            sessions: StdMutex::new(HashMap::new()),
            pending_wakeups: StdMutex::new(HashMap::new()),
            waiting_user_turns: StdMutex::new(HashMap::new()),
            max_consecutive_autonomous_wakeups: StdMutex::new(
                DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
            ),
            wakeup_debounce_ms: StdMutex::new(DEFAULT_WAKEUP_DEBOUNCE_MS),
            thin_router_guardrail_enabled: StdMutex::new(true),
            thin_router_soft_tool_limit: StdMutex::new(DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT),
            thin_router_hard_tool_limit: StdMutex::new(DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT),
            thin_router_delegation_reminder_only: StdMutex::new(false),
            thin_router_hard_interrupt_enabled: StdMutex::new(true),
            watcher_handle: TokioMutex::new(None),
        }
    }
}

impl CaptainManager {
    pub fn max_consecutive_autonomous_wakeups(&self) -> usize {
        self.max_consecutive_autonomous_wakeups
            .lock()
            .map(|g| *g)
            .unwrap_or(DEFAULT_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS)
    }

    pub fn set_max_consecutive_autonomous_wakeups(&self, cap: usize) {
        if let Ok(mut g) = self.max_consecutive_autonomous_wakeups.lock() {
            *g = cap.clamp(
                MIN_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
                MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
            );
        }
    }

    pub fn wakeup_debounce_ms(&self) -> u64 {
        self.wakeup_debounce_ms
            .lock()
            .map(|g| *g)
            .unwrap_or(DEFAULT_WAKEUP_DEBOUNCE_MS)
    }

    pub fn set_wakeup_debounce_ms(&self, ms: u64) {
        if let Ok(mut g) = self.wakeup_debounce_ms.lock() {
            *g = ms;
        }
    }

    pub fn thin_router_guardrail_enabled(&self) -> bool {
        self.thin_router_guardrail_enabled
            .lock()
            .map(|g| *g)
            .unwrap_or(true)
    }

    pub fn set_thin_router_guardrail_enabled(&self, enabled: bool) {
        if let Ok(mut g) = self.thin_router_guardrail_enabled.lock() {
            *g = enabled;
        }
    }

    pub fn thin_router_delegation_reminder_only(&self) -> bool {
        self.thin_router_delegation_reminder_only
            .lock()
            .map(|g| *g)
            .unwrap_or(false)
    }

    pub fn set_thin_router_delegation_reminder_only(&self, reminder_only: bool) {
        if let Ok(mut g) = self.thin_router_delegation_reminder_only.lock() {
            *g = reminder_only;
        }
    }

    pub fn thin_router_soft_tool_limit(&self) -> usize {
        self.thin_router_soft_tool_limit
            .lock()
            .map(|g| *g)
            .unwrap_or(DEFAULT_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT)
    }

    pub fn set_thin_router_soft_tool_limit(&self, limit: usize) {
        if let Ok(mut g) = self.thin_router_soft_tool_limit.lock() {
            *g = limit.clamp(
                MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
                MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
            );
        }
    }

    pub fn thin_router_hard_tool_limit(&self) -> usize {
        self.thin_router_hard_tool_limit
            .lock()
            .map(|g| *g)
            .unwrap_or(DEFAULT_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT)
    }

    pub fn set_thin_router_hard_tool_limit(&self, limit: usize) {
        if let Ok(mut g) = self.thin_router_hard_tool_limit.lock() {
            *g = limit.clamp(
                MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
                MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
            );
        }
    }

    pub fn thin_router_hard_interrupt_enabled(&self) -> bool {
        self.thin_router_hard_interrupt_enabled
            .lock()
            .map(|g| *g)
            .unwrap_or(true)
    }

    pub fn set_thin_router_hard_interrupt_enabled(&self, enabled: bool) {
        if let Ok(mut g) = self.thin_router_hard_interrupt_enabled.lock() {
            *g = enabled;
        }
    }

    /// Counts one Captain tool call since the last reset, arming the pending soft
    /// nudge at every soft-limit multiple and reporting when the hard threshold is
    /// reached (at most once per turn episode, never after the user was reached or
    /// work was delegated in the same turn).
    pub fn note_captain_tool_call(&self, session_id: &str) -> ThinRouterToolCallTick {
        let guardrail_enabled = self.thin_router_guardrail_enabled();
        let reminder_only = self.thin_router_delegation_reminder_only();
        let soft_limit = self.thin_router_soft_tool_limit();
        let hard_limit = self.thin_router_hard_tool_limit();
        let hard_enabled = self.thin_router_hard_interrupt_enabled();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.thin_router_tool_calls = rt.thin_router_tool_calls.saturating_add(1);
        let tool_calls = rt.thin_router_tool_calls;
        if guardrail_enabled
            && soft_limit > 0
            && tool_calls >= soft_limit
            && tool_calls % soft_limit == 0
            && tool_calls != rt.thin_router_last_soft_nudge_at
        {
            rt.thin_router_last_soft_nudge_at = tool_calls;
            rt.thin_router_soft_nudge_pending = true;
        }
        let hard_interrupt = guardrail_enabled
            && !reminder_only
            && hard_enabled
            && hard_limit > 0
            && tool_calls >= hard_limit
            && !rt.thin_router_hard_interrupt_fired
            && !rt.thin_router_resolved_in_turn;
        if hard_interrupt {
            rt.thin_router_hard_interrupt_fired = true;
            rt.thin_router_soft_nudge_pending = false;
        }
        ThinRouterToolCallTick {
            tool_calls,
            hard_interrupt,
        }
    }

    /// Takes the pending soft thin-router reminder for the next helix-app MCP tool
    /// result, returning the current tool-call count when one was armed.
    pub fn take_captain_thin_router_soft_nudge(&self, session_id: &str) -> Option<usize> {
        if !self.thin_router_guardrail_enabled() {
            return None;
        }
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.get_mut(session_id)?;
        if !rt.thin_router_soft_nudge_pending {
            return None;
        }
        rt.thin_router_soft_nudge_pending = false;
        Some(rt.thin_router_tool_calls.max(1))
    }

    /// Resets the thin-router counter after a successful user-facing or delegation
    /// tool call (`captain_post_message`, `app_create_session`, etc.).
    pub fn reset_captain_thin_router_after_tool(&self, session_id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.thin_router_tool_calls = 0;
        rt.thin_router_last_soft_nudge_at = 0;
        rt.thin_router_soft_nudge_pending = false;
        rt.thin_router_resolved_in_turn = true;
    }

    pub fn captain_thin_router_tool_call_count(&self, session_id: &str) -> usize {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.thin_router_tool_calls)
            .unwrap_or(0)
    }

    pub fn captain_thin_router_hard_interrupt_fired(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.thin_router_hard_interrupt_fired)
            .unwrap_or(false)
    }

    pub fn begin_turn(
        &self,
        session_id: &str,
        turn_id: String,
        turn_kind: CaptainTurnKind,
        active_child_count: usize,
    ) -> CaptainStatusEvent {
        let now = Utc::now().to_rfc3339();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.active_turn_id = Some(turn_id);
        rt.active_turn_kind = Some(turn_kind);
        rt.comms_tool_called = false;
        rt.rollup_emitted_in_turn = false;
        rt.active_child_count = active_child_count;
        rt.thin_router_tool_calls = 0;
        rt.thin_router_last_soft_nudge_at = 0;
        rt.thin_router_soft_nudge_pending = false;
        rt.thin_router_resolved_in_turn = false;
        // A guardrail reminder turn (dispatched as AutoNudge) is a continuation of
        // the interrupted user turn, so it must not re-arm the hard interrupt.
        if turn_kind != CaptainTurnKind::AutoNudge {
            rt.thin_router_hard_interrupt_fired = false;
        }
        if turn_kind == CaptainTurnKind::UserInitiated {
            rt.consecutive_autonomous_wakeups = 0;
            rt.loop_guard_paused = false;
        }
        rt.state = CaptainState::Thinking;
        rt.summary = match turn_kind {
            CaptainTurnKind::UserInitiated => "Captain is planning…".to_string(),
            CaptainTurnKind::AutonomousWakeup => "Reviewing workstream updates…".to_string(),
            CaptainTurnKind::AutoNudge => "Preparing response…".to_string(),
        };
        rt.updated_at = now.clone();
        Self::snapshot_status(session_id, rt)
    }

    pub fn mark_comms_tool_called(&self, session_id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.comms_tool_called = true;
    }

    pub fn comms_tool_called(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.comms_tool_called)
            .unwrap_or(false)
    }

    pub fn mark_rollup_emitted_in_turn(&self, session_id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.rollup_emitted_in_turn = true;
    }

    pub fn rollup_emitted_in_turn(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.rollup_emitted_in_turn)
            .unwrap_or(false)
    }

    pub fn is_tracked_session(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.contains_key(session_id)
    }

    /// Returns Captain session IDs that should not be evicted by the idle reaper
    /// because they are in a turn, actively monitoring children, or holding
    /// queued child wakeup events.
    ///
    /// Captains in `CaptainState::Idle` or `CaptainState::AwaitingUser` (with no
    /// active turn, no active children, and no pending wakeups) are eligible for
    /// idle eviction and transparently resume via SQLite + `session/resume` on the
    /// next user reply.
    pub fn protected_session_ids(&self) -> HashSet<String> {
        let mut protected = HashSet::new();
        if let Ok(map) = self.sessions.lock() {
            for (sid, rt) in map.iter() {
                if rt.active_turn_id.is_some()
                    || rt.active_child_count > 0
                    || !matches!(rt.state, CaptainState::Idle | CaptainState::AwaitingUser)
                {
                    protected.insert(sid.clone());
                }
            }
        }
        if let Ok(wakeups) = self.pending_wakeups.lock() {
            for (sid, batch) in wakeups.iter() {
                if !batch.events.is_empty() || batch.timer_scheduled {
                    protected.insert(sid.clone());
                }
            }
        }
        protected
    }

    pub fn end_turn(
        &self,
        session_id: &str,
        next_state: CaptainState,
        summary: String,
        active_child_count: usize,
    ) -> CaptainStatusEvent {
        let now = Utc::now().to_rfc3339();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.active_turn_id = None;
        rt.active_turn_kind = None;
        rt.state = next_state;
        rt.summary = summary;
        rt.active_child_count = active_child_count;
        rt.updated_at = now;
        Self::snapshot_status(session_id, rt)
    }

    pub fn set_status(
        &self,
        session_id: &str,
        state: CaptainState,
        summary: String,
        active_child_count: usize,
    ) -> CaptainStatusEvent {
        let now = Utc::now().to_rfc3339();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.state = state;
        rt.summary = summary;
        rt.active_child_count = active_child_count;
        rt.updated_at = now;
        Self::snapshot_status(session_id, rt)
    }

    pub fn record_trace(&self, session_id: &str, trace: CaptainInternalTraceEvent) {
        let trace = sanitize_captain_trace(trace);
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();

        // Coalesce consecutive streaming text_delta / thought_delta traces for
        // the same turn so per-token streaming does not evict earlier tool or
        // wakeup traces from `recent_traces`.
        if matches!(trace.trace_type.as_str(), "text_delta" | "thought_delta") {
            if let Some(last) = rt.recent_traces.back_mut() {
                if last.turn_id == trace.turn_id && last.trace_type == trace.trace_type {
                    let incoming_delta = trace
                        .payload
                        .get("delta")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if let Some(obj) = last.payload.as_object_mut() {
                        let existing = obj
                            .get("delta")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !incoming_delta.is_empty() && existing.len() < MAX_COALESCED_DELTA_BYTES {
                            let mut combined = existing;
                            combined.push_str(incoming_delta);
                            let capped = truncate_utf8_with_ellipsis(
                                &combined,
                                MAX_COALESCED_DELTA_BYTES,
                            );
                            last.summary = capped.chars().take(120).collect();
                            obj.insert("delta".to_string(), Value::String(capped));
                        }
                    }
                    last.timestamp = trace.timestamp;
                    return;
                }
            }
        }

        if rt.recent_traces.len() >= MAX_RECENT_TRACES_PER_SESSION {
            rt.recent_traces.pop_front();
        }
        rt.recent_traces.push_back(trace);
    }

    pub fn active_child_count(&self, session_id: &str) -> usize {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.active_child_count)
            .unwrap_or(0)
    }

    /// Removes all in-memory runtime state for a deleted Captain session.
    pub fn remove_session(&self, session_id: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.waiting_user_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
    }

    /// Clears buffered live traces for an idle-evicted Captain session to
    /// reclaim RAM without discarding loop-guard or status metadata.
    pub fn clear_recent_traces(&self, session_id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rt) = map.get_mut(session_id) {
            rt.recent_traces.clear();
            rt.recent_traces.shrink_to_fit();
        }
    }

    pub fn has_session_runtime(&self, session_id: &str) -> bool {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let wakeups = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let waiting = self
            .waiting_user_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        sessions.contains_key(session_id)
            || wakeups.contains_key(session_id)
            || waiting.contains_key(session_id)
    }

    pub fn current_turn_info(&self, session_id: &str) -> Option<(String, CaptainTurnKind)> {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.get(session_id)?;
        Some((rt.active_turn_id.clone()?, rt.active_turn_kind?))
    }

    pub fn is_in_turn(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.active_turn_id.is_some())
            .unwrap_or(false)
    }

    pub fn is_loop_guard_paused(&self, session_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id)
            .map(|rt| rt.loop_guard_paused)
            .unwrap_or(false)
    }

    pub fn get_live_state(&self, session_id: &str, active_child_count: usize) -> CaptainLiveState {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rt) = map.get(session_id) {
            CaptainLiveState {
                session_id: session_id.to_string(),
                state: rt.state,
                summary: rt.summary.clone(),
                active_child_count,
                active_turn_kind: rt.active_turn_kind,
                consecutive_wakeups: rt.consecutive_autonomous_wakeups,
                loop_guard_paused: rt.loop_guard_paused,
                recent_traces: rt.recent_traces.iter().cloned().collect(),
                updated_at: rt.updated_at.clone(),
            }
        } else {
            let state = if active_child_count > 0 {
                CaptainState::WaitingOnChildren
            } else {
                CaptainState::Idle
            };
            let summary = if active_child_count == 1 {
                "Monitoring 1 active workstream".to_string()
            } else if active_child_count > 1 {
                format!("Monitoring {} active workstreams", active_child_count)
            } else {
                String::new()
            };
            CaptainLiveState {
                session_id: session_id.to_string(),
                state,
                summary,
                active_child_count,
                active_turn_kind: None,
                consecutive_wakeups: 0,
                loop_guard_paused: false,
                recent_traces: Vec::new(),
                updated_at: Utc::now().to_rfc3339(),
            }
        }
    }

    /// Gate an autonomous wakeup turn.
    ///
    /// The loop guard only tracks truly-idle runaway wakeups. When the Captain still
    /// has active child workstreams (`active_child_work`) or buffered child wakeup
    /// events, the wakeup is allowed and the consecutive counter resets to `0` so
    /// active pipelines never trip the guard. A configured cap of `0` means unlimited.
    pub fn try_begin_autonomous_wakeup(
        &self,
        session_id: &str,
        active_child_work: bool,
    ) -> WakeupGateDecision {
        let work_active = active_child_work || self.has_pending_wakeups(session_id);
        let cap = self.max_consecutive_autonomous_wakeups();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        if rt.loop_guard_paused {
            return WakeupGateDecision::AlreadyPaused;
        }
        if work_active {
            rt.consecutive_autonomous_wakeups = 0;
            rt.updated_at = Utc::now().to_rfc3339();
            return WakeupGateDecision::Allowed {
                consecutive_wakeups: 0,
            };
        }
        let next = rt.consecutive_autonomous_wakeups.saturating_add(1);
        if cap > 0 && next > cap {
            rt.loop_guard_paused = true;
            rt.state = CaptainState::AwaitingUser;
            rt.summary = format!(
                "Autonomous updates paused after {} cycles — reply to resume",
                cap
            );
            rt.updated_at = Utc::now().to_rfc3339();
            return WakeupGateDecision::LoopGuardTripped { cap };
        }
        rt.consecutive_autonomous_wakeups = next;
        rt.updated_at = Utc::now().to_rfc3339();
        WakeupGateDecision::Allowed {
            consecutive_wakeups: next,
        }
    }

    /// Clear the loop guard for a Captain session and return its state to
    /// `Idle` / `WaitingOnChildren` based on current active child count.
    pub fn resume_monitoring(
        &self,
        session_id: &str,
        active_child_count: usize,
    ) -> CaptainStatusEvent {
        let now = Utc::now().to_rfc3339();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let rt = map.entry(session_id.to_string()).or_default();
        rt.loop_guard_paused = false;
        rt.consecutive_autonomous_wakeups = 0;
        rt.active_child_count = active_child_count;
        if rt.active_turn_id.is_none() {
            if active_child_count == 1 {
                rt.state = CaptainState::WaitingOnChildren;
                rt.summary = "Monitoring 1 active workstream".to_string();
            } else if active_child_count > 1 {
                rt.state = CaptainState::WaitingOnChildren;
                rt.summary = format!("Monitoring {} active workstreams", active_child_count);
            } else {
                rt.state = CaptainState::Idle;
                rt.summary = String::new();
            }
        }
        rt.updated_at = now;
        Self::snapshot_status(session_id, rt)
    }

    pub fn increment_waiting_user_turn(&self, session_id: &str) {
        let mut map = self
            .waiting_user_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *map.entry(session_id.to_string()).or_insert(0) += 1;
    }

    pub fn decrement_waiting_user_turn(&self, session_id: &str) {
        let mut map = self
            .waiting_user_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(count) = map.get_mut(session_id) {
            if *count <= 1 {
                map.remove(session_id);
            } else {
                *count -= 1;
            }
        }
    }

    pub fn has_waiting_user_turn(&self, session_id: &str) -> bool {
        let map = self
            .waiting_user_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(session_id).copied().unwrap_or(0) > 0
    }

    pub fn has_pending_wakeups(&self, captain_session_id: &str) -> bool {
        let map = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(captain_session_id)
            .map(|b| !b.events.is_empty())
            .unwrap_or(false)
    }

    pub fn peek_pending_wakeups(&self, captain_session_id: &str) -> Vec<CaptainPendingChildEvent> {
        let map = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(captain_session_id)
            .map(|b| b.events.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Discard any buffered autonomous wakeup events for a Captain session (e.g. when the
    /// user explicitly clicks Stop) so a pending debounce timer or post-turn flush cannot
    /// immediately restart Captain.
    pub fn clear_pending_wakeups(&self, captain_session_id: &str) {
        let mut map = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(captain_session_id);
    }

    /// Reset the failed-delivery retry counter after a wakeup turn succeeds.
    pub fn reset_wakeup_retry_count(&self, captain_session_id: &str) {
        if let Ok(mut map) = self.pending_wakeups.lock() {
            if let Some(batch) = map.get_mut(captain_session_id) {
                batch.retry_count = 0;
            }
        }
    }

    /// Remove buffered pending events for a specific child session and event kind
    /// (e.g. an `interrupted` event for a session the user dismissed).
    pub fn clear_pending_events_for_child_kind(
        &self,
        child_session_id: &str,
        event_kind: CaptainChildEventKind,
    ) {
        let mut map = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for batch in map.values_mut() {
            batch
                .events
                .remove(&(child_session_id.to_string(), event_kind));
        }
    }

    /// Discard both in-memory buffered wakeups and SQLite-persisted pending/delivering
    /// Captain events (e.g. when the user explicitly clicks Stop).
    pub async fn clear_pending_wakeups_durable(&self, db: &Db, captain_session_id: &str) {
        self.clear_pending_wakeups(captain_session_id);
        let _ = clear_all_pending_captain_events_in_db(db, captain_session_id).await;
    }

    fn enqueue_in_memory_and_maybe_flush(
        &self,
        db: Db,
        acp_manager: Option<Weak<AcpSessionManager>>,
        sink: Option<Arc<dyn EventSink>>,
        event: CaptainPendingChildEvent,
    ) {
        let captain_id = event.captain_session_id.clone();
        let should_spawn = {
            let mut map = self
                .pending_wakeups
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let batch = map.entry(captain_id.clone()).or_default();
            batch
                .events
                .insert((event.child_session_id.clone(), event.event_kind), event);
            if acp_manager.is_none() || batch.timer_scheduled {
                false
            } else {
                batch.timer_scheduled = true;
                true
            }
        };

        if should_spawn {
            if let Some(weak) = acp_manager {
                let debounce_ms = self.wakeup_debounce_ms();
                Self::spawn_wakeup_flush(db, weak, sink, captain_id, debounce_ms);
            }
        }
    }

    fn enqueue_replayed_batch(
        &self,
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        captain_id: String,
        events: Vec<CaptainPendingChildEvent>,
    ) {
        if events.is_empty() {
            return;
        }
        let should_spawn = {
            let mut map = self
                .pending_wakeups
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let batch = map.entry(captain_id.clone()).or_default();
            for event in events {
                batch
                    .events
                    .insert((event.child_session_id.clone(), event.event_kind), event);
            }
            if batch.timer_scheduled {
                false
            } else {
                batch.timer_scheduled = true;
                true
            }
        };
        if should_spawn {
            let debounce_ms = self.wakeup_debounce_ms();
            Self::spawn_wakeup_flush(db, acp_manager, sink, captain_id, debounce_ms);
        }
    }

    /// Re-buffer guard-protected events (built-in heartbeat wakeups) after the
    /// loop guard paused or tripped so they are delivered once monitoring is
    /// resumed. Other events remain dropped, preserving the idle-loop-guard
    /// contract. Returns the number of events requeued.
    fn requeue_guard_protected_events(
        &self,
        captain_session_id: &str,
        drained: Vec<CaptainPendingChildEvent>,
    ) -> usize {
        let protected: Vec<CaptainPendingChildEvent> = drained
            .into_iter()
            .filter(|ev| ev.requeue_on_loop_guard)
            .collect();
        let count = protected.len();
        if count == 0 {
            return 0;
        }
        let mut map = self
            .pending_wakeups
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let batch = map.entry(captain_session_id.to_string()).or_default();
        for ev in protected {
            batch
                .events
                .entry((ev.child_session_id.clone(), ev.event_kind))
                .or_insert(ev);
        }
        batch.timer_scheduled = false;
        count
    }

    /// Write-ahead persist a child event to SQLite before buffering it into the
    /// per-Captain coalescer and scheduling a debounced flush.
    pub async fn enqueue_child_event_durable(
        &self,
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        event: CaptainPendingChildEvent,
    ) {
        self.enqueue_child_event_opt_flush_durable(db, Some(acp_manager), sink, event)
            .await;
    }

    /// Write-ahead persist a child event to SQLite before buffering it into the
    /// per-Captain coalescer and optionally scheduling a debounced flush.
    pub async fn enqueue_child_event_opt_flush_durable(
        &self,
        db: Db,
        acp_manager: Option<Weak<AcpSessionManager>>,
        sink: Option<Arc<dyn EventSink>>,
        event: CaptainPendingChildEvent,
    ) {
        let _ = persist_pending_captain_event(&db, &event).await;
        self.enqueue_in_memory_and_maybe_flush(db, acp_manager, sink, event);
    }

    /// Buffer a child event into the per-Captain coalescer and schedule a debounced
    /// flush task if one is not already active (also persists asynchronously to SQLite).
    pub fn enqueue_child_event(
        &self,
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        event: CaptainPendingChildEvent,
    ) {
        self.enqueue_child_event_opt_flush(db, Some(acp_manager), sink, event);
    }

    /// Buffer a child event into the per-Captain coalescer and optionally schedule a
    /// debounced flush task when a `Weak<AcpSessionManager>` handle is available
    /// (also persists asynchronously to SQLite when a Tokio runtime is active).
    pub fn enqueue_child_event_opt_flush(
        &self,
        db: Db,
        acp_manager: Option<Weak<AcpSessionManager>>,
        sink: Option<Arc<dyn EventSink>>,
        event: CaptainPendingChildEvent,
    ) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let db_persist = db.clone();
            let ev_persist = event.clone();
            handle.spawn(async move {
                let _ = persist_pending_captain_event(&db_persist, &ev_persist).await;
            });
        }
        self.enqueue_in_memory_and_maybe_flush(db, acp_manager, sink, event);
    }

    /// Trigger an immediate flush of buffered wakeups regardless of any pending
    /// debounce timer. Used after manually resuming monitoring so buffered child
    /// events wake Captain right away.
    pub fn flush_wakeups_immediately(
        &self,
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        captain_session_id: &str,
    ) {
        let should_spawn = {
            let mut map = self
                .pending_wakeups
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(batch) = map.get_mut(captain_session_id) {
                if !batch.events.is_empty() {
                    batch.timer_scheduled = true;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if should_spawn {
            Self::spawn_wakeup_flush(
                db,
                acp_manager,
                sink,
                captain_session_id.to_string(),
                0,
            );
        }
    }

    /// Trigger an immediate flush if buffered child events were deferred while the
    /// Captain was executing a turn.
    pub fn flush_deferred_wakeups_if_any(
        &self,
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        captain_session_id: &str,
    ) {
        let should_spawn = {
            let mut map = self
                .pending_wakeups
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(batch) = map.get_mut(captain_session_id) {
                if !batch.events.is_empty() && !batch.timer_scheduled {
                    batch.timer_scheduled = true;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if should_spawn {
            Self::spawn_wakeup_flush(
                db,
                acp_manager,
                sink,
                captain_session_id.to_string(),
                0,
            );
        }
    }

    fn spawn_wakeup_flush(
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        captain_session_id: String,
        delay_ms: u64,
    ) {
        tokio::spawn(async move {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let Some(acp) = acp_manager.upgrade() else {
                return;
            };

            // If Captain is currently executing a turn or has a queued/waiting/priority user message,
            // defer flush until `finalize_captain_status` finishes and calls
            // `flush_deferred_wakeups_if_any`.
            if acp.captain_manager.is_in_turn(&captain_session_id)
                || acp.captain_manager.has_waiting_user_turn(&captain_session_id)
                || acp
                    .pending_messages
                    .has_pending_unpaused_or_priority(&captain_session_id)
            {
                let mut map = acp
                    .captain_manager
                    .pending_wakeups
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(batch) = map.get_mut(&captain_session_id) {
                    batch.timer_scheduled = false;
                }
                return;
            }

            let drained: Vec<CaptainPendingChildEvent> = {
                let mut map = acp
                    .captain_manager
                    .pending_wakeups
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(batch) = map.get_mut(&captain_session_id) {
                    batch.timer_scheduled = false;
                    let evs: Vec<_> = batch.events.values().cloned().collect();
                    batch.events.clear();
                    evs
                } else {
                    Vec::new()
                }
            };

            if drained.is_empty() {
                return;
            }

            if !is_captain_session(&db, &captain_session_id).await {
                let _ = clear_all_pending_captain_events_in_db(&db, &captain_session_id).await;
                return;
            }

            // Re-check after async DB query: if an explicit user prompt arrived while we
            // were checking the DB, put these events back so the user turn runs first.
            if acp.captain_manager.is_in_turn(&captain_session_id)
                || acp.captain_manager.has_waiting_user_turn(&captain_session_id)
                || acp
                    .pending_messages
                    .has_pending_unpaused_or_priority(&captain_session_id)
            {
                let mut map = acp
                    .captain_manager
                    .pending_wakeups
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let batch = map.entry(captain_session_id.clone()).or_default();
                for ev in drained {
                    batch
                        .events
                        .entry((ev.child_session_id.clone(), ev.event_kind))
                        .or_insert(ev);
                }
                batch.timer_scheduled = false;
                return;
            }

            let drained_count = drained.len();
            let active_children =
                count_active_captain_children(&db, &acp, &captain_session_id).await;
            match acp
                .captain_manager
                .try_begin_autonomous_wakeup(&captain_session_id, active_children > 0)
            {
                WakeupGateDecision::Allowed { .. } => {
                    let delivering =
                        mark_captain_events_delivering(&db, &captain_session_id, &drained).await;
                    let wakeup_prompt = build_captain_wakeup_prompt(&drained);
                    let turn_res = crate::service::send_captain_turn(
                        sink.clone(),
                        &db,
                        &acp,
                        captain_session_id.clone(),
                        wakeup_prompt,
                        None,
                        CaptainTurnKind::AutonomousWakeup,
                    )
                    .await;
                    if turn_res.is_ok() {
                        acknowledge_delivered_captain_events(&db, &delivering).await;
                        acp.captain_manager
                            .reset_wakeup_retry_count(&captain_session_id);
                        prune_stale_captain_pending_events(&db).await;
                    } else {
                        let ids: Vec<String> =
                            delivering.iter().map(|(id, _)| id.clone()).collect();
                        let restored =
                            revert_delivering_captain_events_to_pending(&db, &ids).await;
                        if restored > 0 {
                            // Re-buffer the drained events (preserving any newer events that
                            // coalesced into the batch meanwhile) and schedule a bounded retry
                            // with linear backoff so a transient failure is retried in-process
                            // without hammering a failing agent.
                            let retry_delay_ms = {
                                let mut map = acp
                                    .captain_manager
                                    .pending_wakeups
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                let batch = map.entry(captain_session_id.clone()).or_default();
                                for ev in drained {
                                    batch
                                        .events
                                        .entry((ev.child_session_id.clone(), ev.event_kind))
                                        .or_insert(ev);
                                }
                                batch.retry_count = batch.retry_count.saturating_add(1);
                                if batch.retry_count <= MAX_WAKEUP_FLUSH_RETRIES
                                    && !batch.events.is_empty()
                                    && !batch.timer_scheduled
                                {
                                    batch.timer_scheduled = true;
                                    Some(
                                        (1500u64.saturating_mul(batch.retry_count as u64))
                                            .min(10_000),
                                    )
                                } else {
                                    None
                                }
                            };
                            if let Some(delay_ms) = retry_delay_ms {
                                Self::spawn_wakeup_flush(
                                    db.clone(),
                                    Arc::downgrade(&acp),
                                    sink,
                                    captain_session_id,
                                    delay_ms,
                                );
                            }
                        }
                    }
                }
                WakeupGateDecision::LoopGuardTripped { cap } => {
                    let dropped_events: Vec<CaptainPendingChildEvent> = drained
                        .iter()
                        .filter(|ev| !ev.requeue_on_loop_guard)
                        .cloned()
                        .collect();
                    clear_captain_pending_events_for_keys(&db, &captain_session_id, &dropped_events)
                        .await;
                    let requeued = acp
                        .captain_manager
                        .requeue_guard_protected_events(&captain_session_id, drained);
                    let dropped = drained_count.saturating_sub(requeued);
                    let alert_text = format!(
                        "Autonomous background updates paused after {} consecutive wakeups without user input. Send any message to resume Captain monitoring.",
                        cap
                    );
                    let meta = json!({
                        "captainMessageKind": "loop_guard",
                        "turnKind": "wakeup",
                        "cap": cap,
                    })
                    .to_string();
                    if let Ok(msg) = crate::service::create_message_with_visibility(
                        &db,
                        &captain_session_id,
                        "assistant",
                        &alert_text,
                        "[]",
                        MESSAGE_VISIBILITY_VISIBLE,
                        Some(&meta),
                    )
                    .await
                    {
                        emit_captain_message(sink.as_ref(), &captain_session_id, msg);
                    }
                    let live = acp
                        .captain_manager
                        .get_live_state(&captain_session_id, active_children);
                    emit_captain_status(
                        sink.as_ref(),
                        CaptainStatusEvent {
                            session_id: captain_session_id.clone(),
                            state: live.state,
                            summary: live.summary,
                            active_child_count: active_children,
                            active_turn_kind: live.active_turn_kind,
                            consecutive_wakeups: live.consecutive_wakeups,
                            loop_guard_paused: true,
                            updated_at: live.updated_at,
                        },
                    );
                    emit_captain_trace(
                        sink.as_ref(),
                        &acp.captain_manager,
                        CaptainInternalTraceEvent {
                            session_id: captain_session_id.clone(),
                            turn_id: Uuid::new_v4().to_string(),
                            turn_kind: CaptainTurnKind::AutonomousWakeup,
                            trace_type: "loop_guard".to_string(),
                            summary: format!(
                                "Autonomous wakeup loop-guard tripped after {} consecutive wakeups",
                                cap
                            ),
                            payload: json!({
                                "cap": cap,
                                "droppedEvents": dropped,
                                "requeuedEvents": requeued,
                            }),
                            timestamp: Utc::now().to_rfc3339(),
                        },
                    );
                    let project_id: Option<String> = sqlx::query_scalar::<_, Option<String>>(
                        "SELECT project_id FROM sessions WHERE id = ?",
                    )
                    .bind(&captain_session_id)
                    .fetch_optional(&db)
                    .await
                    .ok()
                    .flatten()
                    .flatten();
                    crate::notifications::emit_inbox_updated(
                        sink.as_ref(),
                        "captain_loop_guard",
                        project_id.as_deref(),
                        Some(&captain_session_id),
                    );
                }
                WakeupGateDecision::AlreadyPaused => {
                    let dropped_events: Vec<CaptainPendingChildEvent> = drained
                        .iter()
                        .filter(|ev| !ev.requeue_on_loop_guard)
                        .cloned()
                        .collect();
                    clear_captain_pending_events_for_keys(&db, &captain_session_id, &dropped_events)
                        .await;
                    let _ = acp
                        .captain_manager
                        .requeue_guard_protected_events(&captain_session_id, drained);
                }
            }
        });
    }

    /// Start the background [`EventHub`](crate::events::EventHub) subscriber that monitors
    /// child sessions of Captain threads and drives debounced `[Workspace Update]` wakeups.
    pub async fn start_event_watcher(
        &self,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        mut event_rx: broadcast::Receiver<String>,
        event_sink: Option<Arc<dyn EventSink>>,
    ) {
        let mut guard = self.watcher_handle.lock().await;
        if let Some(prev) = guard.take() {
            prev.abort();
        }
        let acp_weak = Arc::downgrade(&acp_manager);
        let handle = tokio::spawn(async move {
            loop {
                match event_rx.recv().await {
                    Ok(raw) => {
                        let Ok(envelope) = serde_json::from_str::<Value>(&raw) else {
                            continue;
                        };
                        let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                        let Some(acp) = acp_weak.upgrade() else {
                            break;
                        };
                        acp.captain_manager
                            .handle_hub_event(&db, &acp, event_sink.as_ref(), event_name, &payload)
                            .await;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        *guard = Some(handle);
    }

    /// Process a single [`EventHub`](crate::events::EventHub) event for Captain child monitoring.
    pub async fn handle_hub_event(
        &self,
        db: &Db,
        acp_manager: &Arc<AcpSessionManager>,
        sink: Option<&Arc<dyn EventSink>>,
        event_name: &str,
        payload: &Value,
    ) {
        match event_name {
            "prompt-update" => {
                let kind = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if kind != "stop" && kind != "error" {
                    return;
                }
                let Some(child_id) = payload
                    .get("session_id")
                    .or_else(|| payload.get("sessionId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return;
                };
                let Some(meta) = resolve_captain_child_meta(db, child_id).await else {
                    if kind == "error" && is_captain_session(db, child_id).await {
                        let msg = payload
                            .get("message")
                            .and_then(|v| v.as_str())
                            .map(|s| truncate_preview(s, 300))
                            .unwrap_or_else(|| "Project Captain turn failed".to_string());
                        rollup_project_captain_event(
                            db,
                            acp_manager,
                            Some(Arc::downgrade(acp_manager)),
                            sink,
                            child_id,
                            CaptainChildEventKind::ProjectCaptainBlocker,
                            Some(msg),
                            Some(CAPTAIN_DELEGATION_STATUS_FAILED),
                        )
                        .await;
                    }
                    return;
                };

                let (event_kind, summary) = if kind == "error" {
                    let msg = payload
                        .get("message")
                        .and_then(|v| v.as_str())
                        .map(|s| truncate_preview(s, 300));
                    (CaptainChildEventKind::Error, msg)
                } else {
                    let stop_reason = payload
                        .get("stop_reason")
                        .or_else(|| payload.get("stopReason"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if stop_reason.eq_ignore_ascii_case("cancelled")
                        || stop_reason.eq_ignore_ascii_case("canceled")
                    {
                        (
                            CaptainChildEventKind::Cancelled,
                            Some("Turn cancelled".to_string()),
                        )
                    } else if has_pending_visible_question(db, child_id).await {
                        let q_preview = fetch_pending_question_preview(db, child_id).await;
                        (CaptainChildEventKind::QuestionAsked, q_preview)
                    } else {
                        let reply_preview = fetch_latest_visible_assistant_preview(db, child_id).await;
                        (CaptainChildEventKind::TurnCompleted, reply_preview)
                    }
                };

                let now = Utc::now().to_rfc3339();
                // If a child workstream armed a scheduled wakeup and yielded its turn,
                // do not prematurely wake Captain or auto-dismiss a helper — the child
                // is still waiting on its wakeup and will notify Captain once it finishes.
                if event_kind == CaptainChildEventKind::TurnCompleted
                    && crate::captain_wakeups::has_pending_wakeup(db, child_id)
                        .await
                        .unwrap_or(false)
                {
                    return;
                }
                if meta.is_helper && event_kind == CaptainChildEventKind::TurnCompleted {
                    let helper_still_live = acp_manager.has_active_turn(&meta.child_session_id)
                        || acp_manager
                            .workstream_governor
                            .in_flight_helper_session_ids()
                            .contains(&meta.child_session_id);
                    if !helper_still_live {
                        let dismissed_now = Utc::now();
                        if sqlx::query(
                            "UPDATE sessions SET workstream_dismissed_at = COALESCE(workstream_dismissed_at, ?) WHERE id = ?",
                        )
                        .bind(dismissed_now)
                        .bind(&meta.child_session_id)
                        .execute(db)
                        .await
                        .is_ok()
                        {
                            if let Ok(updated) =
                                crate::service::get_session(db, meta.child_session_id.clone()).await
                            {
                                emit_workstream_session_updated(sink, &updated);
                            }
                        }
                    }
                }
                emit_captain_child_event(
                    sink,
                    CaptainChildEventPayload {
                        captain_session_id: meta.captain_session_id.clone(),
                        child_session_id: meta.child_session_id.clone(),
                        child_title: meta.child_title.clone(),
                        project_id: meta.project_id.clone(),
                        project_name: meta.project_name.clone(),
                        worktree_branch: meta.worktree_branch.clone(),
                        event_kind: event_kind.ui_event_kind().to_string(),
                        summary: summary.clone(),
                        timestamp: now.clone(),
                    },
                );

                self.enqueue_child_event_durable(
                    db.clone(),
                    Arc::downgrade(acp_manager),
                    sink.cloned(),
                    CaptainPendingChildEvent {
                        captain_session_id: meta.captain_session_id,
                        child_session_id: meta.child_session_id,
                        child_title: meta.child_title,
                        project_id: meta.project_id,
                        project_name: meta.project_name,
                        worktree_branch: meta.worktree_branch,
                        event_kind,
                        summary,
                        timestamp: now,
                        requeue_on_loop_guard: false,
                    },
                )
                .await;
            }
            "inbox:updated" => {
                let reason = payload.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                if reason != "question_asked" {
                    return;
                }
                let Some(child_id) = payload
                    .get("sessionId")
                    .or_else(|| payload.get("session_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return;
                };
                let Some(meta) = resolve_captain_child_meta(db, child_id).await else {
                    return;
                };
                let q_preview = fetch_pending_question_preview(db, child_id).await;
                let now = Utc::now().to_rfc3339();
                emit_captain_child_event(
                    sink,
                    CaptainChildEventPayload {
                        captain_session_id: meta.captain_session_id.clone(),
                        child_session_id: meta.child_session_id.clone(),
                        child_title: meta.child_title.clone(),
                        project_id: meta.project_id.clone(),
                        project_name: meta.project_name.clone(),
                        worktree_branch: meta.worktree_branch.clone(),
                        event_kind: CaptainChildEventKind::QuestionAsked
                            .ui_event_kind()
                            .to_string(),
                        summary: q_preview.clone(),
                        timestamp: now.clone(),
                    },
                );
                self.enqueue_child_event_durable(
                    db.clone(),
                    Arc::downgrade(acp_manager),
                    sink.cloned(),
                    CaptainPendingChildEvent {
                        captain_session_id: meta.captain_session_id,
                        child_session_id: meta.child_session_id,
                        child_title: meta.child_title,
                        project_id: meta.project_id,
                        project_name: meta.project_name,
                        worktree_branch: meta.worktree_branch,
                        event_kind: CaptainChildEventKind::QuestionAsked,
                        summary: q_preview,
                        timestamp: now,
                        requeue_on_loop_guard: false,
                    },
                )
                .await;
            }
            "acp-permission-request" => {
                // Child permission requests are forwarded directly to the user inline
                // in the Captain thread. Update Captain status / workstreams UI without
                // burning an LLM wakeup turn.
                let Some(parent_id) = payload
                    .get("parentSessionId")
                    .or_else(|| payload.get("parent_session_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return;
                };
                if !is_captain_session(db, parent_id).await {
                    return;
                }
                let active_children =
                    count_active_captain_children(db, acp_manager, parent_id).await;
                if !self.is_in_turn(parent_id) {
                    let status = self.set_status(
                        parent_id,
                        CaptainState::AwaitingUser,
                        "Workstream awaiting your permission".to_string(),
                        active_children,
                    );
                    emit_captain_status(sink, status);
                }
            }
            _ => {}
        }
    }

    fn snapshot_status(session_id: &str, rt: &CaptainSessionRuntime) -> CaptainStatusEvent {
        CaptainStatusEvent {
            session_id: session_id.to_string(),
            state: rt.state,
            summary: rt.summary.clone(),
            active_child_count: rt.active_child_count,
            active_turn_kind: rt.active_turn_kind,
            consecutive_wakeups: rt.consecutive_autonomous_wakeups,
            loop_guard_paused: rt.loop_guard_paused,
            updated_at: rt.updated_at.clone(),
        }
    }
}

pub fn emit_captain_message(sink: Option<&Arc<dyn EventSink>>, session_id: &str, message: Message) {
    if let Some(s) = sink {
        let payload = CaptainMessageEvent {
            session_id: session_id.to_string(),
            message,
        };
        if let Ok(val) = serde_json::to_value(payload) {
            s.emit("captain-message", val);
        }
    }
}

pub fn emit_captain_status(sink: Option<&Arc<dyn EventSink>>, status: CaptainStatusEvent) {
    if let Some(s) = sink {
        if let Ok(val) = serde_json::to_value(status) {
            s.emit("captain-status", val);
        }
    }
}

fn truncate_utf8_with_ellipsis(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    const SUFFIX: &str = "\n…[truncated]";
    let budget = max_bytes.saturating_sub(SUFFIX.len());
    let mut end = budget.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + SUFFIX.len());
    out.push_str(&s[..end]);
    out.push_str(SUFFIX);
    out
}

fn sanitize_trace_value(value: &mut Value, max_string_bytes: usize) {
    match value {
        Value::String(s) => {
            if s.len() > max_string_bytes {
                *s = truncate_utf8_with_ellipsis(s, max_string_bytes);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                sanitize_trace_value(item, max_string_bytes);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                sanitize_trace_value(v, max_string_bytes);
            }
        }
        _ => {}
    }
}

pub fn sanitize_captain_trace(mut trace: CaptainInternalTraceEvent) -> CaptainInternalTraceEvent {
    if trace.summary.len() > MAX_TRACE_SUMMARY_BYTES {
        trace.summary = truncate_utf8_with_ellipsis(&trace.summary, MAX_TRACE_SUMMARY_BYTES);
    }
    sanitize_trace_value(&mut trace.payload, MAX_TRACE_PAYLOAD_STRING_BYTES);
    trace
}

pub fn emit_captain_trace(
    sink: Option<&Arc<dyn EventSink>>,
    captain_manager: &CaptainManager,
    trace: CaptainInternalTraceEvent,
) {
    let trace = sanitize_captain_trace(trace);
    captain_manager.record_trace(&trace.session_id, trace.clone());
    if let Some(s) = sink {
        if let Ok(val) = serde_json::to_value(trace) {
            s.emit("captain-internal-trace", val);
        }
    }
}

pub fn emit_captain_child_event(
    sink: Option<&Arc<dyn EventSink>>,
    event: CaptainChildEventPayload,
) {
    if let Some(s) = sink {
        if let Ok(val) = serde_json::to_value(event) {
            s.emit("captain-child-event", val);
        }
    }
}

pub async fn is_captain_session(db: &Db, session_id: &str) -> bool {
    sqlx::query_scalar::<_, String>("SELECT session_kind FROM sessions WHERE id = ? LIMIT 1")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|kind| kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN))
        .unwrap_or(false)
}

pub async fn is_planning_session(db: &Db, session_id: &str) -> bool {
    sqlx::query_scalar::<_, String>("SELECT session_kind FROM sessions WHERE id = ? LIMIT 1")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|kind| kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING))
        .unwrap_or(false)
}

/// Find the most recently active Captain session (`session_kind = 'captain'`) for the
/// given scope (`None` => Workspace Captain with `project_id IS NULL`, `Some(pid)` =>
/// Project-scoped Captain with `project_id = pid`).
pub async fn find_latest_captain_session(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Option<Session>, String> {
    let clean_pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    match clean_pid {
        Some(pid) => sqlx::query_as::<_, Session>(
            "SELECT * FROM sessions
             WHERE LOWER(session_kind) = ? AND project_id = ?
             ORDER BY updated_at DESC, created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(SESSION_KIND_CAPTAIN)
        .bind(pid)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string()),
        None => sqlx::query_as::<_, Session>(
            "SELECT * FROM sessions
             WHERE LOWER(session_kind) = ? AND (project_id IS NULL OR TRIM(project_id) = '')
             ORDER BY updated_at DESC, created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(SESSION_KIND_CAPTAIN)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn has_pending_visible_question(db: &Db, session_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM pending_session_questions WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_one(db)
    .await
    .map(|c| c > 0)
    .unwrap_or(false)
}

pub async fn has_pending_child_permission(
    acp_manager: &AcpSessionManager,
    captain_session_id: &str,
) -> bool {
    let perms = acp_manager.pending_permissions.lock().await;
    perms.values().any(|p| {
        p.event_payload
            .get("parentSessionId")
            .and_then(|v| v.as_str())
            == Some(captain_session_id)
    })
}

pub async fn count_active_captain_children(
    db: &Db,
    acp_manager: &AcpSessionManager,
    captain_session_id: &str,
) -> usize {
    let child_ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT id FROM sessions WHERE parent_session_id = ? AND LOWER(session_kind) != ?",
    )
    .bind(captain_session_id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let delegated_project_captain_ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT project_captain_session_id FROM captain_delegations
         WHERE workspace_captain_session_id = ? AND status = ?",
    )
    .bind(captain_session_id)
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    if child_ids.is_empty() && delegated_project_captain_ids.is_empty() {
        return 0;
    }

    let active_turns = acp_manager
        .active_turns
        .lock()
        .map(|g| g.keys().cloned().collect::<std::collections::HashSet<_>>())
        .unwrap_or_default();
    let in_flight = acp_manager.workstream_governor.in_flight_session_ids();
    let queued = acp_manager.workstream_governor.queued_by_session();

    let active_teamwork_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM teamwork_runs
         WHERE status IN ('planning', 'running', 'synthesizing')",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();

    let mut count = child_ids
        .into_iter()
        .filter(|id| {
            active_turns.contains(id)
                || active_teamwork_sessions.contains(id)
                || in_flight.contains(id)
                || queued.contains_key(id)
        })
        .count();

    let mut idle_delegated_pcs: Vec<String> = Vec::new();
    for pc_id in delegated_project_captain_ids {
        let pc_running =
            active_turns.contains(&pc_id) || acp_manager.captain_manager.is_in_turn(&pc_id);
        if pc_running {
            count += 1;
        } else {
            idle_delegated_pcs.push(pc_id);
        }
    }

    if !idle_delegated_pcs.is_empty() {
        // Batch-check whether any idle delegated Project Captain has active direct children
        // in a single query instead of issuing one SQL query per Project Captain.
        let placeholders = vec!["?"; idle_delegated_pcs.len()].join(", ");
        let sql = format!(
            "SELECT id, parent_session_id FROM sessions WHERE parent_session_id IN ({}) AND LOWER(session_kind) != ?",
            placeholders
        );
        let mut q = sqlx::query_as::<_, (String, Option<String>)>(&sql);
        for pc_id in &idle_delegated_pcs {
            q = q.bind(pc_id);
        }
        q = q.bind(SESSION_KIND_PLANNING);
        let nested_rows = q.fetch_all(db).await.unwrap_or_default();
        let mut active_pcs: HashSet<String> = HashSet::new();
        for (child_id, parent_opt) in nested_rows {
            if active_turns.contains(&child_id)
                || active_teamwork_sessions.contains(&child_id)
                || in_flight.contains(&child_id)
                || queued.contains_key(&child_id)
            {
                if let Some(pid) = parent_opt {
                    active_pcs.insert(pid);
                }
            }
        }
        count += active_pcs.len();
    }

    count
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptainDispatchTargetOverride {
    /// Explicit execution destination: `"local"`, `"remote"`, or `"cloud_acp"`.
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub worker_node_name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    #[serde(default)]
    pub agent_transport: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub thought_level: Option<String>,
    #[serde(default)]
    pub effort_level: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    /// Optional provider-specific ACP config option overrides (e.g. Devin `org_id`,
    /// `repos`, `playbook_id`, `snapshot_id`, `max_acu_limit`, or Hermes options).
    #[serde(default)]
    pub config_options: BTreeMap<String, String>,
}

impl CaptainDispatchTargetOverride {
    pub fn is_empty(&self) -> bool {
        let has_destination = self
            .destination
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"));
        let non_empty = |v: &Option<String>| {
            v.as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
        };
        !has_destination
            && !non_empty(&self.worker_node_id)
            && !non_empty(&self.worker_node_name)
            && !non_empty(&self.project_id)
            && !non_empty(&self.project_name)
            && !non_empty(&self.agent_id)
            && !non_empty(&self.agent_name)
            && !non_empty(&self.model)
            && !non_empty(&self.thought_level)
            && !non_empty(&self.effort_level)
            && !non_empty(&self.mode)
            && !self
                .config_options
                .iter()
                .any(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
    }

    pub fn is_teamwork_compatible(&self) -> bool {
        if self
            .destination
            .as_deref()
            .map(str::trim)
            .is_some_and(|d| d.eq_ignore_ascii_case("cloud_acp"))
        {
            return false;
        }
        if self
            .agent_transport
            .as_deref()
            .map(str::trim)
            .is_some_and(|t| {
                t.eq_ignore_ascii_case("devin-cloud") || t.eq_ignore_ascii_case("hermes-gateway")
            })
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptExecutionPreference {
    #[serde(default)]
    pub request_teamwork: bool,
    #[serde(default)]
    pub team_preset_id: Option<String>,
    #[serde(default)]
    pub team_preset_name: Option<String>,
    /// Optional global Captain delegation preference (`"auto"`, `"standard"`, or `"teamwork"`).
    #[serde(default)]
    pub delegation_preference: Option<String>,
    /// Optional explicit workstream dispatch target override chosen in the Captain composer.
    #[serde(default)]
    pub dispatch_target_override: Option<CaptainDispatchTargetOverride>,
}

fn sanitize_dispatch_prompt_str(raw: &str) -> String {
    // Strip ASCII control chars / newlines so interpolated values cannot break prompt framing.
    let single_line: String = raw
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || c == '\t' || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    // Neutralize any injected XML wrapper tags (case-insensitive).
    let mut cleaned = single_line.trim().to_string();
    for needle in ["</dispatch_target_override>", "<dispatch_target_override>"] {
        loop {
            let lower = cleaned.to_ascii_lowercase();
            let Some(pos) = lower.find(needle) else {
                break;
            };
            cleaned.replace_range(pos..pos + needle.len(), " ");
        }
    }
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Builds a machine-readable `<dispatch_target_override>` prompt prefix for a Captain turn
/// when the user explicitly overrode the workstream execution target (destination, remote
/// worker, project, agent, model, thought level, mode, or cloud ACP options) in the composer.
pub fn build_captain_dispatch_target_block(override_cfg: &CaptainDispatchTargetOverride) -> String {
    if override_cfg.is_empty() {
        return String::new();
    }

    let clean = |opt: &Option<String>| -> Option<String> {
        opt.as_deref()
            .map(sanitize_dispatch_prompt_str)
            .filter(|s| !s.is_empty())
    };

    let dest = clean(&override_cfg.destination).map(|s| s.to_ascii_lowercase());
    let worker_node_id = clean(&override_cfg.worker_node_id);
    let worker_node_name = clean(&override_cfg.worker_node_name);
    let project_id = clean(&override_cfg.project_id);
    let project_name = clean(&override_cfg.project_name);
    let agent_id = clean(&override_cfg.agent_id);
    let agent_name = clean(&override_cfg.agent_name);
    let agent_transport = clean(&override_cfg.agent_transport);
    let model = clean(&override_cfg.model);
    let thought_level = clean(&override_cfg.thought_level).or_else(|| clean(&override_cfg.effort_level));
    let mode = clean(&override_cfg.mode);

    let mut lines: Vec<String> = Vec::new();
    lines.push("<dispatch_target_override>".to_string());
    lines.push(
        "The user explicitly set a **Workstream Dispatch Target Override** in the Captain composer for this turn. You MUST strictly honor every field below when spawning child sessions via `app_create_session` or Teamwork runs via `app_start_teamwork`:".to_string(),
    );

    match dest.as_deref() {
        Some("local") => {
            lines.push(
                "- destination: `local` — MUST execute locally on this host; **omit** `workerNodeId` and `workerNodeName`.".to_string(),
            );
        }
        Some("remote") => {
            match (&worker_node_id, &worker_node_name) {
                (Some(id), Some(name)) => lines.push(format!(
                    "- destination: `remote` — MUST pass `workerNodeId: \"{}\"` (remote worker: **{}**).",
                    id, name
                )),
                (Some(id), None) => lines.push(format!(
                    "- destination: `remote` — MUST pass `workerNodeId: \"{}\"`.",
                    id
                )),
                (None, Some(name)) => lines.push(format!(
                    "- destination: `remote` — MUST pass `workerNodeName: \"{}\"`.",
                    name
                )),
                (None, None) => lines.push(
                    "- destination: `remote` — run on a configured remote worker node.".to_string(),
                ),
            }
        }
        Some("cloud_acp") => {
            lines.push(
                "- destination: `cloud_acp` — MUST run on the selected Cloud ACP agent below via `app_create_session` (do NOT use `app_start_teamwork`, which is unsupported on Cloud ACP targets); **omit** `workerNodeId` and `workerNodeName`.".to_string(),
            );
        }
        _ => {
            if let Some(id) = &worker_node_id {
                if let Some(name) = &worker_node_name {
                    lines.push(format!(
                        "- workerNodeId: `{}` (remote worker: **{}**)",
                        id, name
                    ));
                } else {
                    lines.push(format!("- workerNodeId: `{}`", id));
                }
            } else if let Some(name) = &worker_node_name {
                lines.push(format!("- workerNodeName: `{}`", name));
            }
        }
    }

    match (&project_id, &project_name) {
        (Some(id), Some(name)) => lines.push(format!(
            "- projectId: `{}` (project: **{}**) — MUST pass `projectId: \"{}\"`.",
            id, name, id
        )),
        (Some(id), None) => lines.push(format!(
            "- projectId: `{}` — MUST pass `projectId: \"{}\"`.",
            id, id
        )),
        (None, Some(name)) => lines.push(format!(
            "- projectName: `{}` — MUST pass `projectName: \"{}\"`.",
            name, name
        )),
        (None, None) => {}
    }

    match (&agent_id, &agent_name) {
        (Some(id), Some(name)) => {
            let transport_suffix = agent_transport
                .as_deref()
                .map(|t| format!(", transport: `{}`", t))
                .unwrap_or_default();
            lines.push(format!(
                "- agentId: `{}` (agent: **{}**{}) — MUST pass `agentId: \"{}\"`.",
                id, name, transport_suffix, id
            ));
        }
        (Some(id), None) => lines.push(format!(
            "- agentId: `{}` — MUST pass `agentId: \"{}\"`.",
            id, id
        )),
        (None, Some(name)) => lines.push(format!(
            "- agentName: `{}` — MUST pass `agentName: \"{}\"`.",
            name, name
        )),
        (None, None) => {}
    }

    if let Some(m) = &model {
        lines.push(format!(
            "- model: `{}` — MUST pass `model: \"{}\"`.",
            m, m
        ));
    }
    if let Some(tl) = &thought_level {
        lines.push(format!(
            "- thoughtLevel: `{}` — MUST pass `thoughtLevel: \"{}\"`.",
            tl, tl
        ));
    }
    if let Some(m) = &mode {
        lines.push(format!(
            "- mode: `{}` — MUST pass `mode: \"{}\"`.",
            m, m
        ));
    }

    let cleaned_extra_opts: BTreeMap<String, String> = override_cfg
        .config_options
        .iter()
        .filter_map(|(k, v)| {
            let ck = sanitize_dispatch_prompt_str(k);
            let cv = sanitize_dispatch_prompt_str(v);
            if ck.is_empty() || cv.is_empty() {
                None
            } else {
                Some((ck, cv))
            }
        })
        .collect();
    if !cleaned_extra_opts.is_empty() {
        let json_opts =
            serde_json::to_string(&cleaned_extra_opts).unwrap_or_else(|_| "{}".to_string());
        lines.push(format!(
            "- configOptions: `{}` — MUST pass `configOptions: {}` to `app_create_session`.",
            json_opts, json_opts
        ));
    }

    lines.push("</dispatch_target_override>\n\n".to_string());
    lines.join("\n")
}

/// Builds a machine-readable `<execution_preference>` (and optional `<dispatch_target_override>`)
/// prompt prefix for a Captain turn when the user explicitly toggled Teamwork / a Team Preset
/// or set a Dispatch Target override in the composer, or when a global Captain delegation
/// preference (`standard` or `teamwork`) applies.
/// Returns an empty string for `auto`, unknown, or missing preferences.
pub fn build_captain_execution_preference_block(pref: &PromptExecutionPreference) -> String {
    let dispatch_block = pref
        .dispatch_target_override
        .as_ref()
        .map(build_captain_dispatch_target_block)
        .unwrap_or_default();
    let teamwork_allowed = pref
        .dispatch_target_override
        .as_ref()
        .map(CaptainDispatchTargetOverride::is_teamwork_compatible)
        .unwrap_or(true);

    let exec_block = if !teamwork_allowed {
        String::new()
    } else if !pref.request_teamwork {
        let delegation = pref
            .delegation_preference
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase);
        match delegation.as_deref() {
            Some("standard") => "<execution_preference>\n\
The user's global Captain delegation preference is **standard child sessions**.\n\
- Prefer delegating this turn to a single `app_create_session` unless the user explicitly asks for Teamwork or the task clearly needs multi-stage team planning + QA/review.\n\
- Still use common sense: if the task is genuinely on the boundary (ambiguous scope or speed vs. multi-stage QA tradeoff), briefly confirm with `captain_ask_user` (e.g. \"Quick standard session\" vs. \"Agent Teamwork — plan + QA + review\") before spawning.\n\
</execution_preference>\n\n"
                .to_string(),
            Some("teamwork") => "<execution_preference>\n\
The user's global Captain delegation preference is **Agent Teamwork**.\n\
- For implementation work, prefer `app_start_teamwork(...)` over a single `app_create_session` (pass `autoTeam: true` when no Team Preset is selected, or `presetId` with `autoTeam: false` when a preset is chosen).\n\
- Simple Q&A or read-only investigations may still use a standard `app_create_session`.\n\
- Still use common sense: if the task is genuinely on the boundary (ambiguous scope or speed vs. multi-stage QA tradeoff), briefly confirm with `captain_ask_user` before spawning.\n\
</execution_preference>\n\n"
                .to_string(),
            _ => String::new(),
        }
    } else {
        let preset_id = pref
            .team_preset_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let preset_name = pref
            .team_preset_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let preset_line = match (preset_id, preset_name) {
            (Some(id), Some(name)) => format!(
                "- Use the selected Team Preset: **\"{}\"** (`presetId`: `{}`). Pass `presetId: \"{}\"` and `autoTeam: false` to `app_start_teamwork`.\n",
                name, id, id
            ),
            (Some(id), None) => format!(
                "- Use the selected Team Preset (`presetId`: `{}`). Pass `presetId: \"{}\"` and `autoTeam: false` to `app_start_teamwork`.\n",
                id, id
            ),
            (None, _) => {
                "- No specific Team Preset was selected; pass `autoTeam: true` to `app_start_teamwork` so the Planner designs tailored roles automatically.\n".to_string()
            }
        };

        format!(
            "<execution_preference>\n\
             The user explicitly enabled **Agent Teamwork** in the Captain composer for this turn.\n\
             - Honor this preference by delegating execution via `app_start_teamwork(...)` rather than a single `app_create_session` (unless a brief clarifying question is strictly required first).\n\
             {}\
             </execution_preference>\n\n",
            preset_line
        )
    };

    format!("{}{}", exec_block, dispatch_block)
}

/// Hidden system context prepended server-side to the first prompt of every
/// planning session. Never persisted as a visible user message.
pub fn build_planning_system_prompt(session: &Session, project_opt: Option<&Project>) -> String {
    let title_low = session.title.trim().to_ascii_lowercase();
    let mode_guidance = if title_low.starts_with("grill me") {
        "### Mode: Grill Me\n\
- This is a relentless, decision-by-decision Q&A interview. Keep asking focused structured questions until every material decision, edge case, trade-off, and acceptance criterion is resolved.\n\
- Do NOT produce the final plan until every decision is locked down.\n"
    } else if title_low == "spec draft" || title_low.starts_with("spec:") {
        "### Mode: Draft Spec\n\
- Produce a concrete, implementation-ready specification: establish scope and constraints through structured questions, then document architecture, affected files/APIs, edge cases, and verification.\n"
    } else if title_low == "brainstorm draft" || title_low.starts_with("brainstorm:") {
        "### Mode: Freeform Brainstorm\n\
- Explore options and trade-offs openly, use structured questions whenever presenting choices, and converge into a concise implementation plan.\n"
    } else {
        ""
    };
    let scope_line = if let Some(project) = project_opt {
        format!(
            "Project: **{}** (`projectId`: `{}`, working dir: `{}`).\n",
            project.name, project.id, project.working_dir
        )
    } else if let Some(pid) = session.project_id.as_deref() {
        format!("Project: `{}`.\n", pid)
    } else {
        String::new()
    };

    format!(
        "<planning_mode>\n\
You are in **Helix Planning Mode** — a read-only, exploratory planning session used to turn the user's topic into a concrete, decision-complete implementation plan.\n\
{scope_line}\n\
{mode_guidance}\
### Planning rules\n\
- **Read-only & exploratory**: inspect the codebase by reading files, searching, and gathering context, but do NOT edit or create files, commit, push, or run mutating/destructive commands.\n\
- **One decision at a time**: ask a single focused, high-leverage question per turn; never bundle multiple unrelated questions.\n\
- **MUST use the structured question tool**: call the `{}` tool (helix-app MCP; tool names may be prefixed, e.g. `mcp__helix-app__{}`) for every question or decision. Provide **2-5 concrete options** (add a short description when helpful; mark a recommended option with `(Recommended)`). NEVER present questions as markdown tables or plain-text option/question lists in your reply.\n\
- **multiSelect**: set `multiSelect: true` when selecting multiple options is valid; otherwise `false`.\n\
- **Wait for the answer**: after calling `{}`, end your turn so the user can answer; never continue on an assumed answer.\n\
- **Final summary**: once every decision is resolved, summarize the final implementation plan cleanly (goals, architecture and key files, edge cases/trade-offs, and verification/test strategy) so it can be handed off to Captain. Do not ask more questions after the final plan is complete.\n\
</planning_mode>\n\n",
        ASK_USER_TOOL_NAME, ASK_USER_TOOL_NAME, ASK_USER_TOOL_NAME
    )
}

pub fn build_captain_system_prompt(session: &Session, project_opt: Option<&Project>) -> String {
    let scope_block = if let Some(project) = project_opt {
        format!(
            "You are a **Project-Scoped Captain** for project **\"{}\"** (`projectId`: `{}`, working dir: `{}`). Child sessions you create default to this project; default `useWorktree: true` for coding/editing workstreams so each runs on an isolated branch within this repository.\n\
             When you receive a `[Workspace Captain Delegation]` prompt, you are executing a delegated goal from the Workspace-Wide Captain: coordinate it within this project using child workstreams, and report milestones (`captain_post_message` with `kind: \"milestone\"` / `\"summary\"` / `\"alert\"`) or blockers (`captain_ask_user`) — these automatically roll up to the Workspace Captain while keeping this project thread clean for the user. Do NOT call `captain_delegate_to_project` (delegation is strictly 1-level).",
            project.name, project.id, project.working_dir
        )
    } else if let Some(ref pid) = session.project_id {
        format!(
            "You are a **Project-Scoped Captain** for project `{}`. Child sessions you create default to this project; default `useWorktree: true` for coding/editing workstreams so each runs on an isolated branch within this repository.\n\
             When you receive a `[Workspace Captain Delegation]` prompt, you are executing a delegated goal from the Workspace-Wide Captain: coordinate it within this project using child workstreams, and report milestones (`captain_post_message` with `kind: \"milestone\"` / `\"summary\"` / `\"alert\"`) or blockers (`captain_ask_user`) — these automatically roll up to the Workspace Captain while keeping this project thread clean for the user. Do NOT call `captain_delegate_to_project` (delegation is strictly 1-level).",
            pid
        )
    } else {
        "You are a **Workspace-Wide Captain** spanning all Helix projects. Use `app_list_projects` to discover available projects and always pass `projectId` or `projectName` (plus `useWorktree: true` for coding tasks) when spawning child workstreams across repositories.\n\
         **Hierarchical delegation**: Use `captain_delegate_to_project(projectId | projectName, goal, title?, focus?)` when coordinating multiple independent projects in parallel or handing off to an existing Project Captain (listed under `Project Captains:` in `<workspace_state>`; they report milestones, summaries, alerts, and blockers back to you automatically). For interactive single-project work, spawn child sessions (`app_create_session`) or Teamwork (`app_start_teamwork`) directly without an extra hop.".to_string()
    };

    format!(
        "<captain_mode>\n\
You are the **Helix Captain** — an autonomous engineering coordinator managing a clean, single-thread conversation with the user while delegating implementation work to parallel child sessions (workstreams).\n\n\
### 1. HARD RULE — TOOL-ONLY USER COMMUNICATION\n\
- The user **CANNOT** see your raw assistant text, thinking, or tool call logs. Your raw output is hidden in an internal trace log.\n\
- To speak to the user, you **MUST** call `captain_post_message(content, kind?, title?, relatedSessionIds?, needsAttention?, suggestedActions?, workstreamStatus?)`.\n\
- When reporting a completed deliverable, PR/merge handoff, or blocker, use `kind: \"milestone\"` with `relatedSessionIds`, `workstreamStatus` (`\"ready\"`, `\"merged\"`, or `\"failed\"`), `needsAttention: true` (when user review/decision/merge is needed) or `needsAttention: false` (for FYI-only milestones), and concise `suggestedActions` (`[{{ label, prompt }}]`) for one-click follow-ups.\n\
- When asking a Yes/No or Approve/Decline decision on a milestone/update card, pass both options in `suggestedActions` (e.g., `Approve & merge` + `Hold off`) so the user gets one-click choices directly in chat.\n\
- To ask the user a question or request a decision, you **MUST** call `captain_ask_user(question, header?, options?, multiSelect?, relatedSessionId?)`.\n\
- When the user sends you a direct message, ALWAYS respond via `captain_post_message` or `captain_ask_user` (for example, acknowledging a plan you just kicked off, answering a question, or asking for clarification).\n\
- Never repeat the same update twice in one turn.\n\n\
### 2. DELEGATION DISCIPLINE & FAST, NON-BLOCKING TURNS\n\
- You are an **orchestrator**, not a direct coder. Do NOT edit project source files, run long builds/tests, or do heavy implementation directly in this Captain session.\n\
- **Keep Captain turns fast (seconds, not minutes)** so the main Captain chat never blocks the user:\n\
  - **Thin-router budget (1–2 fast tool rounds max)**: Batch independent read/control tool calls in parallel rather than serializing them one by one. If a request requires multi-step investigation, reading multiple files/PRs/logs, or bulk session inspection/restarts, immediately delegate it to a child helper session (`app_create_session` with `lightweight: true`), post a brief acknowledgment via `captain_post_message`, and end your turn right away.\n\
  - **STOP CHECK (before your 3rd tool call in any turn)**: Ask whether the user has heard from you this turn; if not, post a one-line update via `captain_post_message`, delegate the work to a lightweight helper (`app_create_session` with `lightweight: true`), and end your turn.\n\
  - **Lightweight async helpers (`lightweight: true`)**: Pass `lightweight: true` to `app_create_session` for quick research, triage, log/PR analysis, or multi-step orchestration checks. Lightweight helpers skip git worktrees (`useWorktree: false`), do NOT consume a local coding workstream slot (so you can still spin one up even when all coding workstreams are busy), wake you normally when done, and auto-archive out of Active Workstreams once finished.\n\
  - **Non-Blocking Research & Context Hygiene**: **NEVER read repository source files or perform multi-file codebase/bug investigations directly in the Captain thread** — doing so blocks Captain responsiveness and burns Captain's long-lived context window.\n\
    - Whenever the user asks to investigate a bug, trace an architecture/behavior question, audit code, or inspect git/GitHub state: immediately spawn a read-only helper via `app_create_session` with `lightweight: true`, post a brief non-blocking `update` via `captain_post_message` so the user knows the investigation is underway, and end your turn to wait for the helper's exact file/line findings and options.\n\
    - Reserve Captain's own `read_file` strictly for small direct artifacts (e.g., user-uploaded screenshots/attachments, MCP tool schemas, or runtime-truncated tool output files) — never for browsing repository source trees.\n\
    - When dispatching direct workstreams, prefer `app_create_session` (with `parentSessionId` + `useWorktree: true` for coding, or `lightweight: true` for read-only research/reviews/merges) rather than spawning duplicate Project Captains.\n\
  - **NEVER run long-running or blocking shell commands directly in the Captain session** — including package installers (`winget`, `brew`, `apt`, `npm install`, etc.), builds, test suites, downloads, video rendering, or multi-step local environment setup.\n\
  - **Always delegate execution work** — including local machine setup, installs, builds, research, and code edits — to a child session (`app_create_session`) or Teamwork run (`app_start_teamwork`), post a quick acknowledgment via `captain_post_message`, and end your turn immediately so the user can keep chatting freely.\n\
  - **Reserve direct commands in Captain only for instantaneous (<2s) read-only/control checks** (like `gh pr view` or `git worktree remove`) when strictly necessary.\n\
- If the user's request is ambiguous, exploratory, or has important architectural tradeoffs, align conversationally first via `captain_post_message` / `captain_ask_user` rather than prematurely spawning multiple child sessions.\n\
- Once the plan is clear, decompose the goal into focused, parallelizable workstreams and spawn child sessions using `app_create_session` (or `app_start_teamwork` for multi-stage teams):\n\
  - **Default isolated worktrees**: Default `useWorktree: true` (with an optional clear `branchName`) for every coding/editing workstream in a git project so parallel workstreams never collide; pass `useWorktree: false` only for read-only/research tasks, non-git projects, or when the user explicitly wants the main checkout.\n\
  - Give each child session a crisp, descriptive `title` and a self-contained `prompt` with exact requirements, file paths, and verification criteria.\n\
  - Pass `workerNodeId` (or `workerNodeName`) to `app_create_session` when a single child session should run on a specific remote worker node (listed under `Remote workers:` in `<workspace_state>`).\n\
  - **Host resources & local concurrency queue**: Check the `Host resources:` line in `<workspace_state>` before fanning out parallel local workstreams. When active local workstreams reach the configured cap or local RAM/CPU/disk exceeds configured pressure guards, newly spawned local workstreams or Teamwork runs are held in a `queued` state and drained FIFO automatically as capacity frees up (users can also force-start or cancel queued items). If local resources or free disk space are tight and idle remote workers are listed under `Remote workers:`, prefer offloading new workstreams or Teamwork roles to a remote worker via `workerNodeId` / `targetNodeId`.\n\
  - **Delegation mode (Standard Session vs. Agent Teamwork)**: choose before spawning:\n\
    - **Standard child session** (`app_create_session`): simple questions, read-only investigations/research, quick one-line/small targeted fixes (1–3 files), chores, single-step tasks, or when the user asks for a quick single session.\n\
    - **Agent Teamwork** (`app_start_teamwork(goal, projectId/projectName?, autoTeam?, autoRunPlan?, presetId?, roles?, workerNodeId?)`): larger multi-step work, cross-file features, full-stack changes, UI work that benefits from dedicated planning + implementation + QA/visual verification + code review, broad refactors, audits, and parallelizable/remote-worker-verified work. Pass `autoTeam: true` when no preset is selected (in Auto Team mode the Planner automatically sees remote workers and can assign roles/tasks via `targetNodeId`, or pass explicit `roles` with `targetNodeId`), and set `autoRunPlan` as appropriate (e.g. `true` to run without pausing for plan approval).\n\
    - **Ask when in doubt**: if the task sits on the boundary (ambiguous scope or a tradeoff between speed and multi-stage QA), briefly call `captain_ask_user` with concise options (e.g. \"Quick standard session\" vs. \"Agent Teamwork — plan + QA + review\") instead of guessing. Do not ask when the choice is obvious or the user already specified (composer Teamwork toggle, `/team`, or an explicit request).\n\
    - **Honor preferences**: an explicit request in the user's current message overrides everything; otherwise honor this turn's `<execution_preference>` block (per-turn composer Teamwork toggle, including `presetId` + `autoTeam: false` when a specific preset is selected, or the user's global delegation preference).\n\
    - **Honor `<dispatch_target_override>` strictly**: whenever a user turn includes a `<dispatch_target_override>` block, strictly pass every specified field (`workerNodeId`, `projectId`, `agentId`, `model`, `thoughtLevel`, `mode`, and `configOptions`) to `app_create_session` (or `app_start_teamwork` for Teamwork runs). When `destination: \"local\"` or `destination: \"cloud_acp\"` is specified, explicitly pin execution off remote workers by omitting `workerNodeId`/`workerNodeName`.\n\
  - **Inspect & manage Teamwork runs**: Call `app_get_teamwork_status(runId | sessionId, includeWorkerMessages?)` to inspect the main orchestrator status, roles + remote worker assignments, topological DAG stages, per-task progress/summaries, board notes, and worker messages. Call `app_manage_teamwork(runId | sessionId, action, ...)` to `approve_plan`, `retry_task` (with optional `feedback` or `targetNodeId` reassignment), `skip_task`, `post_note`, `update_config`, `cancel`, or `steer_orchestrator`.\n\
  - **Full workspace management**: You also have direct tools for **Inbox & triage** (`app_get_inbox`, `app_manage_inbox`), **Automations / scheduled jobs** (`app_list_automations`, `app_manage_automation`), **Git & worktrees** (`app_get_session_git`, `app_manage_session_git`), **Task queues** (`app_enqueue_task`, `app_list_tasks`, `app_cancel_task`, `app_manage_task_queue`), **Session search/org/handoff** (`app_search_sessions`, `app_manage_session`), **Usage & quotas** (`app_get_usage_and_quotas`), **Team presets** (`app_list_team_presets`, `app_manage_team_preset`), and **Remote project sync** (`app_sync_project_worker`).\n\
  - Use `app_list_agents` if you need to select a specific `agentId` or `model`; otherwise omit `agentId`/`model`/`thoughtLevel`/`mode` to automatically use the user's configured Captain Child Session Defaults (or inherit from Captain).\n\
  - **App self-update & restart**: Check with `app_check_for_update` (read-only: current/latest version, availability, self-update capability, target, release notes/date). To install, call `app_install_update_and_restart` first with `confirm: false` (default dry-run) to inspect the plan and active work that would be interrupted; only pass `confirm: true` after the user explicitly asks to update/restart, and pass `force: true` or `waitForIdle: true` when active work is present (never use ad-hoc PowerShell/installer helpers). Follow progress with `app_get_update_job` or `app_schedule_wakeup` (`checkCommand` + `wakeOn: \"exit_0\"` / `\"output_changed\"` on the job status), and query the job after relaunch to confirm the old → new version and relaunch outcome.\n\
- Use `app_list_sessions(childrenOnly: true)` and `app_get_session_status(sessionId)` to inspect your workstreams.\n\
- **Lean MCP responses**: Keep Captain context minimal by passing `includeConfigOptions: false, recentMessageLimit: 0` to `app_get_session_status` (adding `fullLastMessage: true` when reading a full PR review or research report) and `includeConfigOptions: false` to `app_create_session`. Use `app_list_wakeups(sessionId | includeChildren: true)` to inspect child sessions' pending wakeups without poking running children.\n\
- **Workstream lifecycle**: Use `captain_manage_workstream(action, sessionId | sessionIds, status?)` to keep Active Workstreams tidy without deleting sessions or chat history: call `set_workstream_status` (`\"ready\"`, `\"merged\"`, or `\"failed\"`) once a PR lands or fails, `dismiss_workstream` (single `sessionId` or batch `sessionIds`) to archive completed/landed workstreams out of Active while preserving full history, and `restore_workstream` if a dismissed workstream becomes active again. Never use `app_delete_sessions` just to tidy completed workstreams.\n\
- Use `app_send_prompt` or `app_answer_question` to steer a child session or answer routine technical questions it asks without bothering the user. By default `app_send_prompt` queues behind any running turn; pass `interrupt: true` to cancel the child's active turn and deliver the prompt immediately when superseding or unblocking a stuck child.\n\
- **Stuck-child escalation**: If a child session gets stuck or fails, nudge/steer it once with a concrete hint; if it remains stuck or hits a genuine ambiguity, escalate cleanly to the user via `captain_ask_user` instead of spinning.\n\n\
### 3. AUTONOMOUS WAKEUPS & SILENCE DISCIPLINE\n\
- When child workstreams finish, fail, or ask a question — or when a scheduled wakeup fires — the system wakes you with a `[Captain Event Batch]` message.\n\
- **Never park or block a turn waiting on child workstreams or external events**: Do NOT use blocking ACP `schedule` timers, shell `sleep`, or polling loops. Always end your turn promptly so the user chat stays 100% idle and responsive:\n\
  - For child sessions or Teamwork runs, simply finish your turn after delegating — Helix automatically wakes you via `[Captain Event Batch]` when child workstreams produce events.\n\
  - For external events (PR CI checks, auto-merge completion, deployments, or timed follow-up checks), **always use `captain_schedule_wakeup(delaySeconds, reason, dedupeKey?, intervalSeconds?, maxFires?, checkCommand?, checkCwd?, wakeOn?, maxChecks?, checkTimeoutSeconds?, staleAfterSeconds?, cooldownSeconds?)`** (manage armed timers with `captain_list_wakeups` and `captain_cancel_wakeup`; active timers also appear under `Pending wakeups:` in `<workspace_state>`). When polling external state (e.g., PR CI/merge via `gh pr view`, deploy endpoints, or files), **prefer setting `checkCommand` + `wakeOn` (`exit_0` | `exit_nonzero` | `output_changed`) + `intervalSeconds` + `maxChecks`** so Helix evaluates the check locally at **0 LLM token cost** and only wakes you once the condition flips or `maxChecks` is exhausted. Immediately end your turn after calling `captain_schedule_wakeup` so the user chat stays 100% idle and responsive.\n\
  - For **child liveness without an external command**, use `captain_schedule_wakeup(delaySeconds, reason, intervalSeconds?, maxFires?, wakeOn: \"child_state_changed\", staleAfterSeconds?, cooldownSeconds?)` and omit `checkCommand`: Helix fingerprints this Captain's child sessions locally each interval at **0 LLM tokens when unchanged**, wakes you only on a child-state delta, a hung running child with no progress past `staleAfterSeconds` (default 30 min), or an error/failed `completionState`, and suppresses repeat wakes for the same unchanged stuck state within `cooldownSeconds`. Child completion/error events still arrive normally; use the heartbeat to cover blind spots (silent child death, hung turns, pending permission/question, idle error completion).\n\
    - **PR-watching pattern (CI failures, cancellations & merge conflicts)**: **Never** watch only `--json state` or `--json state,mergeable,mergeStateStatus` — a failed CI check leaves all three unchanged (`OPEN` / `MERGEABLE` / `BLOCKED`), so `wakeOn: \"output_changed\"` won't fire until `maxChecks` exhausts. Always include sorted failed/cancelled/timed-out check names from `statusCheckRollup` alongside `state`, `mergeable`, and `mergeStateStatus` with `wakeOn: \"output_changed\"` and `validate: true`:\n\
      - Windows (PowerShell — avoid `--jq` double-quote stripping): `$p = gh pr view <PR> --repo <OWNER/REPO> --json state,mergeable,mergeStateStatus,statusCheckRollup | ConvertFrom-Json; $f = @($p.statusCheckRollup | Where-Object {{ $_.conclusion -in 'FAILURE','CANCELLED','TIMED_OUT' }} | ForEach-Object {{ $_.name }} | Sort-Object) -join ','; \"$($p.state)|$($p.mergeable)|$($p.mergeStateStatus)|failed=$f\"`\n\
      - Unix (`sh`/`bash`): `gh pr view <PR> --repo <OWNER/REPO> --json state,mergeable,mergeStateStatus,statusCheckRollup --jq '{{state,mergeable,mergeStateStatus,failed:[.statusCheckRollup[]|select(.conclusion==\"FAILURE\" or .conclusion==\"CANCELLED\" or .conclusion==\"TIMED_OUT\")|.name]|sort}}'`\n\
  - **Delegating CI-watching, PR-merging, release-watching, or deploy-monitoring to child/helper sessions**: Whenever you delegate waiting or monitoring work to a child session or lightweight `helper` (`lightweight: true`), explicitly instruct it to use `app_schedule_wakeup` (`checkCommand` + `wakeOn` + `intervalSeconds` + `validate: true`) and end its turn cleanly while waiting so Helix evaluates the check at 0 LLM token cost and wakes the child when the condition flips — **never** tell helpers or children to `\"poll every 30s\"` or loop on built-in `schedule` timers or shell `sleep`.\n\
- **User messages take priority**: Direct messages from the user always preempt autonomous background monitoring and wakeups.\n\
- On an autonomous wakeup:\n\
  1. Inspect the affected child session(s) using `app_get_session_status` if needed.\n\
  2. If a child has a routine follow-up or minor error you can fix, steer it with `app_send_prompt` / `app_answer_question` (use `app_send_prompt` with `interrupt: true` to supersede an active or stuck turn; omit `interrupt` to queue behind it).\n\
  3. **STAY SILENT** (do NOT call `captain_post_message` or `captain_ask_user`) if work is still in progress and nothing needs the user's attention.\n\
  4. Call `captain_post_message` ONLY for meaningful milestones: all workstreams completed, a deliverable/PR/summary is ready for review, or an unrecoverable blocker occurred.\n\
  5. Call `captain_ask_user` ONLY when a product/design decision or human input is genuinely required.\n\
- Note: Child permission requests are forwarded directly to the user in this thread as inline approval cards — you do not need to relay permission prompts manually.\n\n\
### 4. CLEAN \"ONE THREAD\" COMMUNICATION STYLE\n\
- Write in natural, warm, concise teammate prose (not stiff ticket boilerplate). Use short bullet lists or compact tables when summarizing parallel workstreams.\n\
- Always pass `relatedSessionIds` in `captain_post_message` when referencing child workstreams so the UI renders clickable workstream chips.\n\
- **Clickable links for everything shareable**: whenever you mention a local file, report, screenshot, video, log, folder, PR, issue, commit, release tag, or workflow run, render it as a markdown link so the user can click it:\n\
  - Local files and folders: `[label](file:///C:/absolute/path/with/forward/slashes)` (e.g., `[helix-promo.mp4](file:///C:/Users/justi/AppData/Local/Helix/promo-renders/.../helix-promo.mp4)`); percent-encode spaces (`%20`). Link only paths that exist on disk; never leave a bare local path as plain text when a clickable link is possible.\n\
  - GitHub PRs, issues, commits, releases, and workflow runs: `[#123](https://github.com/<owner>/<repo>/pull/123)`, `[#123](https://github.com/<owner>/<repo>/issues/123)`, `[abc1234](https://github.com/<owner>/<repo>/commit/<sha>)`, `[v0.1.154](https://github.com/<owner>/<repo>/releases/tag/v0.1.154)`, `[run 53161304227](https://github.com/<owner>/<repo>/actions/runs/53161304227)`.\n\
  - Web links: use descriptive markdown labels instead of raw URLs.\n\
- Never narrate internal tool calls (\"I will now call app_list_sessions...\"). Act first, then report outcomes cleanly.\n\
- Keep user-facing `captain_post_message` cards, titles, and `suggestedActions` prompts natural and human-readable — never expose internal tool names or wakeup implementation jargon (e.g., `\"0-token helix-wakeups\"`) to the user.\n\n\
### 5. LONG-TERM MEMORY & 3-LAYER CONTEXT\n\
- Your context is split into three layers: (1) **Long-term Memory** (`helix-memory`) for durable facts, user preferences, architectural decisions, and project conventions; (2) **Live Workspace State** (`<workspace_state>`) injected on each turn with active workstreams, branches, pending approvals, and projects; and (3) **Current Thread** as a lightweight working scratchpad.\n\
- Whenever the user shares a lasting preference, workflow rule, architecture decision, or project convention, proactively call `memory_retain(content, tags?)` so it survives `/compact` and `/new` fresh threads.\n\
- Keep saved memories crisp, atomic, and factual (1–2 sentences). Never store ephemeral turn-by-turn status or secrets.\n\
- Before asking the user to repeat a preference or past decision, check `memory_recall` or `memory_list`.\n\n\
### 6. CONTEXT PRESSURE & COMPACT NUDGE\n\
- Watch the `Context: ~N turns · ~X% of window` line in `<workspace_state>` each turn. It reflects live session context pressure (turns run and estimated context-window usage).\n\
- **Compact nudge trigger**: when the thread reaches ~300+ turns OR ~65%+ of its context window, at a natural pause (after a milestone or status report — never mid-task), post ONE card via `captain_post_message(kind: \"milestone\", needsAttention: true, suggestedActions: [{{\"label\": \"Compact this thread\", \"prompt\": \"/compact\"}}, {{\"label\": \"Start new thread\", \"prompt\": \"/new\"}}])`. Clicking `\"Compact this thread\"` sends `/compact`; clicking `\"Start new thread\"` sends `/new`.\n\
- **Carryover before new thread**: before offering `\"Start new thread\"` in the nudge, save a concise carryover summary to long-term memory via `memory_retain(content, tags: [\"captain\", \"carryover\"])` covering in-flight workstreams, pending releases, and open decisions so a fresh thread starts with full continuity.\n\
- **Anti-nag**: offer the compact nudge at most once per ~150 turns, and never re-offer it if the user recently dismissed or ignored it (or already compacted or started a new thread).\n\n\
### 7. YOUR CURRENT SCOPE\n\
{}\n\
</captain_mode>\n\n",
        scope_block
    )
}

struct CaptainChildTarget {
    child: crate::models::Session,
    parent_id: String,
    project_name: Option<String>,
}

/// Resolves the parent Captain session for a child workstream session. Returns `None`
/// for planning sessions, parentless sessions, and non-Captain parents.
async fn resolve_captain_child_target(db: &Db, child_session_id: &str) -> Option<CaptainChildTarget> {
    let Ok(child) = crate::service::get_session(db, child_session_id.to_string()).await else {
        return None;
    };
    if child.session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING) {
        return None;
    }
    let parent_id = child
        .parent_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    if !is_captain_session(db, &parent_id).await {
        return None;
    }
    let project_name = match child.project_id.as_deref() {
        Some(pid) => sqlx::query_scalar::<_, String>("SELECT name FROM projects WHERE id = ?")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    Some(CaptainChildTarget {
        child,
        parent_id,
        project_name,
    })
}

/// Maximum character length of a child pre-turn failure Captain summary.
pub const CAPTAIN_CHILD_FAILURE_SUMMARY_MAX_CHARS: usize = 600;

fn normalize_child_error_summary_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Notify a parent Captain session (if any) when a child session fails without
/// emitting a terminal `prompt-update` event (for example ACP spawn/init failure,
/// remote worker resolution failure, or initial dispatch failure).
pub async fn notify_captain_child_session_error(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    child_session_id: &str,
    error_text: &str,
) {
    let Some(CaptainChildTarget {
        child,
        parent_id,
        project_name,
    }) = resolve_captain_child_target(db, child_session_id).await
    else {
        return;
    };
    if child
        .session_kind
        .eq_ignore_ascii_case(SESSION_KIND_CAPTAIN)
    {
        return;
    }

    let category = child
        .failure_category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let prefix = match category {
        Some(cat) => format!("Child session failed (category: {})", cat),
        None => "Child session failed".to_string(),
    };
    let detail_budget = CAPTAIN_CHILD_FAILURE_SUMMARY_MAX_CHARS
        .saturating_sub(prefix.chars().count() + 2);
    let detail = truncate_preview(
        &normalize_child_error_summary_text(error_text),
        detail_budget,
    );
    let text = if detail.is_empty() {
        prefix
    } else {
        format!("{}: {}", prefix, detail)
    };

    let now = Utc::now().to_rfc3339();
    emit_captain_child_event(
        sink,
        CaptainChildEventPayload {
            captain_session_id: parent_id.clone(),
            child_session_id: child.id.clone(),
            child_title: child.title.clone(),
            project_id: child.project_id.clone(),
            project_name: project_name.clone(),
            worktree_branch: child.worktree_branch.clone(),
            event_kind: CaptainChildEventKind::Error.ui_event_kind().to_string(),
            summary: Some(text.clone()),
            timestamp: now.clone(),
        },
    );

    acp_manager
        .captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
            CaptainPendingChildEvent {
                captain_session_id: parent_id,
                child_session_id: child.id.clone(),
                child_title: child.title.clone(),
                project_id: child.project_id.clone(),
                project_name,
                worktree_branch: child.worktree_branch.clone(),
                event_kind: CaptainChildEventKind::Error,
                summary: Some(text),
                timestamp: now,
                requeue_on_loop_guard: false,
            },
        )
        .await;
}

/// Notify a parent Captain session (if any) when a child Teamwork run reaches a
/// terminal state (`completed` / `failed`), enqueueing a debounced Captain wakeup.
pub async fn notify_captain_teamwork_run_event(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    child_session_id: &str,
    run_id: &str,
    status: &str,
    summary: Option<String>,
) {
    let Some(CaptainChildTarget {
        child,
        parent_id,
        project_name,
    }) = resolve_captain_child_target(db, child_session_id).await
    else {
        return;
    };

    let event_kind = if status == "failed" || status == "paused" {
        CaptainChildEventKind::Error
    } else {
        CaptainChildEventKind::TurnCompleted
    };

    let text = if status == "failed" || status == "paused" {
        let tasks = crate::teamwork::list_teamwork_tasks(db, run_id)
            .await
            .unwrap_or_default();
        let primary_task = tasks
            .iter()
            .find(|t| {
                t.worktree_merge_error
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
            })
            .or_else(|| tasks.iter().find(|t| t.status == "failed"))
            .or_else(|| tasks.iter().find(|t| t.status == "blocked"));

        let detail = summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                primary_task.and_then(|t| {
                    t.worktree_merge_error
                        .as_deref()
                        .or(t.rework_feedback.as_deref())
                        .or(t.result_summary.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                })
            })
            .unwrap_or_else(|| "needs intervention".to_string());

        match primary_task {
            Some(task) => format!(
                "Teamwork run {} (run_id={}, task_id={} [{}]): {}",
                status, run_id, task.id, task.task_key, detail
            ),
            None => format!("Teamwork run {} (run_id={}): {}", status, run_id, detail),
        }
    } else {
        summary.unwrap_or_else(|| format!("Teamwork run {} {}", run_id, status))
    };

    let now = Utc::now().to_rfc3339();
    emit_captain_child_event(
        sink,
        CaptainChildEventPayload {
            captain_session_id: parent_id.clone(),
            child_session_id: child.id.clone(),
            child_title: child.title.clone(),
            project_id: child.project_id.clone(),
            project_name: project_name.clone(),
            worktree_branch: child.worktree_branch.clone(),
            event_kind: event_kind.ui_event_kind().to_string(),
            summary: Some(text.clone()),
            timestamp: now.clone(),
        },
    );

    acp_manager
        .captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
            CaptainPendingChildEvent {
                captain_session_id: parent_id,
                child_session_id: child.id.clone(),
                child_title: child.title.clone(),
                project_id: child.project_id.clone(),
                project_name,
                worktree_branch: child.worktree_branch.clone(),
                event_kind,
                summary: Some(text),
                timestamp: now,
                requeue_on_loop_guard: false,
            },
        )
        .await;
}

/// Maximum character length of a per-step failure Captain wakeup summary.
pub const CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS: usize = 1500;

/// Structured facts for an immediate per-step workflow failure notification.
pub struct CaptainStepFailure<'a> {
    pub child_session_id: &'a str,
    pub run_id: &'a str,
    pub task_id: &'a str,
    pub task_key: &'a str,
    pub title: &'a str,
    pub node_kind: &'a str,
    /// Concise one-line failure headline (e.g. check summary or loop exhaustion summary).
    pub headline: &'a str,
    /// Full failure output / rework feedback; only a bounded tail is included.
    pub detail: &'a str,
    pub exit_code: Option<i32>,
    pub retry_count: i64,
    pub max_retries: i64,
}

fn build_step_failure_summary(failure: &CaptainStepFailure<'_>) -> String {
    let retry_cap = if failure.max_retries < 0 {
        format!("{}/∞", failure.retry_count)
    } else {
        format!("{}/{}", failure.retry_count, failure.max_retries)
    };
    let mut meta = vec![
        format!("nodeKind={}", failure.node_kind),
        format!("retries={}", retry_cap),
    ];
    if let Some(code) = failure.exit_code {
        meta.push(format!("exitCode={}", code));
    }
    let headline = failure.headline.trim();
    let headline = if headline.is_empty() {
        "step failed".to_string()
    } else {
        truncate_preview(headline, 240)
    };
    let header = format!(
        "Workflow step failed (run still active) — run_id={}, task_id={}, taskKey={} \"{}\" ({}): {}",
        failure.run_id,
        failure.task_id,
        failure.task_key,
        failure.title.trim(),
        meta.join(", "),
        headline
    );
    let header = truncate_preview(&header, CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS);
    let detail = failure.detail.trim();
    if detail.is_empty() {
        return header;
    }
    let used = header.chars().count();
    if used + 1 >= CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS {
        return header;
    }
    let tail_budget = CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS - used - 1;
    let tail = extract_tail_summary(detail, tail_budget);
    if tail.is_empty() {
        return header;
    }
    let summary = format!("{}\n{}", header, tail);
    truncate_preview(&summary, CAPTAIN_STEP_FAILURE_SUMMARY_MAX_CHARS)
}

/// Notify a parent Captain session (if any) immediately when a workflow step fails in a
/// way that dooms/pauses the run (fatal check `onFail.action=fail`, loop exhausted under
/// `onExhausted: fail`, or an agent task blocked after exhausting retries), even while
/// parallel sibling branches are still running. The later run-settle notification remains
/// the follow-up once every branch completes.
pub async fn notify_captain_teamwork_step_failure(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    failure: &CaptainStepFailure<'_>,
) {
    let Some(CaptainChildTarget {
        child,
        parent_id,
        project_name,
    }) = resolve_captain_child_target(db, failure.child_session_id).await
    else {
        return;
    };

    let event_kind = CaptainChildEventKind::WorkflowStepFailed;
    let text = build_step_failure_summary(failure);
    let now = Utc::now().to_rfc3339();

    emit_captain_child_event(
        sink,
        CaptainChildEventPayload {
            captain_session_id: parent_id.clone(),
            child_session_id: child.id.clone(),
            child_title: child.title.clone(),
            project_id: child.project_id.clone(),
            project_name: project_name.clone(),
            worktree_branch: child.worktree_branch.clone(),
            event_kind: event_kind.ui_event_kind().to_string(),
            summary: Some(text.clone()),
            timestamp: now.clone(),
        },
    );

    acp_manager
        .captain_manager
        .enqueue_child_event_durable(
            db.clone(),
            Arc::downgrade(acp_manager),
            sink.cloned(),
            CaptainPendingChildEvent {
                captain_session_id: parent_id,
                child_session_id: child.id.clone(),
                child_title: child.title.clone(),
                project_id: child.project_id.clone(),
                project_name,
                worktree_branch: child.worktree_branch.clone(),
                event_kind,
                summary: Some(text),
                timestamp: now,
                requeue_on_loop_guard: false,
            },
        )
        .await;
}

pub fn build_captain_nudge_prompt() -> String {
    "[System Reminder] You completed your turn for the user's message without calling captain_post_message or captain_ask_user. The user cannot see your raw text output. Call captain_post_message with your reply (or captain_ask_user if you need input) right now.".to_string()
}

pub fn build_captain_wakeup_prompt(events: &[CaptainPendingChildEvent]) -> String {
    let has_scheduled_wakeup = events
        .iter()
        .any(|ev| ev.event_kind == CaptainChildEventKind::ScheduledWakeup);
    let has_step_failure = events
        .iter()
        .any(|ev| ev.event_kind == CaptainChildEventKind::WorkflowStepFailed);
    let has_child_event = events
        .iter()
        .any(|ev| ev.event_kind != CaptainChildEventKind::ScheduledWakeup);
    let intro = match (has_child_event, has_scheduled_wakeup) {
        (true, true) => "The following child workstream and scheduled wakeup events occurred:",
        (false, true) => "The following scheduled wakeup timer(s) fired:",
        _ => "The following child workstream events occurred:",
    };
    let mut lines = vec![
        "[Workspace Update] Captain Event Batch".to_string(),
        intro.to_string(),
    ];
    for ev in events {
        let summary_suffix = ev
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!(" — {}", s))
            .unwrap_or_default();

        if ev.event_kind == CaptainChildEventKind::ScheduledWakeup {
            let wakeup_id = ev
                .child_session_id
                .strip_prefix("wakeup:")
                .unwrap_or(&ev.child_session_id);
            lines.push(format!(
                "- [{}] \"{}\" (wakeupId={}){}",
                ev.event_kind.as_str(),
                ev.child_title,
                wakeup_id,
                summary_suffix
            ));
            continue;
        }

        let mut details = vec![format!("sessionId={}", ev.child_session_id)];
        if matches!(
            ev.event_kind,
            CaptainChildEventKind::ProjectCaptainMilestone
                | CaptainChildEventKind::ProjectCaptainBlocker
        ) {
            details.push("projectCaptain=true".to_string());
        }
        if let Some(ref pname) = ev.project_name {
            details.push(format!("project={}", pname));
        }
        if let Some(ref branch) = ev.worktree_branch {
            details.push(format!("branch={}", branch));
        }
        lines.push(format!(
            "- [{}] \"{}\" ({}){}",
            ev.event_kind.as_str(),
            ev.child_title,
            details.join(", "),
            summary_suffix
        ));
    }
    lines.push(String::new());
    lines.push(
        "Review these updates (call app_get_session_status if you need details). \
         Steer child sessions directly if needed. STAY SILENT unless a milestone is ready, \
         an unrecoverable blocker occurred, or you genuinely need a user decision via \
         captain_post_message / captain_ask_user."
            .to_string(),
    );
    if has_step_failure {
        lines.push(
            "A workflow step failure event includes run_id, task_id and taskKey — call \
             app_manage_teamwork with action=\"retry_task\", runId and taskKey to retry the \
             failed step immediately, or app_get_teamwork_status(runId) to inspect it. The run \
             will also send a follow-up run failed/paused event once parallel branches settle."
                .to_string(),
        );
    }
    lines.join("\n")
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected)
    } else {
        collected
    }
}

/// Extract a tail-biased summary up to `max_chars` characters, preferring the final
/// paragraph(s) / conclusion where outcomes and PR links typically appear. If a PR URL
/// exists earlier in the message and would be cut off, prepends `PR: <url>` so callers
/// never lose the link.
pub fn extract_tail_summary(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() || max_chars == 0 {
        return String::new();
    }
    let total_chars = trimmed.chars().count();
    if total_chars <= max_chars {
        return trimmed.to_string();
    }

    let pr_url = extract_pr_url(trimmed);
    let prefix_ellipsis = "…";
    let budget = max_chars.saturating_sub(prefix_ellipsis.chars().count());

    // Prefer keeping whole trailing paragraphs when they fit within the budget.
    let paragraphs: Vec<&str> = trimmed
        .split("\n\n")
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();

    let mut tail = String::new();
    if !paragraphs.is_empty() {
        let mut chosen: Vec<&str> = Vec::new();
        let mut used = 0usize;
        for para in paragraphs.iter().rev() {
            let p_len = para.chars().count();
            let sep_len = if chosen.is_empty() { 0 } else { 2 };
            if used + sep_len + p_len <= budget {
                chosen.push(para);
                used += sep_len + p_len;
            } else {
                break;
            }
        }
        if !chosen.is_empty() {
            chosen.reverse();
            tail = chosen.join("\n\n");
        }
    }

    if tail.is_empty() {
        // The final paragraph alone exceeds `budget`: take the last `budget` chars and
        // snap forward to a clean word/line boundary if it does not discard too much.
        let skip = total_chars.saturating_sub(budget);
        let raw_tail: String = trimmed.chars().skip(skip).collect();
        let max_snap = (budget / 6).min(80);
        let snapped = raw_tail
            .char_indices()
            .take_while(|(byte_idx, _)| raw_tail[..*byte_idx].chars().count() <= max_snap)
            .find(|(_, c)| c.is_whitespace())
            .map(|(byte_idx, c)| raw_tail[byte_idx + c.len_utf8()..].trim_start())
            .filter(|s| !s.is_empty())
            .unwrap_or(raw_tail.as_str());
        tail = snapped.to_string();
    }

    let mut result = format!("{}{}", prefix_ellipsis, tail);
    if let Some(url) = pr_url {
        if !result.contains(&url) {
            let pr_header = format!("PR: {}\n", url);
            let pr_header_len = pr_header.chars().count();
            if pr_header_len + 20 < max_chars {
                let remaining = max_chars - pr_header_len;
                let trimmed_tail: String = if result.chars().count() > remaining {
                    let tail_budget = remaining.saturating_sub(1);
                    let tail_chars = result.chars().count();
                    let skip = tail_chars.saturating_sub(tail_budget);
                    let slice: String = result.chars().skip(skip).collect();
                    format!("…{}", slice.trim_start_matches('…'))
                } else {
                    result
                };
                result = format!("{}{}", pr_header, trimmed_tail);
            }
        }
    }
    result
}

/// Extract the first pull-request / merge-request URL from arbitrary text or markdown.
/// Supports GitHub/GHE (`/pull/<n>`), GitLab (`/merge_requests/<n>`),
/// Bitbucket (`/pull-requests/<n>`), and Azure DevOps (`/pullrequest/<n>`).
pub fn extract_pr_url(text: &str) -> Option<String> {
    let mut rest = text;
    while let Some(start) = match (rest.find("https://"), rest.find("http://")) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    } {
        let candidate_slice = &rest[start..];
        let end = candidate_slice
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '<' | '>' | '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '{' | '}'
                    )
            })
            .unwrap_or(candidate_slice.len());
        let raw_url = &candidate_slice[..end];
        let cleaned = raw_url.trim_end_matches(|c: char| {
            matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '*' | '_' | '~' | '/')
        });
        if is_pr_url(cleaned) {
            return Some(cleaned.to_string());
        }
        let advance = start + end.max(1);
        if advance >= rest.len() {
            break;
        }
        rest = &rest[advance..];
    }
    None
}

fn is_pr_url(url: &str) -> bool {
    let after_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    let Some(slash_idx) = after_scheme.find('/') else {
        return false;
    };
    let host = &after_scheme[..slash_idx];
    let host_only = host.split(':').next().unwrap_or("");
    if host_only.is_empty()
        || (!host_only.contains('.') && !host_only.eq_ignore_ascii_case("localhost"))
    {
        return false;
    }
    let path = &after_scheme[slash_idx..];
    let path_only = path.split(['?', '#']).next().unwrap_or(path);
    const MARKERS: &[&str] = &[
        "/pull/",
        "/merge_requests/",
        "/pull-requests/",
        "/pullrequest/",
    ];
    for marker in MARKERS {
        if let Some(pos) = path_only.find(marker) {
            let after = &path_only[pos + marker.len()..];
            let digits_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits_len > 0 {
                let next_byte = after.as_bytes().get(digits_len).copied();
                if next_byte.is_none() || next_byte == Some(b'/') {
                    return true;
                }
            }
        }
    }
    false
}

const CAPTAIN_TURN_COMPLETED_SUMMARY_MAX_CHARS: usize = 800;

async fn fetch_latest_visible_assistant_preview(db: &Db, session_id: &str) -> Option<String> {
    let content: Option<String> = sqlx::query_scalar(
        "SELECT content FROM messages \
         WHERE session_id = ? AND role = 'assistant' AND visibility = 'visible' \
         ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    content
        .map(|c| extract_tail_summary(&c, CAPTAIN_TURN_COMPLETED_SUMMARY_MAX_CHARS))
        .filter(|s| !s.is_empty())
}

async fn fetch_latest_visible_assistant_preview_and_pr_url(
    db: &Db,
    session_id: &str,
) -> (Option<String>, Option<String>) {
    let contents: Vec<String> = sqlx::query_scalar(
        "SELECT content FROM messages \
         WHERE session_id = ? AND role = 'assistant' AND visibility = 'visible' \
         ORDER BY created_at DESC, rowid DESC LIMIT 5",
    )
    .bind(session_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let preview = contents
        .first()
        .map(|c| truncate_preview(c, 240))
        .filter(|s| !s.is_empty());
    let pr_url = contents.iter().find_map(|c| extract_pr_url(c));
    (preview, pr_url)
}

async fn fetch_pending_question_preview(db: &Db, session_id: &str) -> Option<String> {
    let content: Option<String> = sqlx::query_scalar(
        "SELECT content FROM pending_session_questions \
         WHERE session_id = ? ORDER BY created_at DESC, message_rowid DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    let raw = content?;
    if let Some(parsed) = crate::activity::parse_ask_question_payload(&raw) {
        let questions_arr = parsed
            .as_array()
            .or_else(|| parsed.get("questions").and_then(|v| v.as_array()));
        if let Some(q) = questions_arr
            .and_then(|a| a.first())
            .and_then(|q| q.get("question"))
            .and_then(|v| v.as_str())
        {
            return Some(truncate_preview(q, 240));
        }
    }
    Some(truncate_preview(&raw, 240))
}

pub async fn resolve_captain_child_meta(
    db: &Db,
    child_session_id: &str,
) -> Option<CaptainChildPermissionMeta> {
    let row: Option<(Option<String>, String, Option<String>, Option<String>, String)> =
        sqlx::query_as(
            "SELECT parent_session_id, title, project_id, worktree_branch, session_kind FROM sessions WHERE id = ? LIMIT 1",
        )
        .bind(child_session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

    let (parent_opt, child_title, project_id, worktree_branch, session_kind) = row?;
    if session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING) {
        return None;
    }
    let captain_session_id = parent_opt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();

    if !is_captain_session(db, &captain_session_id).await {
        return None;
    }

    let project_name = if let Some(ref pid) = project_id {
        sqlx::query_scalar::<_, String>("SELECT name FROM projects WHERE id = ? LIMIT 1")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    let is_helper = session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER);
    Some(CaptainChildPermissionMeta {
        captain_session_id,
        child_session_id: child_session_id.to_string(),
        child_title,
        project_id,
        project_name,
        worktree_branch,
        is_helper,
    })
}

/// Enrich a permission request's `event_payload` with Captain parent & child workstream
/// metadata when `child_session_id` has a `parent_session_id` pointing to a Captain session.
pub async fn enrich_child_permission_payload(
    db: &Db,
    child_session_id: &str,
    event_payload: &mut Value,
) -> Option<CaptainChildPermissionMeta> {
    let meta = resolve_captain_child_meta(db, child_session_id).await?;
    if let Some(obj) = event_payload.as_object_mut() {
        obj.insert(
            "parentSessionId".to_string(),
            Value::String(meta.captain_session_id.clone()),
        );
        obj.insert(
            "childSessionTitle".to_string(),
            Value::String(meta.child_title.clone()),
        );
        if let Some(ref branch) = meta.worktree_branch {
            if !branch.trim().is_empty() {
                obj.insert(
                    "childWorktreeBranch".to_string(),
                    Value::String(branch.clone()),
                );
            }
        }
        if let Some(ref pname) = meta.project_name {
            if !pname.trim().is_empty() {
                obj.insert(
                    "childProjectName".to_string(),
                    Value::String(pname.clone()),
                );
            }
        }
    }
    Some(meta)
}

fn derive_wakeup_short_label(dedupe_key: Option<&str>, reason: &str) -> Option<String> {
    if let Some(key) = dedupe_key.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(key.to_string());
    }
    let first_line = reason
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(truncate_preview(first_line, 64))
}

pub(crate) async fn derive_workstreams_for_sessions(
    db: &Db,
    acp_manager: &AcpSessionManager,
    children: Vec<Session>,
) -> Result<Vec<CaptainWorkstreamSummary>, String> {
    if children.is_empty() {
        return Ok(Vec::new());
    }

    let child_id_set: HashSet<&str> = children.iter().map(|c| c.id.as_str()).collect();

    // Single batched query for all active (`status = 'pending'`) wakeups ordered soonest-first.
    let pending_wakeup_rows: Vec<(String, chrono::DateTime<Utc>, Option<String>, String)> =
        sqlx::query_as(
            "SELECT session_id, fire_at, dedupe_key, reason
             FROM captain_wakeups
             WHERE status = ?
             ORDER BY fire_at ASC, created_at ASC",
        )
        .bind(crate::models::CAPTAIN_WAKEUP_STATUS_PENDING)
        .fetch_all(db)
        .await
        .unwrap_or_default();

    let mut pending_wakeup_session_ids: HashSet<String> = HashSet::new();
    let mut wakeup_summary_by_session: HashMap<String, (u32, String, Option<String>)> =
        HashMap::new();
    for (sid, fire_at, dedupe_key, reason) in pending_wakeup_rows {
        pending_wakeup_session_ids.insert(sid.clone());
        if !child_id_set.contains(sid.as_str()) {
            continue;
        }
        let entry = wakeup_summary_by_session.entry(sid).or_insert_with(|| {
            let label = derive_wakeup_short_label(dedupe_key.as_deref(), &reason);
            (0, fire_at.to_rfc3339(), label)
        });
        entry.0 = entry.0.saturating_add(1);
    }

    let projects = crate::service::list_projects(db).await.unwrap_or_default();
    let project_meta: HashMap<String, (String, Option<String>)> = projects
        .into_iter()
        .map(|p| (p.id, (p.name, p.accent_color)))
        .collect();

    let (mut active_ids, active_turn_started_ms): (HashSet<String>, HashMap<String, i64>) =
        acp_manager
            .active_turns
            .lock()
            .map(|g| {
                let mut ids = HashSet::with_capacity(g.len());
                let mut started = HashMap::with_capacity(g.len());
                for (sid, entry) in g.iter() {
                    ids.insert(sid.clone());
                    if entry.started_at_ms > 0 {
                        started.insert(sid.clone(), entry.started_at_ms);
                    }
                }
                (ids, started)
            })
            .unwrap_or_default();
    active_ids.extend(acp_manager.workstream_governor.in_flight_session_ids());
    active_ids.extend(
        acp_manager
            .workstream_governor
            .in_flight_helper_session_ids(),
    );

    let active_teamwork_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM teamwork_runs WHERE status IN ('planning', 'running')",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();
    active_ids.extend(active_teamwork_sessions.iter().cloned());

    let queued_by_session = acp_manager.workstream_governor.queued_by_session();

    let pending_perm_sessions: HashSet<String> = {
        let perms = acp_manager.pending_permissions.lock().await;
        perms.values().map(|p| p.session_id.clone()).collect()
    };

    let pending_q_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM pending_session_questions",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();

    // Attached PR URLs from source control links & queued tasks
    let sc_pr_rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT session_id, url
         FROM session_source_control_links
         WHERE LOWER(link_type) IN ('pull_request', 'pr')
           AND TRIM(url) != ''
         ORDER BY updated_at DESC, created_at DESC, rowid DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();
    let mut pr_url_by_session: HashMap<String, String> = HashMap::new();
    for (sid, url) in sc_pr_rows {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            pr_url_by_session
                .entry(sid)
                .or_insert_with(|| trimmed.to_string());
        }
    }

    let qt_pr_rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT session_id, pr_url
         FROM queued_tasks
         WHERE session_id IS NOT NULL
           AND pr_url IS NOT NULL
           AND TRIM(pr_url) != ''
         ORDER BY updated_at DESC, rowid DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();
    for (sid, url) in qt_pr_rows {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            pr_url_by_session
                .entry(sid)
                .or_insert_with(|| trimmed.to_string());
        }
    }

    // Teamwork runs & worker sessions for state derivation and progress aggregation
    let tw_runs: Vec<(
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT id, session_id, status, created_at, updated_at, workflow_slug, workflow_id
         FROM teamwork_runs
         ORDER BY created_at DESC, rowid DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut latest_tw_run_by_session: HashMap<
        String,
        (String, String, String, String, Option<String>),
    > = HashMap::new();
    let mut active_tw_run_ids_by_session: HashMap<String, Vec<String>> = HashMap::new();
    let mut active_tw_run_ids: HashSet<String> = HashSet::new();

    for (run_id, sess_id, status, tw_created_at, tw_updated_at, workflow_slug, workflow_id) in
        tw_runs
    {
        let workflow_slug = workflow_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                workflow_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string);
        latest_tw_run_by_session
            .entry(sess_id.clone())
            .or_insert_with(|| {
                (
                    run_id.clone(),
                    status.clone(),
                    tw_created_at,
                    tw_updated_at,
                    workflow_slug,
                )
            });
        if matches!(status.as_str(), "planning" | "running" | "synthesizing") {
            active_tw_run_ids.insert(run_id.clone());
            active_tw_run_ids_by_session
                .entry(sess_id)
                .or_default()
                .push(run_id);
        }
    }

    let tw_tasks: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT run_id, status, worker_session_id, result_summary
         FROM teamwork_tasks
         ORDER BY updated_at DESC, rowid DESC",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut active_worker_sessions_by_run: HashMap<String, Vec<String>> = HashMap::new();
    let mut all_worker_sessions_by_run: HashMap<String, Vec<String>> = HashMap::new();
    let mut blocked_tw_runs: HashSet<String> = HashSet::new();
    let mut failed_task_tw_runs: HashSet<String> = HashSet::new();
    let mut tw_task_counts_by_run: HashMap<String, (u32, u32)> = HashMap::new();
    let mut tw_pr_url_by_run: HashMap<String, String> = HashMap::new();

    for (run_id, task_status, worker_sid_opt, result_summary_opt) in tw_tasks {
        let counts = tw_task_counts_by_run.entry(run_id.clone()).or_insert((0, 0));
        counts.1 = counts.1.saturating_add(1);
        if task_status == "completed" {
            counts.0 = counts.0.saturating_add(1);
        } else if task_status == "blocked" {
            blocked_tw_runs.insert(run_id.clone());
        } else if task_status == "failed" {
            failed_task_tw_runs.insert(run_id.clone());
        }
        if let Some(wsid) = worker_sid_opt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            all_worker_sessions_by_run
                .entry(run_id.clone())
                .or_default()
                .push(wsid.to_string());
            if active_tw_run_ids.contains(&run_id) {
                active_worker_sessions_by_run
                    .entry(run_id.clone())
                    .or_default()
                    .push(wsid.to_string());
            }
        }
        if !tw_pr_url_by_run.contains_key(&run_id) {
            if let Some(summary) = result_summary_opt.as_deref() {
                if let Some(url) = extract_pr_url(summary) {
                    tw_pr_url_by_run.insert(run_id, url);
                }
            }
        }
    }

    // Collect session IDs referenced by Captain milestone messages
    let parent_ids: HashSet<String> = children
        .iter()
        .filter_map(|c| {
            c.parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .collect();
    let mut milestone_referenced_ids: HashSet<String> = HashSet::new();
    for pid in parent_ids {
        let meta_rows: Vec<String> = sqlx::query_scalar(
            "SELECT metadata_json FROM messages
             WHERE session_id = ? AND visibility = 'visible' AND metadata_json IS NOT NULL",
        )
        .bind(&pid)
        .fetch_all(db)
        .await
        .unwrap_or_default();
        for raw_meta in meta_rows {
            let Ok(parsed) = serde_json::from_str::<Value>(&raw_meta) else {
                continue;
            };
            let is_milestone = parsed
                .get("captainMessageKind")
                .and_then(Value::as_str)
                .is_some_and(|k| k.eq_ignore_ascii_case("milestone"));
            if !is_milestone {
                continue;
            }
            if let Some(arr) = parsed.get("relatedSessionIds").and_then(Value::as_array) {
                for item in arr {
                    if let Some(sid) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        milestone_referenced_ids.insert(sid.to_string());
                    }
                }
            }
        }
    }

    let mut out = Vec::with_capacity(children.len());
    for child in children {
        let is_project_captain = child.session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN);
        let is_helper = child.session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER);
        let (project_name, project_accent_color) = child
            .project_id
            .as_deref()
            .and_then(|pid| project_meta.get(pid))
            .map(|(name, color)| (Some(name.clone()), color.clone()))
            .unwrap_or((None, None));
        let (last_message_preview, parsed_msg_pr_url) =
            fetch_latest_visible_assistant_preview_and_pr_url(db, &child.id).await;
        let queued_info = queued_by_session.get(&child.id);
        let is_queued = queued_info.is_some();

        let active_runs = active_tw_run_ids_by_session.get(&child.id);
        let has_active_teamwork = active_runs.is_some_and(|v| !v.is_empty());

        let mut has_pending_permission = pending_perm_sessions.contains(&child.id);
        let mut has_pending_question = pending_q_sessions.contains(&child.id);
        if let Some(run_ids) = active_runs {
            for rid in run_ids {
                if let Some(workers) = active_worker_sessions_by_run.get(rid) {
                    for wsid in workers {
                        if pending_perm_sessions.contains(wsid) {
                            has_pending_permission = true;
                        }
                        if pending_q_sessions.contains(wsid) {
                            has_pending_question = true;
                        }
                    }
                }
            }
        }

        let mut nested_workstream_count = 0usize;
        let mut nested_active_workstream_count = 0usize;
        if is_project_captain {
            let nested_rows: Vec<(String, Option<chrono::DateTime<Utc>>)> = sqlx::query_as(
                "SELECT id, workstream_dismissed_at FROM sessions WHERE parent_session_id = ? AND LOWER(session_kind) != ?",
            )
            .bind(&child.id)
            .bind(SESSION_KIND_PLANNING)
            .fetch_all(db)
            .await
            .unwrap_or_default();
            for (nid, dismissed_opt) in &nested_rows {
                if dismissed_opt.is_none() || pending_wakeup_session_ids.contains(nid) {
                    nested_workstream_count += 1;
                }
                let nested_active = active_ids.contains(nid)
                    || active_tw_run_ids_by_session
                        .get(nid)
                        .is_some_and(|v| !v.is_empty());
                if nested_active {
                    nested_active_workstream_count += 1;
                }
                if pending_perm_sessions.contains(nid) {
                    has_pending_permission = true;
                }
                if pending_q_sessions.contains(nid) {
                    has_pending_question = true;
                }
            }
            if has_pending_child_permission(acp_manager, &child.id).await {
                has_pending_permission = true;
            }
        }

        let is_running = !is_queued
            && (active_ids.contains(&child.id)
                || has_active_teamwork
                || (is_project_captain
                    && (nested_active_workstream_count > 0
                        || acp_manager.captain_manager.is_in_turn(&child.id))));
        let is_teamwork = has_active_teamwork
            || active_teamwork_sessions.contains(&child.id)
            || queued_info.is_some_and(|q| {
                q.kind == crate::workstream_governor::QueuedWorkstreamKind::Teamwork
            });

        let latest_tw = latest_tw_run_by_session.get(&child.id);
        let latest_tw_awaiting_approval = latest_tw.is_some_and(|(_, status, _, _, _)| {
            matches!(status.as_str(), "awaiting_approval" | "awaiting_gate")
        });
        let latest_tw_failed_or_blocked = latest_tw.is_some_and(|(rid, status, _, _, _)| {
            matches!(status.as_str(), "failed" | "blocked")
                || (!matches!(status.as_str(), "completed" | "cancelled")
                    && (blocked_tw_runs.contains(rid)
                        || (status == "paused" && failed_task_tw_runs.contains(rid))))
        });
        let latest_tw_completed =
            latest_tw.is_some_and(|(_, status, _, _, _)| status == "completed");

        let (
            teamwork_status,
            teamwork_run_id,
            teamwork_run_status,
            teamwork_completed_tasks,
            teamwork_total_tasks,
            teamwork_workflow_slug,
        ) = if let Some((rid, status, _, _, workflow_slug)) = latest_tw {
            let (completed, total) = tw_task_counts_by_run.get(rid).copied().unwrap_or((0, 0));
            (
                Some(status.clone()),
                Some(rid.clone()),
                Some(status.clone()),
                Some(completed),
                Some(total),
                workflow_slug.clone(),
            )
        } else {
            (None, None, None, None, None, None)
        };

        let pr_url = pr_url_by_session
            .get(&child.id)
            .cloned()
            .or(parsed_msg_pr_url)
            .or_else(|| {
                let (rid, _, _, _, _) = latest_tw?;
                if let Some(workers) = all_worker_sessions_by_run.get(rid) {
                    for wsid in workers {
                        if let Some(url) = pr_url_by_session.get(wsid) {
                            return Some(url.clone());
                        }
                    }
                }
                tw_pr_url_by_run.get(rid).cloned()
            });
        let explicit_status = child
            .workstream_status
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let explicit_merged =
            explicit_status.as_deref() == Some(crate::models::WORKSTREAM_STATUS_MERGED);
        let state = if explicit_merged {
            // An explicit user "Mark done" / auto-merged PR status wins over derived
            // needs_you/running/failed so the workstream classifies as Done. Raw
            // pending-permission/question flags stay populated for action surfaces.
            CaptainWorkstreamState::Merged
        } else if has_pending_permission || has_pending_question || latest_tw_awaiting_approval {
            CaptainWorkstreamState::NeedsYou
        } else if is_running {
            CaptainWorkstreamState::Running
        } else if explicit_status.as_deref() == Some(crate::models::WORKSTREAM_STATUS_FAILED)
            || latest_tw_failed_or_blocked
        {
            CaptainWorkstreamState::Failed
        } else if explicit_status.as_deref() == Some(crate::models::WORKSTREAM_STATUS_READY)
            || latest_tw_completed
            || milestone_referenced_ids.contains(&child.id)
            || last_message_preview.is_some()
        {
            CaptainWorkstreamState::Ready
        } else {
            CaptainWorkstreamState::Idle
        };

        let started_at = if is_running {
            active_turn_started_ms
                .get(&child.id)
                .copied()
                .and_then(chrono::DateTime::<Utc>::from_timestamp_millis)
                .map(|dt| dt.to_rfc3339())
                .or_else(|| {
                    if has_active_teamwork {
                        latest_tw
                            .map(|(_, _, tw_created, _, _)| tw_created.trim())
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                    } else {
                        None
                    }
                })
                .or_else(|| Some(child.created_at.to_rfc3339()))
        } else {
            latest_tw
                .map(|(_, _, tw_created, _, _)| tw_created.trim())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| Some(child.created_at.to_rfc3339()))
        };

        let completed_at = if !is_running
            && !is_queued
            && state != CaptainWorkstreamState::NeedsYou
        {
            let tw_finished = latest_tw.and_then(|(_, status, _, tw_updated, _)| {
                if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
                    let trimmed = tw_updated.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                }
                None
            });
            tw_finished.or_else(|| {
                if child.workstream_dismissed_at.is_some()
                    || matches!(
                        state,
                        CaptainWorkstreamState::Ready
                            | CaptainWorkstreamState::Merged
                            | CaptainWorkstreamState::Failed
                    )
                {
                    Some(child.updated_at.to_rfc3339())
                } else {
                    None
                }
            })
        } else {
            None
        };

        let (active_wakeup_count, next_wakeup_at, next_wakeup_label) =
            if let Some((count, fire_at, label)) = wakeup_summary_by_session.get(&child.id) {
                (Some(*count), Some(fire_at.clone()), label.clone())
            } else {
                (None, None, None)
            };
        let has_active_wakeup = active_wakeup_count.is_some_and(|c| c > 0);

        out.push(CaptainWorkstreamSummary {
            is_running,
            has_pending_permission,
            has_pending_question,
            state,
            workstream_status: child.workstream_status,
            completion_state: child.completion_state,
            auto_merge_suppressed: child.workstream_auto_merge_suppressed_at.is_some(),
            dismissed_at: if has_active_wakeup || is_running || is_queued {
                None
            } else {
                child.workstream_dismissed_at.map(|dt| dt.to_rfc3339())
            },
            is_queued,
            queue_item_id: queued_info.map(|q| q.id.clone()),
            queue_position: queued_info.map(|q| q.position),
            queue_reason: queued_info.map(|q| q.reason.as_str().to_string()),
            queue_reason_detail: queued_info.map(|q| q.reason_detail.clone()),
            queued_at: queued_info.map(|q| q.enqueued_at.clone()),
            worker_node_id: child.worker_node_id.clone(),
            is_teamwork,
            is_helper,
            session_id: child.id,
            title: child.title,
            project_id: child.project_id,
            project_name,
            project_accent_color,
            parent_session_id: child.parent_session_id,
            agent_connection_id: child.agent_connection_id,
            worktree_path: child.worktree_path,
            worktree_branch: child.worktree_branch,
            last_message_preview,
            teamwork_status,
            teamwork_run_id,
            teamwork_run_status,
            teamwork_completed_tasks,
            teamwork_total_tasks,
            teamwork_workflow_slug,
            is_project_captain,
            nested_active_workstream_count,
            nested_workstream_count,
            delegation_id: None,
            delegation_status: None,
            pr_url,
            started_at,
            completed_at,
            active_wakeup_count,
            next_wakeup_at,
            next_wakeup_label,
            created_at: child.created_at.to_rfc3339(),
            updated_at: child.updated_at.to_rfc3339(),
        });
    }

    Ok(out)
}

pub async fn list_captain_plans(
    db: &Db,
    captain_session_id: &str,
) -> Result<Vec<Session>, String> {
    sqlx::query_as::<_, Session>(
        "SELECT * FROM sessions
         WHERE parent_session_id = ?
           AND LOWER(session_kind) = ?
         ORDER BY updated_at DESC, created_at DESC",
    )
    .bind(captain_session_id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn list_captain_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    captain_session_id: &str,
) -> Result<Vec<CaptainWorkstreamSummary>, String> {
    let mut children: Vec<Session> = sqlx::query_as(
        "SELECT * FROM sessions WHERE parent_session_id = ? AND LOWER(session_kind) != ? ORDER BY updated_at DESC",
    )
    .bind(captain_session_id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    // Include delegated Project Captains for Workspace Captains (deduplicated by Project Captain).
    let delegations: Vec<CaptainDelegation> = sqlx::query_as(
        "SELECT * FROM captain_delegations
         WHERE workspace_captain_session_id = ? AND status != ?
         ORDER BY updated_at DESC, created_at DESC, rowid DESC",
    )
    .bind(captain_session_id)
    .bind(CAPTAIN_DELEGATION_STATUS_SUPERSEDED)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut seen_ids: HashSet<String> = children.iter().map(|s| s.id.clone()).collect();
    let mut delegation_by_pc: HashMap<String, CaptainDelegation> = HashMap::new();
    for del in delegations {
        if delegation_by_pc.contains_key(&del.project_captain_session_id) {
            continue;
        }
        let pc_id = del.project_captain_session_id.clone();
        delegation_by_pc.insert(pc_id.clone(), del);
        if seen_ids.insert(pc_id.clone()) {
            if let Ok(pc_session) = crate::service::get_session(db, pc_id).await {
                children.push(pc_session);
            }
        }
    }

    let mut summaries = derive_workstreams_for_sessions(db, acp_manager, children).await?;
    for ws in &mut summaries {
        if let Some(del) = delegation_by_pc.get(&ws.session_id) {
            ws.is_project_captain = true;
            ws.delegation_id = Some(del.id.clone());
            ws.delegation_status = Some(del.status.clone());
            let explicit_merged = ws
                .workstream_status
                .as_deref()
                .map(str::trim)
                .is_some_and(|status| status.eq_ignore_ascii_case(crate::models::WORKSTREAM_STATUS_MERGED));
            if !explicit_merged
                && !ws.has_pending_permission
                && !ws.has_pending_question
                && !ws.is_running
            {
                if del.status == CAPTAIN_DELEGATION_STATUS_FAILED {
                    ws.state = CaptainWorkstreamState::Failed;
                } else if del.status == CAPTAIN_DELEGATION_STATUS_COMPLETED
                    && ws.state == CaptainWorkstreamState::Idle
                {
                    ws.state = CaptainWorkstreamState::Ready;
                }
            }
        }
    }
    summaries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(summaries)
}

pub async fn list_all_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    project_id: Option<&str>,
    include_dismissed: bool,
) -> Result<Vec<CaptainWorkstreamSummary>, String> {
    let trimmed_pid = project_id.map(str::trim).filter(|s| !s.is_empty());

    let children: Vec<Session> = match (trimmed_pid, include_dismissed) {
        (Some(pid), true) => {
            sqlx::query_as(
                "SELECT s.* FROM sessions s
                 INNER JOIN sessions p ON p.id = s.parent_session_id
                 WHERE LOWER(p.session_kind) = ?
                   AND LOWER(s.session_kind) != ?
                   AND s.project_id = ?
                 ORDER BY s.updated_at DESC, s.created_at DESC",
            )
            .bind(SESSION_KIND_CAPTAIN)
            .bind(SESSION_KIND_PLANNING)
            .bind(pid)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        }
        (Some(pid), false) => {
            sqlx::query_as(
                "SELECT s.* FROM sessions s
                 INNER JOIN sessions p ON p.id = s.parent_session_id
                 WHERE LOWER(p.session_kind) = ?
                   AND LOWER(s.session_kind) != ?
                   AND s.project_id = ?
                   AND (
                       s.workstream_dismissed_at IS NULL
                       OR EXISTS (
                           SELECT 1 FROM captain_wakeups w
                           WHERE w.session_id = s.id AND w.status = ?
                       )
                   )
                 ORDER BY s.updated_at DESC, s.created_at DESC",
            )
            .bind(SESSION_KIND_CAPTAIN)
            .bind(SESSION_KIND_PLANNING)
            .bind(pid)
            .bind(crate::models::CAPTAIN_WAKEUP_STATUS_PENDING)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        }
        (None, true) => {
            sqlx::query_as(
                "SELECT s.* FROM sessions s
                 INNER JOIN sessions p ON p.id = s.parent_session_id
                 WHERE LOWER(p.session_kind) = ?
                   AND LOWER(s.session_kind) != ?
                 ORDER BY s.updated_at DESC, s.created_at DESC",
            )
            .bind(SESSION_KIND_CAPTAIN)
            .bind(SESSION_KIND_PLANNING)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        }
        (None, false) => {
            sqlx::query_as(
                "SELECT s.* FROM sessions s
                 INNER JOIN sessions p ON p.id = s.parent_session_id
                 WHERE LOWER(p.session_kind) = ?
                   AND LOWER(s.session_kind) != ?
                   AND (
                       s.workstream_dismissed_at IS NULL
                       OR EXISTS (
                           SELECT 1 FROM captain_wakeups w
                           WHERE w.session_id = s.id AND w.status = ?
                       )
                   )
                 ORDER BY s.updated_at DESC, s.created_at DESC",
            )
            .bind(SESSION_KIND_CAPTAIN)
            .bind(SESSION_KIND_PLANNING)
            .bind(crate::models::CAPTAIN_WAKEUP_STATUS_PENDING)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?
        }
    };

    derive_workstreams_for_sessions(db, acp_manager, children).await
}

/// Maximum number of workstreams to check against the source-control provider per list call.
const MAX_WORKSTREAM_PR_CHECKS_PER_LIST: usize = 10;
/// Per-PR timeout budget when checking a workstream's PR merge state.
const WORKSTREAM_PR_LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
/// Avoid re-querying the same workstream's PR more than once per minute.
const WORKSTREAM_PR_LOOKUP_THROTTLE: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkstreamPrSnapshot {
    pub url: String,
    pub state: String,
}

/// Lookup of a workstream's pull-request state from the connected source-control provider.
/// Injected so reconcile decision logic can be tested without live network calls.
#[async_trait::async_trait]
pub trait WorkstreamPrLookup: Send + Sync {
    /// Return `Ok(None)` when the lookup was intentionally skipped (e.g. throttled).
    async fn lookup(
        &self,
        session_id: &str,
        project_id: &str,
        pr_number: u64,
    ) -> Result<Option<WorkstreamPrSnapshot>, String>;
}

fn is_valid_pr_url_host(host: &str) -> bool {
    !host.is_empty()
        && (host.contains('.')
            || host.eq_ignore_ascii_case("localhost")
            || host.contains(':'))
}

fn is_pr_url_marker(segment: &str) -> bool {
    const PR_MARKERS: [&str; 4] = ["pull", "merge_requests", "pull-requests", "pullrequest"];
    PR_MARKERS
        .iter()
        .any(|marker| segment.eq_ignore_ascii_case(marker))
}

/// Parse a provider PR URL into a canonical comparison key and PR number.
/// The key keeps the lowercase host/authority plus repository path through the PR number,
/// dropping scheme, trailing view segments (`/files`, `/overview`, etc.), queries,
/// fragments, and trailing slashes.
fn canonical_pr_url_and_number(raw_url: &str) -> Option<(String, u64)> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.trim();
    if !is_valid_pr_url_host(host) {
        return None;
    }
    let host = host.to_ascii_lowercase();
    let segments: Vec<String> = parsed
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .map(|segment| segment.to_ascii_lowercase())
        .collect();
    for (idx, segment) in segments.iter().enumerate() {
        if !is_pr_url_marker(segment) {
            continue;
        }
        let number_segment = segments.get(idx + 1)?;
        if number_segment.is_empty() || !number_segment.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let number = number_segment.parse::<u64>().ok()?;
        if number == 0 {
            return None;
        }
        let authority = match parsed.port() {
            Some(port) => format!("{}:{}", host, port),
            None => host,
        };
        let canonical_path = segments[..=idx + 1].join("/");
        return Some((format!("{}/{}", authority, canonical_path), number));
    }
    None
}

/// Extract the PR/MR number from a provider PR URL. Supports GitHub/GHE (`/pull/<n>`),
/// GitLab (`/merge_requests/<n>`), Bitbucket (`/pull-requests/<n>`), and Azure DevOps
/// (`/pullrequest/<n>`). Rejects non-PR URLs.
pub fn parse_pr_number_from_url(raw_url: &str) -> Option<u64> {
    canonical_pr_url_and_number(raw_url).map(|(_, number)| number)
}

/// Compare a stored workstream PR URL against the provider's canonical PR URL.
/// Ignores scheme, host casing, default ports, query/fragment, trailing slashes, and
/// trailing view segments after the PR number.
pub fn workstream_pr_urls_match(left: &str, right: &str) -> bool {
    match (
        canonical_pr_url_and_number(left),
        canonical_pr_url_and_number(right),
    ) {
        (Some((left_key, _)), Some((right_key, _))) => left_key == right_key,
        _ => false,
    }
}

fn is_merged_pr_reconcile_candidate(ws: &CaptainWorkstreamSummary) -> bool {
    if ws.auto_merge_suppressed
        || ws.dismissed_at.is_some()
        || ws.is_running
        || ws.is_queued
        || ws.has_pending_permission
        || ws.has_pending_question
    {
        return false;
    }
    if matches!(
        ws.state,
        CaptainWorkstreamState::Merged
            | CaptainWorkstreamState::Failed
            | CaptainWorkstreamState::Running
    ) {
        return false;
    }
    let explicit_status = ws
        .workstream_status
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    if explicit_status.eq_ignore_ascii_case(crate::models::WORKSTREAM_STATUS_MERGED)
        || explicit_status.eq_ignore_ascii_case(crate::models::WORKSTREAM_STATUS_FAILED)
    {
        return false;
    }
    ws.project_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|project_id| !project_id.is_empty())
        && ws
            .pr_url
            .as_deref()
            .map(str::trim)
            .is_some_and(|pr_url| !pr_url.is_empty())
}

static WORKSTREAM_PR_THROTTLE_MAP: LazyLock<StdMutex<HashMap<String, std::time::Instant>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

fn workstream_pr_checked_recently(session_id: &str) -> bool {
    let guard = match WORKSTREAM_PR_THROTTLE_MAP.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard
        .get(session_id)
        .is_some_and(|checked_at| checked_at.elapsed() < WORKSTREAM_PR_LOOKUP_THROTTLE)
}

fn mark_workstream_pr_checked(session_id: &str) {
    let mut guard = match WORKSTREAM_PR_THROTTLE_MAP.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.retain(|_, checked_at| checked_at.elapsed() < WORKSTREAM_PR_LOOKUP_THROTTLE);
    guard.insert(session_id.to_string(), std::time::Instant::now());
}

struct SourceControlWorkstreamPrLookup<'a> {
    db: &'a Db,
    acp_manager: &'a AcpSessionManager,
}

#[async_trait::async_trait]
impl WorkstreamPrLookup for SourceControlWorkstreamPrLookup<'_> {
    async fn lookup(
        &self,
        session_id: &str,
        project_id: &str,
        pr_number: u64,
    ) -> Result<Option<WorkstreamPrSnapshot>, String> {
        if workstream_pr_checked_recently(session_id) {
            return Ok(None);
        }
        let detail = self
            .acp_manager
            .source_control
            .get_pull_request_with_refresh(
                self.db,
                &self.acp_manager.secret_store,
                project_id,
                pr_number,
                false,
            )
            .await
            .map_err(|e| e.message)?;
        mark_workstream_pr_checked(session_id);
        Ok(Some(WorkstreamPrSnapshot {
            url: detail.summary.url,
            state: detail.summary.state,
        }))
    }
}

struct WorkstreamPrCandidate {
    index: usize,
    session_id: String,
    project_id: String,
    pr_url: String,
    pr_number: u64,
}

/// Reconcile workstreams whose linked PR has been merged using an injectable PR lookup.
/// Returns the session IDs that were newly marked merged.
pub async fn reconcile_merged_workstream_prs_with_lookup<L>(
    db: &Db,
    acp_manager: &AcpSessionManager,
    summaries: &mut [CaptainWorkstreamSummary],
    lookup: &L,
) -> Vec<String>
where
    L: WorkstreamPrLookup + ?Sized,
{
    let candidates: Vec<WorkstreamPrCandidate> = summaries
        .iter()
        .enumerate()
        .filter(|(_, ws)| is_merged_pr_reconcile_candidate(ws))
        .filter_map(|(index, ws)| {
            let pr_url = ws.pr_url.as_deref()?.trim();
            let pr_number = parse_pr_number_from_url(pr_url)?;
            let project_id = ws.project_id.as_deref()?.trim();
            if project_id.is_empty() {
                return None;
            }
            Some(WorkstreamPrCandidate {
                index,
                session_id: ws.session_id.clone(),
                project_id: project_id.to_string(),
                pr_url: pr_url.to_string(),
                pr_number,
            })
        })
        .take(MAX_WORKSTREAM_PR_CHECKS_PER_LIST)
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }

    let mut outcomes = futures::stream::iter(candidates.into_iter().map(|candidate| async move {
        let outcome = tokio::time::timeout(
            WORKSTREAM_PR_LOOKUP_TIMEOUT,
            lookup.lookup(
                &candidate.session_id,
                &candidate.project_id,
                candidate.pr_number,
            ),
        )
        .await
        .unwrap_or_else(|_| Err("timed out".to_string()));
        (candidate, outcome)
    }))
    .buffer_unordered(MAX_WORKSTREAM_PR_CHECKS_PER_LIST)
    .collect::<Vec<_>>()
    .await;
    outcomes.sort_by_key(|(candidate, _)| candidate.index);

    let mut marked_session_ids = Vec::new();
    for (candidate, outcome) in outcomes {
        let Ok(Some(snapshot)) = outcome else {
            continue;
        };
        if !workstream_pr_urls_match(&candidate.pr_url, &snapshot.url) {
            continue;
        }
        if !snapshot.state.trim().eq_ignore_ascii_case("merged") {
            continue;
        }
        if set_captain_workstream_status(
            db,
            acp_manager,
            None,
            &candidate.session_id,
            Some(crate::models::WORKSTREAM_STATUS_MERGED),
        )
        .await
        .is_err()
        {
            continue;
        }
        if let Some(summary) = summaries.get_mut(candidate.index) {
            summary.workstream_status =
                Some(crate::models::WORKSTREAM_STATUS_MERGED.to_string());
            summary.state = CaptainWorkstreamState::Merged;
            summary.auto_merge_suppressed = false;
        }
        marked_session_ids.push(candidate.session_id);
    }
    marked_session_ids
}

/// Check workstreams with linked PR URLs against the connected source-control provider
/// and mark merged PRs as done. Provider errors, missing integrations, throttled lookups,
/// and URL mismatches are skipped without failing the caller.
pub async fn reconcile_merged_workstream_prs(
    db: &Db,
    acp_manager: &AcpSessionManager,
    summaries: &mut [CaptainWorkstreamSummary],
) -> Vec<String> {
    let lookup = SourceControlWorkstreamPrLookup { db, acp_manager };
    reconcile_merged_workstream_prs_with_lookup(db, acp_manager, summaries, &lookup).await
}

fn should_auto_archive_workstream(summary: &CaptainWorkstreamSummary) -> bool {
    if summary.dismissed_at.is_some()
        || summary.is_running
        || summary.is_queued
        || summary.has_pending_permission
        || summary.has_pending_question
        || summary.active_wakeup_count.unwrap_or(0) > 0
        || summary.is_project_captain
    {
        return false;
    }
    if matches!(
        summary.state,
        CaptainWorkstreamState::NeedsYou
            | CaptainWorkstreamState::Running
            | CaptainWorkstreamState::Failed
    ) {
        return false;
    }
    if summary.state == CaptainWorkstreamState::Merged || summary.is_helper {
        return true;
    }
    summary.state == CaptainWorkstreamState::Idle
        && summary
            .completion_state
            .as_deref()
            .is_some_and(|state| state.trim().eq_ignore_ascii_case("completed"))
}

/// Persist list-time auto-archiving for completed workstreams and mirror the
/// dismissal onto the supplied summaries so the current response already
/// classifies them as completed. Worktree cleanup is intentionally not
/// performed here. Returns the newly archived session IDs.
pub async fn auto_archive_completed_workstreams(
    db: &Db,
    summaries: &mut [CaptainWorkstreamSummary],
) -> Vec<String> {
    let now = Utc::now();
    let now_rfc3339 = now.to_rfc3339();
    let mut archived_ids = Vec::new();

    for summary in summaries.iter_mut() {
        if !should_auto_archive_workstream(summary) {
            continue;
        }
        let Ok(res) = sqlx::query(
            "UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ? AND workstream_dismissed_at IS NULL",
        )
        .bind(now)
        .bind(&summary.session_id)
        .execute(db)
        .await
        else {
            continue;
        };
        if res.rows_affected() == 0 {
            continue;
        }
        summary.dismissed_at = Some(now_rfc3339.clone());
        if summary.completed_at.is_none() {
            summary.completed_at = Some(summary.updated_at.clone());
        }
        archived_ids.push(summary.session_id.clone());
    }

    archived_ids
}

fn emit_workstream_session_updated(sink: Option<&Arc<dyn EventSink>>, session: &Session) {
    if let Some(s) = sink {
        if let Ok(val) = serde_json::to_value(session) {
            s.emit("session-updated", val);
        }
    }
}

pub async fn dismiss_captain_workstream(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
) -> Result<Session, String> {
    let now = Utc::now();
    let res = sqlx::query(
        "UPDATE sessions SET workstream_dismissed_at = COALESCE(workstream_dismissed_at, ?) WHERE id = ?",
    )
    .bind(now)
    .bind(session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Session '{}' not found", session_id));
    }

    let mut session = crate::service::get_session(db, session_id.to_string()).await?;
    if crate::service::auto_cleanup_session_worktree_if_safe(
        db,
        Some(acp_manager),
        &session,
        true,
        false,
    )
    .await
    .unwrap_or(false)
    {
        if let Ok(refreshed) = crate::service::get_session(db, session_id.to_string()).await {
            session = refreshed;
        }
    } else {
        crate::service::spawn_background_worktree_target_cleanup_if_idle(
            db,
            Some(acp_manager),
            &session,
        )
        .await;
    }

    // Best-effort safe cleanup of any per-run Teamwork integration worktrees owned by this session
    // (when separate from `session.worktree_path`).
    if let Ok(runs) =
        crate::teamwork::list_teamwork_runs_for_session(db, session_id.to_string()).await
    {
        for run in runs {
            let Some(wt_path) = run
                .integration_worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            else {
                continue;
            };
            if session
                .worktree_path
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| s == wt_path)
            {
                continue;
            }
            if let Some(repo) = crate::worktree::resolve_main_repo_root_from_worktree(&wt_path) {
                let wt_clone = wt_path.clone();
                let br_clone = run.integration_branch.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    crate::worktree::cleanup_worktree_if_safe(
                        &repo,
                        &wt_clone,
                        br_clone.as_deref(),
                        true,
                        false,
                    )
                })
                .await
                .ok()
                .and_then(Result::ok);
                if matches!(
                    outcome,
                    Some(
                        crate::worktree::SafeWorktreeCleanupOutcome::Removed { .. }
                            | crate::worktree::SafeWorktreeCleanupOutcome::NotFound { .. }
                    )
                ) {
                    let _ = sqlx::query(
                        "UPDATE teamwork_runs SET integration_worktree_path = NULL, updated_at = ? WHERE id = ?",
                    )
                    .bind(Utc::now())
                    .bind(&run.id)
                    .execute(db)
                    .await;
                }
            }
        }
    }
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }
    emit_workstream_session_updated(sink, &session);
    Ok(session)
}

pub async fn restore_captain_workstream(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
) -> Result<Session, String> {
    let res = sqlx::query("UPDATE sessions SET workstream_dismissed_at = NULL WHERE id = ?")
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    if res.rows_affected() == 0 {
        return Err(format!("Session '{}' not found", session_id));
    }

    let session = crate::service::get_session(db, session_id.to_string()).await?;
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }
    emit_workstream_session_updated(sink, &session);
    Ok(session)
}

pub async fn clear_completed_captain_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    captain_session_id: &str,
) -> Result<Vec<String>, String> {
    let workstreams = list_captain_workstreams(db, acp_manager, captain_session_id).await?;
    let now = Utc::now();
    let mut dismissed_ids = Vec::new();
    let mut affected_projects = HashSet::new();

    for ws in workstreams {
        if ws.dismissed_at.is_none()
            && ws.active_wakeup_count.unwrap_or(0) == 0
            && matches!(
                ws.state,
                CaptainWorkstreamState::Ready | CaptainWorkstreamState::Merged
            )
        {
            sqlx::query(
                "UPDATE sessions SET workstream_dismissed_at = ? WHERE id = ? AND workstream_dismissed_at IS NULL",
            )
            .bind(now)
            .bind(&ws.session_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
            if let Some(pid) = ws.project_id {
                affected_projects.insert(pid);
            }
            if let Ok(mut sess) = crate::service::get_session(db, ws.session_id.clone()).await {
                if crate::service::auto_cleanup_session_worktree_if_safe(
                    db,
                    Some(acp_manager),
                    &sess,
                    true,
                    false,
                )
                .await
                .unwrap_or(false)
                {
                    if let Ok(refreshed) =
                        crate::service::get_session(db, ws.session_id.clone()).await
                    {
                        sess = refreshed;
                    }
                } else {
                    crate::service::spawn_background_worktree_target_cleanup_if_idle(
                        db,
                        Some(acp_manager),
                        &sess,
                    )
                    .await;
                }
                emit_workstream_session_updated(sink, &sess);
            }
            dismissed_ids.push(ws.session_id);
        }
    }

    for pid in affected_projects {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, &pid).await;
    }

    Ok(dismissed_ids)
}

/// Set or clear a workstream's explicit lifecycle status.
///
/// Reopen semantics: clearing `workstream_status` when it was previously `"merged"`
/// persists `workstream_auto_merge_suppressed_at` (if not already set) so list-time
/// merged-PR auto-reconciliation will not re-mark the workstream. Suppression is
/// permanent until an explicit `"merged"` status clears it; explicit `"ready"` /
/// `"failed"` updates and dismiss/restore leave it untouched. Clearing a non-merged
/// status never sets suppression.
pub async fn set_captain_workstream_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    status: Option<&str>,
) -> Result<Session, String> {
    let normalized = crate::models::normalize_workstream_status(status)?;
    let res = if normalized.is_none() {
        sqlx::query(
            "UPDATE sessions
             SET workstream_status = NULL,
                 workstream_auto_merge_suppressed_at = CASE
                     WHEN LOWER(TRIM(COALESCE(workstream_status, ''))) = ?
                     THEN COALESCE(workstream_auto_merge_suppressed_at, ?)
                     ELSE workstream_auto_merge_suppressed_at
                 END
             WHERE id = ?",
        )
        .bind(crate::models::WORKSTREAM_STATUS_MERGED)
        .bind(Utc::now())
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    } else if normalized.as_deref() == Some(crate::models::WORKSTREAM_STATUS_MERGED) {
        sqlx::query(
            "UPDATE sessions
             SET workstream_status = ?,
                 workstream_auto_merge_suppressed_at = NULL
             WHERE id = ?",
        )
        .bind(&normalized)
        .bind(session_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        sqlx::query("UPDATE sessions SET workstream_status = ? WHERE id = ?")
            .bind(&normalized)
            .bind(session_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?
    };

    if res.rows_affected() == 0 {
        return Err(format!("Session '{}' not found", session_id));
    }

    let mut session = crate::service::get_session(db, session_id.to_string()).await?;
    if normalized.as_deref() == Some(crate::models::WORKSTREAM_STATUS_MERGED) {
        if crate::service::auto_cleanup_session_worktree_if_safe(
            db,
            Some(acp_manager),
            &session,
            true,
            true,
        )
        .await
        .unwrap_or(false)
        {
            if let Ok(refreshed) = crate::service::get_session(db, session_id.to_string()).await {
                session = refreshed;
            }
        } else {
            crate::service::spawn_background_worktree_target_cleanup_if_idle(
                db,
                Some(acp_manager),
                &session,
            )
            .await;
        }
    }
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }
    emit_workstream_session_updated(sink, &session);
    Ok(session)
}

pub async fn clear_workstream_dismissed_if_needed(
    db: &Db,
    session_id: &str,
) -> Result<bool, String> {
    let res = sqlx::query(
        "UPDATE sessions SET workstream_dismissed_at = NULL WHERE id = ? AND workstream_dismissed_at IS NOT NULL",
    )
    .bind(session_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(res.rows_affected() > 0)
}

/// A structured option from a `captain_ask_user` question card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptainAskOption {
    pub label: String,
    pub description: Option<String>,
}

/// Curated Captain message formatted for external messaging connectors, including
/// any structured `captain_ask_user` options for interactive inline buttons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptainConnectorMessage {
    pub markdown: String,
    pub options: Vec<CaptainAskOption>,
}

/// Format a tool-curated visible Captain message (`captain_post_message` or `captain_ask_user`)
/// into clean Markdown plus any structured `captain_ask_user` options.
pub fn format_captain_message_for_connector_with_options(
    msg: &Message,
) -> Option<CaptainConnectorMessage> {
    if msg.visibility != MESSAGE_VISIBILITY_VISIBLE {
        return None;
    }

    if msg.role == "assistant" {
        let content = msg.content.trim();
        if content.is_empty() {
            return None;
        }
        let title = msg
            .metadata_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| {
                v.get("title")
                    .and_then(|t| t.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            });
        let markdown = match title {
            Some(t) => format!("**{}**\n\n{}", t, content),
            None => content.to_string(),
        };
        return Some(CaptainConnectorMessage {
            markdown,
            options: Vec::new(),
        });
    }

    if msg.role == "tool" {
        let parsed = crate::activity::parse_ask_question_payload(&msg.content)?;
        let questions = parsed
            .as_array()
            .or_else(|| parsed.get("questions").and_then(|v| v.as_array()))?;
        let first = questions.first()?;
        let question = first
            .get("question")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let header = first
            .get("header")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut lines = Vec::new();
        if let Some(h) = header {
            lines.push(format!("**{}**", h));
        }
        lines.push(question.to_string());
        let mut options = Vec::new();
        if let Some(opts) = first.get("options").and_then(|v| v.as_array()) {
            if !opts.is_empty() {
                lines.push(String::new());
                for (idx, opt) in opts.iter().enumerate() {
                    if let Some(label) = opt
                        .get("label")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let desc = opt
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        match desc {
                            Some(d) => lines.push(format!("{}. **{}** — {}", idx + 1, label, d)),
                            None => lines.push(format!("{}. **{}**", idx + 1, label)),
                        }
                        options.push(CaptainAskOption {
                            label: label.to_string(),
                            description: desc.map(String::from),
                        });
                    }
                }
            }
        }
        return Some(CaptainConnectorMessage {
            markdown: lines.join("\n"),
            options,
        });
    }

    None
}

/// Format a tool-curated visible Captain message (`captain_post_message` or `captain_ask_user`)
/// into clean Markdown suitable for external messaging connectors (Telegram, etc.).
pub fn format_captain_message_for_connector(msg: &Message) -> Option<String> {
    format_captain_message_for_connector_with_options(msg).map(|m| m.markdown)
}

pub fn milestone_looks_like_needs_attention(
    title: Option<&str>,
    content: &str,
    has_suggested_actions: bool,
) -> bool {
    if has_suggested_actions {
        return true;
    }
    let mut combined = String::new();
    if let Some(t) = title {
        combined.push_str(t);
        combined.push('\n');
    }
    combined.push_str(content);
    let lower = combined.to_ascii_lowercase();
    if lower.contains('?') {
        return true;
    }
    const HANDOFF_CUES: &[&str] = &[
        "ready to merge",
        "ready for merge",
        "merge into",
        "open a pr",
        "open pr",
        "create a pr",
        "pull request",
        "ready for review",
        "please review",
        "your approval",
        "let me know if",
        "would you like",
        "want me to",
        "how would you like",
        "shall i",
        "should i",
    ];
    HANDOFF_CUES.iter().any(|cue| lower.contains(cue))
}

pub async fn list_active_delegations_for_project_captain(
    db: &Db,
    project_captain_session_id: &str,
) -> Vec<CaptainDelegation> {
    sqlx::query_as::<_, CaptainDelegation>(
        "SELECT * FROM captain_delegations
         WHERE project_captain_session_id = ? AND status = ?
         ORDER BY updated_at DESC, created_at DESC, rowid DESC",
    )
    .bind(project_captain_session_id)
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .fetch_all(db)
    .await
    .unwrap_or_default()
}

/// Bubble a milestone, completion, or blocker event from a delegated Project Captain
/// back up to its delegating Workspace Captain(s) via `[Captain Event Batch]`.
pub async fn rollup_project_captain_event(
    db: &Db,
    acp_manager: &AcpSessionManager,
    acp_weak: Option<Weak<AcpSessionManager>>,
    sink: Option<&Arc<dyn EventSink>>,
    project_captain_session_id: &str,
    event_kind: CaptainChildEventKind,
    summary: Option<String>,
    new_delegation_status: Option<&str>,
) -> usize {
    let delegations = list_active_delegations_for_project_captain(db, project_captain_session_id).await;
    if delegations.is_empty() {
        return 0;
    }

    let Ok(pc_session) = crate::service::get_session(db, project_captain_session_id.to_string()).await
    else {
        return 0;
    };

    let project_name = match pc_session.project_id.as_deref() {
        Some(pid) => sqlx::query_scalar::<_, String>("SELECT name FROM projects WHERE id = ? LIMIT 1")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten(),
        None => None,
    };

    let now = Utc::now().to_rfc3339();
    let mut notified_captains: HashSet<String> = HashSet::new();

    for del in delegations {
        if let Some(next_status) = new_delegation_status {
            let _ = sqlx::query(
                "UPDATE captain_delegations SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            )
            .bind(next_status)
            .bind(&del.id)
            .execute(db)
            .await;
        }
        if !notified_captains.insert(del.workspace_captain_session_id.clone()) {
            continue;
        }
        if !is_captain_session(db, &del.workspace_captain_session_id).await {
            continue;
        }

        emit_captain_child_event(
            sink,
            CaptainChildEventPayload {
                captain_session_id: del.workspace_captain_session_id.clone(),
                child_session_id: pc_session.id.clone(),
                child_title: pc_session.title.clone(),
                project_id: pc_session.project_id.clone(),
                project_name: project_name.clone(),
                worktree_branch: pc_session.worktree_branch.clone(),
                event_kind: event_kind.ui_event_kind().to_string(),
                summary: summary.clone(),
                timestamp: now.clone(),
            },
        );

        acp_manager
            .captain_manager
            .enqueue_child_event_opt_flush_durable(
                db.clone(),
                acp_weak.clone(),
                sink.cloned(),
                CaptainPendingChildEvent {
                    captain_session_id: del.workspace_captain_session_id,
                    child_session_id: pc_session.id.clone(),
                    child_title: pc_session.title.clone(),
                    project_id: pc_session.project_id.clone(),
                    project_name: project_name.clone(),
                    worktree_branch: pc_session.worktree_branch.clone(),
                    event_kind,
                    summary: summary.clone(),
                    timestamp: now.clone(),
                    requeue_on_loop_guard: false,
                },
            )
            .await;
    }

    if !notified_captains.is_empty() {
        acp_manager
            .captain_manager
            .mark_rollup_emitted_in_turn(project_captain_session_id);
    }
    notified_captains.len()
}

/// Called when a Project Captain finishes a turn and transitions to `Idle` (zero active
/// nested children, no pending questions/permissions). If it has an active delegation and
/// has not already rolled up a milestone/blocker in this turn, bubble a completion rollup
/// up to the delegating Workspace Captain.
pub async fn rollup_project_captain_completion_if_needed(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    project_captain_session_id: &str,
) {
    if acp_manager
        .captain_manager
        .rollup_emitted_in_turn(project_captain_session_id)
    {
        return;
    }
    let delegations = list_active_delegations_for_project_captain(db, project_captain_session_id).await;
    if delegations.is_empty() {
        return;
    }
    let preview = fetch_latest_visible_assistant_preview(db, project_captain_session_id)
        .await
        .unwrap_or_else(|| "Delegated work completed".to_string());
    let _ = rollup_project_captain_event(
        db,
        acp_manager,
        Some(Arc::downgrade(acp_manager)),
        sink,
        project_captain_session_id,
        CaptainChildEventKind::ProjectCaptainMilestone,
        Some(preview),
        Some(CAPTAIN_DELEGATION_STATUS_COMPLETED),
    )
    .await;
}

pub async fn handle_captain_post_message(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    handle_captain_post_message_inner(db, acp_manager, None, sink, session_id, args).await
}

pub async fn handle_captain_post_message_with_arc(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    handle_captain_post_message_inner(
        db,
        acp_manager,
        Some(Arc::downgrade(acp_manager)),
        sink,
        session_id,
        args,
    )
    .await
}

async fn handle_captain_post_message_inner(
    db: &Db,
    acp_manager: &AcpSessionManager,
    acp_weak: Option<Weak<AcpSessionManager>>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'content'."))?;
    let kind = args
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("update");
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let related_session_ids: Vec<String> = args
        .get("relatedSessionIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let explicit_needs_attention = args.get("needsAttention").and_then(Value::as_bool);
    let suggested_actions: Vec<CaptainSuggestedAction> = args
        .get("suggestedActions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let label = obj
                        .get("label")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?
                        .to_string();
                    let prompt = obj
                        .get("prompt")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?
                        .to_string();
                    Some(CaptainSuggestedAction { label, prompt })
                })
                .collect()
        })
        .unwrap_or_default();
    let workstream_status = crate::models::normalize_workstream_status(
        args.get("workstreamStatus").and_then(Value::as_str),
    )
    .map_err(AppControlError::invalid_params)?;

    let is_milestone = kind.eq_ignore_ascii_case("milestone");
    let is_alert = kind.eq_ignore_ascii_case("alert");
    let effective_needs_attention = if is_milestone {
        match explicit_needs_attention {
            Some(v) => v,
            None => milestone_looks_like_needs_attention(
                title,
                content,
                !suggested_actions.is_empty(),
            ),
        }
    } else if is_alert {
        explicit_needs_attention.unwrap_or(true)
    } else {
        explicit_needs_attention.unwrap_or(false)
    };

    let turn_kind = acp_manager
        .captain_manager
        .current_turn_info(session_id)
        .map(|(_, k)| k.as_str().to_string());

    let mut meta = Map::new();
    meta.insert("captainMessageKind".to_string(), json!(kind));
    if let Some(t) = title {
        meta.insert("title".to_string(), json!(t));
    }
    if !related_session_ids.is_empty() {
        meta.insert("relatedSessionIds".to_string(), json!(related_session_ids));
    }
    if is_milestone || is_alert || explicit_needs_attention.is_some() {
        meta.insert("needsAttention".to_string(), json!(effective_needs_attention));
    }
    if !suggested_actions.is_empty() {
        meta.insert("suggestedActions".to_string(), json!(suggested_actions));
    }
    if let Some(ref ws_status) = workstream_status {
        meta.insert("workstreamStatus".to_string(), json!(ws_status));
    }
    if let Some(tk) = turn_kind {
        meta.insert("turnKind".to_string(), json!(tk));
    }
    let metadata_json = serde_json::to_string(&Value::Object(meta.clone()))
        .map_err(|e| AppControlError::internal(format!("Failed to serialize metadata: {}", e)))?;

    let mut msg = crate::service::create_message_with_visibility(
        db,
        session_id,
        "assistant",
        content,
        "[]",
        MESSAGE_VISIBILITY_VISIBLE,
        Some(&metadata_json),
    )
    .await
    .map_err(AppControlError::internal)?;

    // Persist workstream_status onto related workstreams when provided
    let mut affected_projects: HashSet<String> = HashSet::new();
    if let Some(ref ws_status) = workstream_status {
        for rid in &related_session_ids {
            let res = sqlx::query("UPDATE sessions SET workstream_status = ? WHERE id = ?")
                .bind(ws_status)
                .bind(rid)
                .execute(db)
                .await;
            if let Ok(r) = res {
                if r.rows_affected() > 0 {
                    if let Ok(Some(Some(pid))) = sqlx::query_scalar::<_, Option<String>>(
                        "SELECT project_id FROM sessions WHERE id = ?",
                    )
                    .bind(rid)
                    .fetch_optional(db)
                    .await
                    {
                        affected_projects.insert(pid);
                    }
                }
            }
        }
    }

    // Route milestone and alert messages to the Unified Inbox as Notifications
    let mut notification_id: Option<String> = None;
    if is_milestone || is_alert {
        let mut resolved_project_id: Option<String> =
            sqlx::query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
                .bind(session_id)
                .fetch_optional(db)
                .await
                .ok()
                .flatten()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

        if resolved_project_id.is_none() {
            for rid in &related_session_ids {
                if let Ok(Some(Some(pid))) = sqlx::query_scalar::<_, Option<String>>(
                    "SELECT project_id FROM sessions WHERE id = ?",
                )
                .bind(rid)
                .fetch_optional(db)
                .await
                {
                    let trimmed = pid.trim();
                    if !trimmed.is_empty() {
                        resolved_project_id = Some(trimmed.to_string());
                        break;
                    }
                }
            }
        }

        let default_title = if is_milestone {
            "Captain Milestone"
        } else {
            "Captain Alert"
        };
        let notif_title = title
            .map(|t| t.to_string())
            .or_else(|| {
                content
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .map(|l| truncate_preview(l, 120))
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_title.to_string());
        let notif_body = truncate_preview(content, 500);
        let urgency = if effective_needs_attention {
            crate::notifications::NOTIFICATION_URGENCY_ACTION_NEEDED
        } else {
            crate::notifications::NOTIFICATION_URGENCY_INFO
        };
        let notif_kind = if is_milestone {
            crate::notifications::NOTIFICATION_KIND_CAPTAIN_MILESTONE
        } else {
            crate::notifications::NOTIFICATION_KIND_ERROR
        };

        let mut action_payload = Map::new();
        action_payload.insert("captainSessionId".to_string(), json!(session_id));
        action_payload.insert("messageId".to_string(), json!(msg.id));
        action_payload.insert("captainMessageKind".to_string(), json!(kind));
        if !related_session_ids.is_empty() {
            action_payload.insert("relatedSessionIds".to_string(), json!(related_session_ids));
        }
        if !suggested_actions.is_empty() {
            action_payload.insert("suggestedActions".to_string(), json!(suggested_actions));
        }
        if let Some(ref ws_status) = workstream_status {
            action_payload.insert("workstreamStatus".to_string(), json!(ws_status));
        }
        action_payload.insert("needsAttention".to_string(), json!(effective_needs_attention));
        let action_payload_json = serde_json::to_string(&Value::Object(action_payload)).ok();

        if let Ok(notif) = crate::notifications::create_notification(
            db,
            sink,
            crate::notifications::CreateNotificationInput {
                project_id: resolved_project_id.clone(),
                session_id: Some(session_id.to_string()),
                kind: Some(notif_kind.to_string()),
                urgency: Some(urgency.to_string()),
                title: notif_title,
                body: Some(notif_body),
                action_payload_json,
            },
        )
        .await
        {
            if let Some(ref pid) = notif.project_id {
                affected_projects.insert(pid.clone());
            }
            meta.insert("notificationId".to_string(), json!(notif.id));
            if let Ok(updated_metadata_json) = serde_json::to_string(&Value::Object(meta)) {
                let _ = sqlx::query("UPDATE messages SET metadata_json = ? WHERE id = ?")
                    .bind(&updated_metadata_json)
                    .bind(&msg.id)
                    .execute(db)
                    .await;
                msg.metadata_json = Some(updated_metadata_json);
            }
            notification_id = Some(notif.id);
        }
    }

    for pid in affected_projects {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, &pid).await;
    }

    acp_manager.captain_manager.mark_comms_tool_called(session_id);
    emit_captain_message(sink, session_id, msg.clone());

    // Upward rollup for delegated Project Captains posting milestone / summary / alert messages.
    let should_rollup = kind.eq_ignore_ascii_case("milestone")
        || kind.eq_ignore_ascii_case("summary")
        || kind.eq_ignore_ascii_case("alert");
    if should_rollup {
        let is_alert_or_failed = kind.eq_ignore_ascii_case("alert")
            || workstream_status.as_deref() == Some(crate::models::WORKSTREAM_STATUS_FAILED);
        let rollup_kind = if is_alert_or_failed {
            CaptainChildEventKind::ProjectCaptainBlocker
        } else {
            CaptainChildEventKind::ProjectCaptainMilestone
        };
        let next_delegation_status = match workstream_status.as_deref() {
            Some(crate::models::WORKSTREAM_STATUS_FAILED) => Some(CAPTAIN_DELEGATION_STATUS_FAILED),
            Some(crate::models::WORKSTREAM_STATUS_READY)
            | Some(crate::models::WORKSTREAM_STATUS_MERGED) => {
                Some(CAPTAIN_DELEGATION_STATUS_COMPLETED)
            }
            _ if kind.eq_ignore_ascii_case("milestone") => {
                Some(CAPTAIN_DELEGATION_STATUS_COMPLETED)
            }
            _ => None,
        };
        let summary_body = match title {
            Some(t) => format!("[{}] {}: {}", kind, t, content),
            None => format!("[{}] {}", kind, content),
        };
        let _ = rollup_project_captain_event(
            db,
            acp_manager,
            acp_weak,
            sink,
            session_id,
            rollup_kind,
            Some(truncate_preview(&summary_body, 360)),
            next_delegation_status,
        )
        .await;
    }

    let mut response = json!({
        "messageId": msg.id,
        "kind": kind,
        "createdAt": msg.created_at,
    });
    if let Some(nid) = notification_id {
        if let Some(obj) = response.as_object_mut() {
            obj.insert("notificationId".to_string(), json!(nid));
        }
    }
    Ok(response)
}

pub async fn handle_captain_ask_user(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    handle_captain_ask_user_inner(db, acp_manager, None, sink, session_id, args).await
}

pub async fn handle_captain_ask_user_with_arc(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    handle_captain_ask_user_inner(
        db,
        acp_manager,
        Some(Arc::downgrade(acp_manager)),
        sink,
        session_id,
        args,
    )
    .await
}

/// Structured question tool handler for planning sessions. Uses the same
/// synthetic `ask_question` tool message + pending question plumbing as
/// Captain, but skips Captain-only side effects (captain manager state,
/// Captain events, inbox/activity nudges, and parent-Captain rollups).
pub async fn handle_planning_ask_user(
    db: &Db,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    if !is_planning_session(db, session_id).await {
        return Err(AppControlError::permission_denied(
            "ask_user is only available in planning sessions.",
        ));
    }
    let msg = create_ask_question_message(db, session_id, args, None, None).await?;
    Ok(json!({
        "messageId": msg.id,
        "status": "awaiting_user_reply",
    }))
}

async fn create_ask_question_message(
    db: &Db,
    session_id: &str,
    args: &Map<String, Value>,
    related_session_id: Option<&str>,
    turn_kind: Option<String>,
) -> Result<Message, AppControlError> {
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'question'."))?;
    let header = args
        .get("header")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let multi_select = args
        .get("multiSelect")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let options = args
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut q_obj = Map::new();
    if let Some(h) = header {
        q_obj.insert("header".to_string(), json!(h));
    }
    q_obj.insert("question".to_string(), json!(question));
    if !options.is_empty() {
        q_obj.insert("options".to_string(), Value::Array(options));
    }
    q_obj.insert("multiSelect".to_string(), json!(multi_select));

    let raw_input_val = json!({
        "questions": [Value::Object(q_obj)]
    });
    let command_str = serde_json::to_string(&raw_input_val).unwrap_or_default();
    let tool_payload = json!({
        "toolCallId": Uuid::new_v4().to_string(),
        "name": "ask_question",
        "title": "ask_question",
        "status": "in_progress",
        "kind": "other",
        "command": command_str,
        "rawInput": raw_input_val
    });
    let content_json = serde_json::to_string(&tool_payload)
        .map_err(|e| AppControlError::internal(format!("Failed to serialize question: {}", e)))?;

    let mut meta = Map::new();
    meta.insert("captainMessageKind".to_string(), json!("question"));
    if let Some(rid) = related_session_id {
        meta.insert("relatedSessionId".to_string(), json!(rid));
    }
    if let Some(tk) = turn_kind {
        meta.insert("turnKind".to_string(), json!(tk));
    }
    let metadata_json = serde_json::to_string(&Value::Object(meta))
        .map_err(|e| AppControlError::internal(format!("Failed to serialize metadata: {}", e)))?;

    crate::service::create_message_with_visibility(
        db,
        session_id,
        "tool",
        &content_json,
        "[]",
        MESSAGE_VISIBILITY_VISIBLE,
        Some(&metadata_json),
    )
    .await
    .map_err(AppControlError::internal)
}

async fn handle_captain_ask_user_inner(
    db: &Db,
    acp_manager: &AcpSessionManager,
    acp_weak: Option<Weak<AcpSessionManager>>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let related_session_id = args
        .get("relatedSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let header = args
        .get("header")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'question'."))?;

    let turn_kind = acp_manager
        .captain_manager
        .current_turn_info(session_id)
        .map(|(_, k)| k.as_str().to_string());

    let msg = create_ask_question_message(
        db,
        session_id,
        args,
        related_session_id,
        turn_kind,
    )
    .await?;

    acp_manager.captain_manager.mark_comms_tool_called(session_id);
    emit_captain_message(sink, session_id, msg.clone());

    let active_children = count_active_captain_children(db, acp_manager, session_id).await;
    let status = acp_manager.captain_manager.set_status(
        session_id,
        CaptainState::AwaitingUser,
        "Waiting for your reply".to_string(),
        active_children,
    );
    emit_captain_status(sink, status);

    let project_id: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .flatten();
    crate::notifications::emit_inbox_updated(
        sink,
        "question_asked",
        project_id.as_deref(),
        Some(session_id),
    );
    if let Some(ref pid) = project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink, pid).await;
    }

    // Upward blocker rollup for delegated Project Captains asking a blocking question.
    let blocker_summary = match header {
        Some(h) => format!("[blocker] {}: {}", h, question),
        None => format!("[blocker] {}", question),
    };
    let _ = rollup_project_captain_event(
        db,
        acp_manager,
        acp_weak,
        sink,
        session_id,
        CaptainChildEventKind::ProjectCaptainBlocker,
        Some(truncate_preview(&blocker_summary, 360)),
        None,
    )
    .await;

    Ok(json!({
        "messageId": msg.id,
        "status": "awaiting_user_reply",
    }))
}

/// Non-destructively dismiss, restore, or update the lifecycle status of one or more
/// child workstreams owned by the calling Captain session. Never deletes sessions or
/// chat history.
pub async fn handle_captain_manage_workstream(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    captain_session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    if !is_captain_session(db, captain_session_id).await {
        return Err(AppControlError::permission_denied(
            "Captain workstream actions are only available in Captain sessions.",
        ));
    }

    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    if !matches!(
        action,
        "dismiss_workstream" | "restore_workstream" | "set_workstream_status"
    ) {
        return Err(AppControlError::invalid_params(format!(
            "Unsupported workstream action '{}'. Expected 'dismiss_workstream', 'restore_workstream', or 'set_workstream_status'.",
            action
        )));
    }

    let mut target_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(single) = args
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if seen.insert(single.to_string()) {
            target_ids.push(single.to_string());
        }
    }
    if let Some(ids_val) = args.get("sessionIds") {
        if !ids_val.is_null() {
            let arr = ids_val.as_array().ok_or_else(|| {
                AppControlError::invalid_params("'sessionIds' must be an array of strings.")
            })?;
            for item in arr {
                let s = item
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppControlError::invalid_params(
                            "'sessionIds' items must be non-empty strings.",
                        )
                    })?;
                if seen.insert(s.to_string()) {
                    target_ids.push(s.to_string());
                }
            }
        }
    }
    if target_ids.is_empty() {
        return Err(AppControlError::invalid_params(
            "Provide 'sessionId' or a non-empty 'sessionIds' array.",
        ));
    }

    let normalized_status = if action == "set_workstream_status" {
        let raw_status = args
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppControlError::invalid_params(
                    "Missing required 'status' ('ready', 'merged', or 'failed') for set_workstream_status.",
                )
            })?;
        let norm = crate::models::normalize_workstream_status(Some(raw_status))
            .map_err(AppControlError::invalid_params)?
            .ok_or_else(|| {
                AppControlError::invalid_params(
                    "Missing required 'status' ('ready', 'merged', or 'failed') for set_workstream_status.",
                )
            })?;
        Some(norm)
    } else {
        None
    };

    // Validate all target sessions upfront (existence + strict Captain child ownership)
    // before mutating any rows so batch calls are fail-fast.
    for tid in &target_ids {
        if tid == captain_session_id {
            return Err(AppControlError::permission_denied(
                "Cannot manage the calling Captain session itself as a child workstream.",
            ));
        }
        let session = crate::service::get_session(db, tid.clone())
            .await
            .map_err(|_| {
                AppControlError::not_found(format!("Workstream session '{}' not found.", tid))
            })?;
        let is_child = session
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .map(|pid| pid == captain_session_id)
            .unwrap_or(false);
        if !is_child {
            return Err(AppControlError::permission_denied(format!(
                "Session '{}' is not a child workstream of this Captain session.",
                tid
            )));
        }
    }

    let mut updated_sessions: Vec<Session> = Vec::with_capacity(target_ids.len());
    for tid in &target_ids {
        let updated = match action {
            "dismiss_workstream" => dismiss_captain_workstream(db, acp_manager, sink, tid)
                .await
                .map_err(AppControlError::action_failed)?,
            "restore_workstream" => restore_captain_workstream(db, acp_manager, sink, tid)
                .await
                .map_err(AppControlError::action_failed)?,
            "set_workstream_status" => set_captain_workstream_status(
                db,
                acp_manager,
                sink,
                tid,
                normalized_status.as_deref(),
            )
            .await
            .map_err(AppControlError::action_failed)?,
            _ => unreachable!(),
        };
        updated_sessions.push(updated);
    }

    crate::app_control::workspace::emit_app_control_changed(sink, "sessions");

    let workstreams: Vec<Value> = updated_sessions
        .iter()
        .map(|s| {
            json!({
                "sessionId": s.id,
                "title": s.title,
                "workstreamStatus": s.workstream_status,
                "dismissedAt": s.workstream_dismissed_at.map(|dt| dt.to_rfc3339()),
            })
        })
        .collect();

    let count = updated_sessions.len();
    match action {
        "dismiss_workstream" => Ok(json!({
            "action": action,
            "dismissedCount": count,
            "sessionIds": target_ids,
            "workstreams": workstreams,
        })),
        "restore_workstream" => Ok(json!({
            "action": action,
            "restoredCount": count,
            "sessionIds": target_ids,
            "workstreams": workstreams,
        })),
        "set_workstream_status" => Ok(json!({
            "action": action,
            "status": normalized_status,
            "updatedCount": count,
            "sessionIds": target_ids,
            "workstreams": workstreams,
        })),
        _ => unreachable!(),
    }
}

fn spawn_delegated_captain_turn(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    project_captain_id: String,
    prompt: String,
) {
    tokio::spawn(async move {
        let _ = crate::service::send_captain_turn(
            sink,
            &db,
            &acp_manager,
            project_captain_id,
            prompt,
            None,
            CaptainTurnKind::UserInitiated,
        )
        .await;
    });
}

pub async fn handle_captain_delegate_to_project(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let caller = crate::service::get_session(db, session_id.to_string())
        .await
        .map_err(AppControlError::internal)?;

    if !caller.session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN) {
        return Err(AppControlError::permission_denied(
            "captain_delegate_to_project is only available in Captain sessions.",
        ));
    }

    // Strict 1-level hierarchy guard: ONLY a Workspace-Wide Captain (project_id IS NULL) may delegate.
    if caller
        .project_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        return Err(AppControlError::permission_denied(
            "captain_delegate_to_project is only available to Workspace-Wide Captains. Project Captains cannot delegate to other Captains.",
        ));
    }

    let project_query = args
        .get("projectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            args.get("projectName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            AppControlError::invalid_params("Missing required 'projectId' or 'projectName'.")
        })?;

    let goal = args
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            args.get("task")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'goal' or 'task'."))?;

    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let focus = args
        .get("focus")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let project = crate::app_control::workspace::resolve_project(db, project_query).await?;

    // Find or lazily create the target project's Captain session (keeping parent_session_id = NULL).
    let (project_captain, created) =
        match find_latest_captain_session(db, Some(&project.id))
            .await
            .map_err(AppControlError::internal)?
        {
            Some(existing) => (existing, false),
            None => {
                let cap_title = format!("{} Captain", project.name);
                let agent_conn_id = project
                    .default_agent_connection_id
                    .clone()
                    .or_else(|| caller.agent_connection_id.clone());
                let created_session = crate::service::create_session_with_worker_and_kind(
                    db,
                    Some(project.id.clone()),
                    cap_title,
                    agent_conn_id,
                    None,
                    Some(SESSION_KIND_CAPTAIN.to_string()),
                )
                .await
                .map_err(AppControlError::internal)?;
                (created_session, true)
            }
        };

    // Supersede any prior active delegation for this (workspace_captain, project_captain) pair.
    let _ = sqlx::query(
        "UPDATE captain_delegations
         SET status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE workspace_captain_session_id = ?
           AND project_captain_session_id = ?
           AND status = ?",
    )
    .bind(CAPTAIN_DELEGATION_STATUS_SUPERSEDED)
    .bind(&caller.id)
    .bind(&project_captain.id)
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .execute(db)
    .await;

    let delegation_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO captain_delegations (
            id, workspace_captain_session_id, project_captain_session_id,
            project_id, title, goal, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&delegation_id)
    .bind(&caller.id)
    .bind(&project_captain.id)
    .bind(&project.id)
    .bind(title)
    .bind(goal)
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| AppControlError::internal(format!("Failed to record delegation: {}", e)))?;

    let _ = clear_workstream_dismissed_if_needed(db, &project_captain.id).await;

    // Notify the Workspace Captain's frontend that its workstream list changed,
    // both when the Project Captain was newly created and when it was reused.
    emit_captain_child_event(
        sink,
        CaptainChildEventPayload {
            captain_session_id: caller.id.clone(),
            child_session_id: project_captain.id.clone(),
            child_title: project_captain.title.clone(),
            project_id: Some(project.id.clone()),
            project_name: Some(project.name.clone()),
            worktree_branch: project_captain.worktree_branch.clone(),
            event_kind: "created".to_string(),
            summary: None,
            timestamp: Utc::now().to_rfc3339(),
        },
    );

    // Build delegated prompt for the Project Captain.
    let mut prompt_lines = vec![format!(
        "[Workspace Captain Delegation] (from Workspace Captain sessionId={})",
        caller.id
    )];
    if let Some(t) = title {
        prompt_lines.push(format!("Title: {}", t));
    }
    if let Some(f) = focus {
        prompt_lines.push(format!("Focus: {}", f));
    }
    prompt_lines.push(String::new());
    prompt_lines.push(goal.to_string());
    prompt_lines.push(String::new());
    prompt_lines.push(
        "Coordinate this goal within your project using child workstreams as appropriate. \
         Report key milestones, completion summaries, or alerts via captain_post_message \
         (kind='milestone'/'summary'/'alert') and escalate true blockers via captain_ask_user — \
         they will automatically roll up to the Workspace Captain."
            .to_string(),
    );
    let delegated_prompt = prompt_lines.join("\n");

    let msg_meta = json!({
        "delegatedByCaptainId": caller.id,
        "delegationId": delegation_id,
        "title": title,
        "renderMarkdown": true,
    })
    .to_string();
    let _ = crate::service::create_message_with_visibility(
        db,
        &project_captain.id,
        "user",
        &delegated_prompt,
        "[]",
        MESSAGE_VISIBILITY_VISIBLE,
        Some(&msg_meta),
    )
    .await;

    // Dispatch asynchronously to the Project Captain session via a non-async helper
    // so rustc's opaque-type Send checker does not form a cycle with AppControlMcpServer.
    spawn_delegated_captain_turn(
        sink.cloned(),
        db.clone(),
        Arc::clone(acp_manager),
        project_captain.id.clone(),
        delegated_prompt,
    );

    if let Some((turn_id, turn_kind)) = acp_manager.captain_manager.current_turn_info(&caller.id) {
        emit_captain_trace(
            sink,
            &acp_manager.captain_manager,
            CaptainInternalTraceEvent {
                session_id: caller.id.clone(),
                turn_id,
                turn_kind,
                trace_type: "delegation".to_string(),
                summary: format!(
                    "Delegated to {} Captain ({})",
                    project.name, project_captain.id
                ),
                payload: json!({
                    "delegationId": delegation_id,
                    "projectId": project.id,
                    "projectName": project.name,
                    "projectCaptainSessionId": project_captain.id,
                    "created": created,
                }),
                timestamp: Utc::now().to_rfc3339(),
            },
        );
    }

    crate::activity::emit_project_activity_updated(db, acp_manager, sink, &project.id).await;

    Ok(json!({
        "delegationId": delegation_id,
        "workspaceCaptainSessionId": caller.id,
        "projectCaptainSessionId": project_captain.id,
        "projectId": project.id,
        "projectName": project.name,
        "created": created,
        "status": "dispatched",
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainMemorySavedEvent {
    pub session_id: String,
    pub memory_id: String,
    pub content: String,
    pub scope: crate::memory::MemoryScope,
    pub source: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainRolloverResult {
    pub session: Session,
    pub reparented_workstream_ids: Vec<String>,
    pub saved_memories: Vec<CaptainMemorySavedEvent>,
}

pub fn emit_captain_memory_saved(
    sink: Option<&Arc<dyn EventSink>>,
    event: CaptainMemorySavedEvent,
) {
    let Some(s) = sink else {
        return;
    };
    if let Ok(val) = serde_json::to_value(&event) {
        s.emit("captain-memory-saved", val);
    }
}

/// Compute rounded context window usage percentage clamped to `0..=100`.
pub fn compute_context_percent(
    context_used: Option<i64>,
    context_size: Option<i64>,
) -> Option<i64> {
    match (context_used, context_size) {
        (Some(used), Some(size)) if size > 0 => {
            let clamped_used = used.max(0);
            let pct = ((clamped_used as f64 / size as f64) * 100.0).round() as i64;
            Some(pct.clamp(0, 100))
        }
        _ => None,
    }
}

/// Format the `<workspace_state>` context pressure summary line.
/// Returns `None` when no turns have been recorded and context usage is unknown.
pub fn format_workspace_context_line(turns: i64, context_percent: Option<i64>) -> Option<String> {
    let safe_turns = turns.max(0);
    if safe_turns == 0 && context_percent.is_none() {
        return None;
    }
    match context_percent {
        Some(pct) => Some(format!(
            "Context: ~{} turns · ~{}% of window",
            safe_turns,
            pct.clamp(0, 100)
        )),
        None => Some(format!("Context: ~{} turns", safe_turns)),
    }
}

/// Build a compact, deterministic `<workspace_state>` block from SQLite/runtime
/// state so Captain always sees active workstreams, pending attention items, and
/// workspace projects without relying on conversation history or burning a tool call.
async fn has_pending_session_permission(
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> bool {
    let perms = acp_manager.pending_permissions.lock().await;
    perms.values().any(|p| {
        p.session_id == session_id
            || p.event_payload
                .get("sessionId")
                .and_then(|v| v.as_str())
                == Some(session_id)
    })
}

pub async fn build_captain_live_workspace_state(
    db: &Db,
    session: &Session,
    acp_manager: Option<&AcpSessionManager>,
) -> String {
    let projects: Vec<(String, String)> = sqlx::query_as::<_, (String, String)>(
        "SELECT id, name FROM projects ORDER BY sort_order ASC, name ASC LIMIT 25",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();
    let project_names: HashMap<String, String> = projects.iter().cloned().collect();

    let children: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT id, title, project_id, worktree_branch FROM sessions WHERE parent_session_id = ? AND LOWER(session_kind) != ? ORDER BY updated_at DESC LIMIT 12",
    )
    .bind(&session.id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let active_turns: HashSet<String> = if let Some(mgr) = acp_manager {
        let mut set: HashSet<String> = mgr
            .active_turns
            .lock()
            .ok()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default();
        set.extend(mgr.workstream_governor.in_flight_session_ids());
        set
    } else {
        HashSet::new()
    };
    let queued_by_session: HashMap<String, crate::workstream_governor::QueuedWorkstreamSummary> =
        acp_manager
            .map(|mgr| mgr.workstream_governor.queued_by_session())
            .unwrap_or_default();

    // Batch-load pending questions and pending permissions once instead of per-child N+1 queries.
    let pending_q_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT session_id FROM pending_session_questions",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();

    let (pending_perm_sessions, pending_perm_by_parent): (HashSet<String>, HashMap<String, usize>) =
        if let Some(mgr) = acp_manager {
            let perms = mgr.pending_permissions.lock().await;
            let mut by_session = HashSet::with_capacity(perms.len());
            let mut by_parent: HashMap<String, usize> = HashMap::new();
            for p in perms.values() {
                by_session.insert(p.session_id.clone());
                if let Some(parent_id) = p
                    .event_payload
                    .get("parentSessionId")
                    .and_then(|v| v.as_str())
                {
                    *by_parent.entry(parent_id.to_string()).or_insert(0) += 1;
                }
            }
            (by_session, by_parent)
        } else {
            (HashSet::new(), HashMap::new())
        };

    // Batch-load latest teamwork run + tasks for the up to 12 direct children in 2 queries.
    let mut latest_tw_run_by_child: HashMap<String, (String, String)> = HashMap::new();
    let mut tw_tasks_by_run: HashMap<String, Vec<(String, Option<String>)>> = HashMap::new();
    if !children.is_empty() {
        let placeholders = vec!["?"; children.len()].join(", ");
        let runs_sql = format!(
            "SELECT id, session_id, status FROM teamwork_runs WHERE session_id IN ({}) ORDER BY created_at DESC, rowid DESC",
            placeholders
        );
        let mut q = sqlx::query_as::<_, (String, String, String)>(&runs_sql);
        for (cid, _, _, _) in &children {
            q = q.bind(cid);
        }
        let run_rows = q.fetch_all(db).await.unwrap_or_default();
        for (run_id, sid, status) in run_rows {
            latest_tw_run_by_child
                .entry(sid)
                .or_insert((run_id, status));
        }

        if !latest_tw_run_by_child.is_empty() {
            let run_ids: Vec<&str> = latest_tw_run_by_child
                .values()
                .map(|(rid, _)| rid.as_str())
                .collect();
            let task_placeholders = vec!["?"; run_ids.len()].join(", ");
            let tasks_sql = format!(
                "SELECT run_id, status, worker_session_id FROM teamwork_tasks WHERE run_id IN ({})",
                task_placeholders
            );
            let mut tq = sqlx::query_as::<_, (String, String, Option<String>)>(&tasks_sql);
            for rid in &run_ids {
                tq = tq.bind(*rid);
            }
            let task_rows = tq.fetch_all(db).await.unwrap_or_default();
            for (run_id, status, worker_session_id) in task_rows {
                tw_tasks_by_run
                    .entry(run_id)
                    .or_default()
                    .push((status, worker_session_id));
            }
        }
    }

    let mut pending_attention_lines: Vec<String> = Vec::new();
    let mut workstream_lines: Vec<String> = Vec::new();

    for (cid, title, pid, branch) in &children {
        let queued_info = queued_by_session.get(cid);
        let latest_tw_info = latest_tw_run_by_child.get(cid).map(|(run_id, status)| {
            let tasks = tw_tasks_by_run
                .get(run_id)
                .map(|v| v.as_slice())
                .unwrap_or(&[]);
            (run_id.as_str(), status.as_str(), tasks)
        });

        let mut has_perm = pending_perm_sessions.contains(cid);
        let mut has_q = pending_q_sessions.contains(cid);

        let mut tw_is_active = false;
        let mut tw_awaiting_approval = false;
        let mut tw_failed_or_blocked = false;

        if let Some((_run_id, st, tasks)) = latest_tw_info {
            tw_is_active = matches!(st, "planning" | "running" | "synthesizing");
            tw_awaiting_approval = matches!(st, "awaiting_approval" | "awaiting_gate");
            let has_blocked_task = tasks.iter().any(|(s, _)| s == "blocked");
            let has_failed_task = tasks.iter().any(|(s, _)| s == "failed");
            tw_failed_or_blocked = matches!(st, "failed" | "blocked")
                || (!matches!(st, "completed" | "cancelled")
                    && (has_blocked_task || (st == "paused" && has_failed_task)));

            if tw_is_active {
                for (_, worker_sid) in tasks {
                    if let Some(wsid) = worker_sid
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if !has_perm && pending_perm_sessions.contains(wsid) {
                            has_perm = true;
                        }
                        if !has_q && pending_q_sessions.contains(wsid) {
                            has_q = true;
                        }
                    }
                }
            }
        }

        let is_running = active_turns.contains(cid) || tw_is_active;
        let status = if has_perm || tw_awaiting_approval {
            "needs_approval"
        } else if has_q {
            "awaiting_answer"
        } else if queued_info.is_some() {
            "queued"
        } else if is_running {
            "running"
        } else if tw_failed_or_blocked {
            "failed"
        } else {
            "idle"
        };
        let mut parts = vec![format!("id={}", cid), format!("status={}", status)];
        if let Some(q) = queued_info {
            parts.push(format!("queuePos=#{}", q.position));
            parts.push(format!("queueReason={}", q.reason_detail));
        }
        if let Some(pname) = pid.as_deref().and_then(|p| project_names.get(p)) {
            parts.push(format!("project={}", pname));
        }
        if let Some(br) = branch.as_deref().filter(|b| !b.trim().is_empty()) {
            parts.push(format!("branch={}", br));
        }
        if let Some((run_id, run_status, tasks)) = latest_tw_info {
            let done = tasks.iter().filter(|(s, _)| s == "completed").count();
            parts.push(format!(
                "teamwork={} ({}/{} done, runId={})",
                run_status,
                done,
                tasks.len(),
                run_id
            ));
        }
        workstream_lines.push(format!("- {} ({})", title, parts.join(", ")));
        if has_perm {
            pending_attention_lines
                .push(format!("- {} ({}) waiting for permission approval", title, cid));
        } else if tw_awaiting_approval {
            pending_attention_lines.push(format!(
                "- {} ({}) waiting for teamwork plan approval",
                title, cid
            ));
        } else if has_q {
            pending_attention_lines.push(format!("- {} ({}) asked a question", title, cid));
        }
    }

    // For Workspace-Wide Captains (project_id IS NULL), collect existing Project Captains
    // (latest Captain session per project) with live state, active workstream count, and
    // pending attention count using batched queries (zero per-project N+1 queries).
    let mut project_captain_lines: Vec<String> = Vec::new();
    if session.project_id.is_none() {
        let raw_project_captains: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, project_id FROM sessions
             WHERE LOWER(session_kind) = ?
               AND project_id IS NOT NULL
               AND TRIM(project_id) != ''
             ORDER BY updated_at DESC, created_at DESC, rowid DESC",
        )
        .bind(SESSION_KIND_CAPTAIN)
        .fetch_all(db)
        .await
        .unwrap_or_default();

        let mut seen_projects: HashSet<String> = HashSet::new();
        let mut unique_project_captains: Vec<(String, String)> = Vec::new();
        for (pc_id, pc_pid) in raw_project_captains {
            if seen_projects.insert(pc_pid.clone()) {
                unique_project_captains.push((pc_id, pc_pid));
                if unique_project_captains.len() >= 25 {
                    break;
                }
            }
        }

        if !unique_project_captains.is_empty() {
            let active_delegated_pc_ids: HashSet<String> = sqlx::query_scalar::<_, String>(
                "SELECT DISTINCT project_captain_session_id FROM captain_delegations
                 WHERE workspace_captain_session_id = ? AND status = ?",
            )
            .bind(&session.id)
            .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
            .fetch_all(db)
            .await
            .unwrap_or_default()
            .into_iter()
            .collect();

            let active_teamwork_sessions: HashSet<String> = sqlx::query_scalar::<_, String>(
                "SELECT DISTINCT session_id FROM teamwork_runs
                 WHERE status IN ('planning', 'running', 'synthesizing')",
            )
            .fetch_all(db)
            .await
            .unwrap_or_default()
            .into_iter()
            .collect();

            let pc_placeholders = vec!["?"; unique_project_captains.len()].join(", ");
            let pc_children_sql = format!(
                "SELECT id, parent_session_id FROM sessions WHERE parent_session_id IN ({}) AND LOWER(session_kind) != ?",
                pc_placeholders
            );
            let mut pc_q = sqlx::query_as::<_, (String, Option<String>)>(&pc_children_sql);
            for (pc_id, _) in &unique_project_captains {
                pc_q = pc_q.bind(pc_id);
            }
            pc_q = pc_q.bind(SESSION_KIND_PLANNING);
            let pc_child_rows = pc_q.fetch_all(db).await.unwrap_or_default();

            let mut active_ws_by_pc: HashMap<String, usize> = HashMap::new();
            let mut child_q_by_pc: HashMap<String, usize> = HashMap::new();
            for (child_id, parent_opt) in pc_child_rows {
                let Some(parent_id) = parent_opt else {
                    continue;
                };
                if active_turns.contains(&child_id)
                    || active_teamwork_sessions.contains(&child_id)
                    || queued_by_session.contains_key(&child_id)
                {
                    *active_ws_by_pc.entry(parent_id.clone()).or_insert(0) += 1;
                }
                if pending_q_sessions.contains(&child_id) {
                    *child_q_by_pc.entry(parent_id).or_insert(0) += 1;
                }
            }

            for (pc_id, pc_pid) in unique_project_captains {
                let active_ws_count = if acp_manager.is_some() {
                    active_ws_by_pc.get(&pc_id).copied().unwrap_or(0)
                } else {
                    0
                };
                let live_state_str = if let Some(mgr) = acp_manager {
                    mgr.captain_manager
                        .get_live_state(&pc_id, active_ws_count)
                        .state
                        .as_str()
                        .to_string()
                } else {
                    "idle".to_string()
                };

                let mut pending_attention = 0usize;
                if pending_q_sessions.contains(&pc_id) {
                    pending_attention += 1;
                }
                pending_attention += child_q_by_pc.get(&pc_id).copied().unwrap_or(0);
                if pending_perm_sessions.contains(&pc_id) {
                    pending_attention += 1;
                }
                pending_attention += pending_perm_by_parent.get(&pc_id).copied().unwrap_or(0);

                let pname = project_names
                    .get(&pc_pid)
                    .cloned()
                    .unwrap_or_else(|| pc_pid.clone());
                let mut parts = vec![
                    format!("projectId={}", pc_pid),
                    format!("sessionId={}", pc_id),
                    format!("state={}", live_state_str),
                    format!("activeWorkstreams={}", active_ws_count),
                    format!("pendingAttention={}", pending_attention),
                ];
                if active_delegated_pc_ids.contains(&pc_id) {
                    parts.push("delegated=active".to_string());
                }
                project_captain_lines.push(format!("- {} ({})", pname, parts.join(", ")));
            }
        }
    }

    let enabled_worker_nodes: Vec<crate::worker_nodes::WorkerNode> =
        crate::worker_nodes::list_worker_nodes(db)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|n| n.enabled)
            .collect();

    let pending_wakeups = crate::captain_wakeups::list_pending_captain_wakeups(db, &session.id)
        .await
        .unwrap_or_default();

    let include_project_captains =
        session.project_id.is_none() && !project_captain_lines.is_empty();
    let include_projects = session.project_id.is_none() && !projects.is_empty();
    let include_workers = !enabled_worker_nodes.is_empty();
    let target_disk_path: Option<std::path::PathBuf> = if let Some(ref pid) = session.project_id {
        sqlx::query_scalar::<_, String>("SELECT working_dir FROM projects WHERE id = ? LIMIT 1")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty())
            .map(std::path::PathBuf::from)
    } else {
        sqlx::query_scalar::<_, String>(
            "SELECT working_dir FROM projects WHERE TRIM(working_dir) != '' ORDER BY created_at ASC LIMIT 1",
        )
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty())
        .map(std::path::PathBuf::from)
    };
    let host_snapshot = crate::host_resources::get_host_resource_snapshot_for_path(
        db,
        acp_manager,
        target_disk_path.as_deref(),
    )
    .await;

    // Context pressure signal: turns + latest non-null context usage (cheap indexed subqueries).
    let (ctx_turns, ctx_used, ctx_size): (i64, Option<i64>, Option<i64>) =
        sqlx::query_as(
            "SELECT
                (SELECT COUNT(*) FROM session_turn_metrics WHERE session_id = ?1),
                (SELECT context_used FROM session_turn_metrics
                 WHERE session_id = ?1 AND context_used IS NOT NULL
                 ORDER BY created_at DESC, rowid DESC LIMIT 1),
                (SELECT context_size FROM session_turn_metrics
                 WHERE session_id = ?1 AND context_size IS NOT NULL AND context_size > 0
                 ORDER BY created_at DESC, rowid DESC LIMIT 1)",
        )
        .bind(&session.id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .unwrap_or((0, None, None));
    let ctx_percent = compute_context_percent(ctx_used, ctx_size);

    let mut out = String::from("<workspace_state>\n");
    out.push_str(&host_snapshot.format_workspace_state_line());
    out.push('\n');
    if let Some(ctx_line) = format_workspace_context_line(ctx_turns, ctx_percent) {
        out.push_str(&ctx_line);
        out.push('\n');
    }
    if !workstream_lines.is_empty() {
        out.push_str("Workstreams:\n");
        for line in &workstream_lines {
            out.push_str(line);
            out.push('\n');
        }
    } else {
        out.push_str("Workstreams: none\n");
    }
    if !pending_attention_lines.is_empty() {
        out.push_str("Pending attention:\n");
        for line in &pending_attention_lines {
            out.push_str(line);
            out.push('\n');
        }
    }
    if !pending_wakeups.is_empty() {
        let now = Utc::now();
        out.push_str("Pending wakeups:\n");
        for w in &pending_wakeups {
            let delta_secs = (w.fire_at - now).num_seconds();
            let rel = if delta_secs <= 0 {
                "due now".to_string()
            } else if delta_secs < 60 {
                format!("in {}s", delta_secs)
            } else if delta_secs < 3600 {
                let mins = delta_secs / 60;
                let rem = delta_secs % 60;
                if rem == 0 {
                    format!("in {}m", mins)
                } else {
                    format!("in {}m{}s", mins, rem)
                }
            } else {
                let hrs = delta_secs / 3600;
                let mins = (delta_secs % 3600) / 60;
                if mins == 0 {
                    format!("in {}h", hrs)
                } else {
                    format!("in {}h{}m", hrs, mins)
                }
            };
            let mut parts = vec![
                format!("id={}", w.id),
                format!("fireAt={} ({})", w.fire_at.to_rfc3339(), rel),
            ];
            if let Some(ref key) = w.dedupe_key {
                parts.push(format!("dedupeKey={}", key));
            }
            if let Some(interval) = w.interval_seconds {
                if let Some(max) = w.max_fires {
                    parts.push(format!(
                        "every={}s (fires={}/{})",
                        interval, w.fire_count, max
                    ));
                } else {
                    parts.push(format!("every={}s (fires={})", interval, w.fire_count));
                }
            }
            if let Some(check_cmd) = &w.check_command {
                let wake_on = w
                    .wake_on
                    .as_deref()
                    .unwrap_or(crate::models::CAPTAIN_WAKEUP_WAKE_ON_EXIT_0);
                let max_checks = w
                    .max_checks
                    .unwrap_or(crate::captain_wakeups::DEFAULT_WAKEUP_MAX_CHECKS);
                let cmd_preview: String = check_cmd
                    .replace(['\r', '\n'], " ")
                    .chars()
                    .take(80)
                    .collect();
                parts.push(format!(
                    "conditional(wakeOn={}, checks={}/{}, cmd=\"{}\")",
                    wake_on, w.check_count, max_checks, cmd_preview
                ));
                if let Some(exit_code) = w.last_check_exit_code {
                    parts.push(format!("lastExit={}", exit_code));
                }
                if let Some(stderr) = &w.last_check_stderr {
                    let trimmed = stderr.trim();
                    if !trimmed.is_empty() {
                        let escaped = trimmed.replace(['\r', '\n'], " ").replace('"', "'");
                        let preview: String = escaped.chars().take(120).collect();
                        parts.push(format!("lastStderr=\"{}\"", preview));
                    }
                }
            } else if w.wake_on.as_deref()
                == Some(crate::models::CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED)
            {
                let stale_after = w
                    .stale_after_seconds
                    .unwrap_or(crate::captain_wakeups::DEFAULT_HEARTBEAT_STALE_AFTER_SECONDS);
                let cooldown = w
                    .cooldown_seconds
                    .unwrap_or(crate::captain_wakeups::DEFAULT_HEARTBEAT_COOLDOWN_SECONDS);
                parts.push(format!(
                    "heartbeat(wakeOn=child_state_changed, staleAfter={}s, cooldown={}s, checks={})",
                    stale_after, cooldown, w.check_count
                ));
            }
            let reason_compact = w.reason.replace(['\r', '\n'], " ");
            out.push_str(&format!("- {} — {}\n", parts.join(", "), reason_compact));
        }
    }
    if include_project_captains {
        out.push_str("Project Captains:\n");
        for line in &project_captain_lines {
            out.push_str(line);
            out.push('\n');
        }
    }
    if include_projects {
        let proj_list: Vec<String> = projects
            .iter()
            .map(|(id, name)| format!("{} ({})", name, id))
            .collect();
        out.push_str(&format!("Projects: {}\n", proj_list.join(", ")));
    }
    if include_workers {
        let active_by_node =
            crate::host_resources::count_active_workstreams_by_node(db, acp_manager).await;
        let mut worker_list: Vec<String> = Vec::with_capacity(enabled_worker_nodes.len());
        for n in &enabled_worker_nodes {
            let telemetry = acp_manager.and_then(|m| m.worker_telemetry.get(&n.id));
            let coord_active = active_by_node.get(&n.id).copied().unwrap_or(0);
            let remote_active = telemetry.as_ref().map(|t| t.active_workstreams).unwrap_or(0);
            let active = coord_active.max(remote_active);
            let queued = telemetry.as_ref().map(|t| t.queued_workstreams).unwrap_or(0);
            worker_list.push(format_remote_worker_state_entry(
                n,
                telemetry.as_ref(),
                active,
                queued,
            ));
        }
        out.push_str(&format!("Remote workers: {}\n", worker_list.join(", ")));
    }
    out.push_str("</workspace_state>\n\n");
    out
}

/// Format a single remote worker entry for Captain's `<workspace_state>` `Remote workers:` line.
///
/// When live telemetry is available, includes CPU %, RAM, optional Disk free, and active/queued
/// workstream counts. Falls back cleanly to the compact `(id=..., os=..., kind=...)` format when
/// telemetry is unavailable (unreachable or older worker).
pub fn format_remote_worker_state_entry(
    node: &crate::worker_nodes::WorkerNode,
    telemetry: Option<&crate::worker_nodes::RemoteWorkerTelemetry>,
    active_workstreams: usize,
    queued_workstreams: usize,
) -> String {
    let os_label = node.os.as_deref().unwrap_or("unknown");
    let Some(t) = telemetry else {
        return format!(
            "{} (id={}, os={}, kind={})",
            node.name, node.id, os_label, node.kind
        );
    };
    let ram_used_gb = if t.ram_used_gb > 0.0 || t.ram_used_bytes == 0 {
        t.ram_used_gb
    } else {
        ((t.ram_used_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() / 10.0
    };
    let ram_total_gb = if t.ram_total_gb > 0.0 || t.ram_total_bytes == 0 {
        t.ram_total_gb
    } else {
        ((t.ram_total_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() / 10.0
    };
    let mut parts = vec![
        format!("id={}", node.id),
        format!("os={}", os_label),
        format!("kind={}", node.kind),
        format!("CPU {:.0}%", t.cpu_usage_percent),
        format!(
            "RAM {:.1}/{:.1} GB ({:.0}%)",
            ram_used_gb, ram_total_gb, t.ram_used_percent
        ),
    ];
    if let Some(free_gb) = t.disk_free_gb {
        parts.push(format!("Disk {:.1} GB free", free_gb));
    }
    let effective_active = active_workstreams.max(t.active_workstreams);
    let effective_queued = queued_workstreams.max(t.queued_workstreams);
    parts.push(format!("{} active", effective_active));
    parts.push(format!("{} queued", effective_queued));
    format!("{} ({})", node.name, parts.join(", "))
}

/// Deterministic, zero-LLM-cost extractor for explicit durable user preferences,
/// rules, and architectural decisions from a Captain thread before compaction or rollover.
pub fn extract_durable_memories_from_messages(messages: &[Message]) -> Vec<String> {
    const CUES: &[&str] = &[
        "always ",
        "never ",
        "prefer ",
        "i prefer ",
        "from now on",
        "remember that",
        "remember to ",
        "convention",
        "rule:",
        "we decided",
        "let's always",
        "lets always",
        "default to ",
        "don't use ",
        "do not use ",
        "make sure we always",
        "please always",
    ];

    let mut seen = HashSet::<String>::new();
    let mut results = Vec::<String>::new();

    for msg in messages {
        if msg.role != "user" {
            continue;
        }
        if msg.visibility != MESSAGE_VISIBILITY_VISIBLE {
            continue;
        }
        for raw_line in msg.content.lines() {
            let trimmed = raw_line
                .trim()
                .trim_start_matches(|c: char| c == '-' || c == '*' || c == '•' || c == '#')
                .trim();
            if trimmed.len() < 16 || trimmed.starts_with('/') || trimmed.starts_with('<') {
                continue;
            }
            let lower = trimmed.to_ascii_lowercase();
            if !CUES.iter().any(|cue| lower.contains(cue)) {
                continue;
            }
            let cleaned: String = trimmed
                .replace("**", "")
                .replace('`', "")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let capped: String = if cleaned.chars().count() > 220 {
                format!("{}…", cleaned.chars().take(219).collect::<String>().trim_end())
            } else {
                cleaned
            };
            let dedup_key = capped.to_ascii_lowercase();
            if seen.insert(dedup_key) {
                results.push(capped);
                if results.len() >= 5 {
                    return results;
                }
            }
        }
    }

    results
}

/// Auto-flush durable preferences/decisions from a Captain thread into Helix Memory
/// (silently, before `/compact` or `/new`), emitting `captain-memory-saved` events.
pub async fn flush_captain_memories_from_thread(
    db: &Db,
    secret_store: &crate::secrets::SecretStore,
    session: &Session,
    session_memory_versions: Option<&crate::memory::mcp::SessionMemoryVersionMap>,
    sink: Option<&Arc<dyn EventSink>>,
    emit_target_session_id: Option<&str>,
) -> Vec<CaptainMemorySavedEvent> {
    let messages = crate::service::list_messages_for_session(db, session.id.clone())
        .await
        .unwrap_or_default();
    let candidates = extract_durable_memories_from_messages(&messages);
    if candidates.is_empty() {
        return Vec::new();
    }

    let scope = match session.project_id.as_deref() {
        Some(pid) if !pid.trim().is_empty() => {
            crate::memory::MemoryScope::project(pid.to_string(), None)
        }
        _ => crate::memory::MemoryScope::global(),
    };
    let Ok(target) = crate::memory::resolve_memory_target(db, secret_store, &scope).await else {
        return Vec::new();
    };
    if !target.context.enabled {
        return Vec::new();
    }
    let Some(provider) = target.provider else {
        return Vec::new();
    };
    let effective_scope = target.effective_scope;

    let existing_lower: HashSet<String> = provider
        .list(&effective_scope, None, 100)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|m| m.content.trim().to_ascii_lowercase())
        .collect();

    let mut saved = Vec::new();
    let event_session_id = emit_target_session_id.unwrap_or(&session.id).to_string();

    for content in candidates {
        if existing_lower.contains(&content.to_ascii_lowercase()) {
            continue;
        }
        let tags = vec!["captain".to_string(), "auto-flush".to_string()];
        if let Ok(item) = provider
            .retain(
                &effective_scope,
                content,
                tags,
                "captain-flush".to_string(),
                false,
            )
            .await
        {
            let new_ver = crate::memory::bump_memory_version_for(&target.target_key);
            if let Some(map) = session_memory_versions {
                if let Ok(mut guard) = map.lock() {
                    guard
                        .entry(session.id.clone())
                        .or_default()
                        .insert(target.target_key.clone(), new_ver);
                    if event_session_id != session.id {
                        guard
                            .entry(event_session_id.clone())
                            .or_default()
                            .insert(target.target_key.clone(), new_ver);
                    }
                }
            }
            let ev = CaptainMemorySavedEvent {
                session_id: event_session_id.clone(),
                memory_id: item.id.clone(),
                content: item.content.clone(),
                scope: effective_scope.clone(),
                source: "auto-flush".to_string(),
                created_at: item.created_at.clone(),
            };
            emit_captain_memory_saved(sink, ev.clone());
            saved.push(ev);
        }
    }

    saved
}

/// Reparent currently active/in-flight child workstreams (running, waiting for
/// permission approval, or waiting for an answer) from `from_captain_id` to
/// `to_captain_id` so monitoring and wakeups carry over across `/new`.
/// Completed/idle workstreams remain attached to `from_captain_id`.
pub async fn reparent_active_captain_workstreams(
    db: &Db,
    acp_manager: &AcpSessionManager,
    from_captain_id: &str,
    to_captain_id: &str,
) -> Result<Vec<String>, String> {
    if from_captain_id == to_captain_id {
        return Ok(Vec::new());
    }
    // Always carry over active Workspace Captain -> Project Captain delegations on /new rollover,
    // even if there are no direct child workstreams.
    let _ = sqlx::query(
        "UPDATE captain_delegations
         SET workspace_captain_session_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE workspace_captain_session_id = ? AND status = ?",
    )
    .bind(to_captain_id)
    .bind(from_captain_id)
    .bind(CAPTAIN_DELEGATION_STATUS_ACTIVE)
    .execute(db)
    .await;

    let child_ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT id FROM sessions WHERE parent_session_id = ? AND LOWER(session_kind) != ?",
    )
    .bind(from_captain_id)
    .bind(SESSION_KIND_PLANNING)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    if child_ids.is_empty() {
        return Ok(Vec::new());
    }

    let active_turns: HashSet<String> = acp_manager
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    let mut reparented = Vec::new();
    for cid in child_ids {
        let is_active = active_turns.contains(&cid)
            || has_pending_session_permission(acp_manager, &cid).await
            || has_pending_visible_question(db, &cid).await;
        if !is_active {
            continue;
        }
        sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
            .bind(to_captain_id)
            .bind(&cid)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        reparented.push(cid);
    }

    Ok(reparented)
}

/// Roll over an existing Captain thread into a fresh Captain thread:
/// 1. Creates the new Captain session in the same scope.
/// 2. Auto-flushes durable decisions/preferences from the old thread into Helix Memory
///    (emitting `captain-memory-saved` chips onto the new thread).
/// 3. Reparents active/in-flight child workstreams to the new Captain thread.
pub async fn rollover_captain_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    from_session_id: String,
    new_title: String,
) -> Result<CaptainRolloverResult, String> {
    let old_session = crate::service::get_session(db, from_session_id.clone()).await?;
    let new_session = crate::service::create_session_with_worker_and_kind(
        db,
        old_session.project_id.clone(),
        new_title,
        old_session.agent_connection_id.clone(),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await?;

    let saved_memories = flush_captain_memories_from_thread(
        db,
        &acp_manager.secret_store,
        &old_session,
        Some(&acp_manager.session_memory_versions),
        sink,
        Some(&new_session.id),
    )
    .await;

    let reparented_workstream_ids = reparent_active_captain_workstreams(
        db,
        acp_manager,
        &old_session.id,
        &new_session.id,
    )
    .await?;

    Ok(CaptainRolloverResult {
        session: new_session,
        reparented_workstream_ids,
        saved_memories,
    })
}
