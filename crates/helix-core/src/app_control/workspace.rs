use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};

use chrono::{Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::query_as;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::acp::protocol::{AvailableCommand, PermissionOption, SessionConfigOption};
use crate::db::Db;
use crate::events::EventSink;
use crate::memory::{
    HindsightRecallBudget, HindsightScoping, HindsightTimeouts, ProviderKind, RetrievalMode,
};
use crate::models::{
    AgentConnection, ChatMacro, ContextTransferMode, McpServer, Message, Project, Session, Skill,
};
use crate::service::{self, emit_console, AcpSessionManager, PendingPermission, PromptAttachment};
use crate::skills::{SaveAgentSkillInput, SkillScope};
use crate::teamwork::TeamworkSessionBinding;
use crate::terminal::TerminalConfig;
use crate::theme_ai::{self, CustomThemeGlass, CustomThemeRecord};

use super::{AppControlError, AppControlManager, APP_CONTROL_CHANGED_EVENT};

pub const REDACTED_SECRET: &str = "••••••••";
const DEFAULT_SESSION_LIST_LIMIT: usize = 25;
const MAX_SESSION_LIST_LIMIT: usize = 100;
const DEFAULT_STATUS_MESSAGE_LIMIT: usize = 10;
const MAX_STATUS_MESSAGE_LIMIT: usize = 50;
const STREAMING_PREVIEW_MAX_CHARS: usize = 2000;
const MESSAGE_PREVIEW_MAX_CHARS: usize = 1500;
const LAST_ASSISTANT_MESSAGE_MAX_CHARS: usize = 4000;
const FULL_LAST_ASSISTANT_MESSAGE_MAX_CHARS: usize = 24_000;
const COMPACT_TOOL_PREVIEW_MAX_CHARS: usize = 240;

/// Execution context for backend workspace and configuration tools.
pub struct WorkspaceContext<'a> {
    pub db: &'a Db,
    pub acp_manager: Arc<AcpSessionManager>,
    pub app_control: &'a AppControlManager,
    pub sink: Option<&'a Arc<dyn EventSink>>,
    pub calling_session_id: Option<&'a str>,
}

/// Upgrade a `Weak<AcpSessionManager>` stored in `AppControlMcpServer` without
/// creating an `Arc` reference cycle.
pub fn upgrade_acp_manager(
    weak: &Weak<AcpSessionManager>,
) -> Result<Arc<AcpSessionManager>, AppControlError> {
    weak.upgrade()
        .ok_or_else(|| AppControlError::internal("ACP session manager is unavailable."))
}

/// Emit a lightweight `app-control-changed` event so connected frontends refresh
/// the affected UI store slice immediately.
pub fn emit_app_control_changed(sink: Option<&Arc<dyn EventSink>>, scope: &str) {
    if let Some(s) = sink {
        s.emit(APP_CONTROL_CHANGED_EVENT, json!({ "scope": scope }));
    }
}

// ---------------------------------------------------------------------------
// Secret Redaction Helpers
// ---------------------------------------------------------------------------

pub fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("pwd")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("access_key")
        || lower.contains("private_key")
        || lower.contains("signing_key")
        || lower.contains("credential")
        || lower.contains("authorization")
        || lower.contains("bearer")
        || lower.contains("cookie")
        || lower == "auth"
        || lower == "key"
        || lower.ends_with("_key")
        || lower.ends_with("key")
}

pub fn redact_env_map(map: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        let masked = match v {
            Value::Null => Value::Null,
            Value::String(s) if s.is_empty() => Value::String(String::new()),
            _ => Value::String(REDACTED_SECRET.to_string()),
        };
        out.insert(k.clone(), masked);
    }
    out
}

pub fn redact_headers_map(map: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        let masked = match v {
            Value::Null => Value::Null,
            Value::String(s) if s.is_empty() => Value::String(String::new()),
            _ if is_sensitive_key(k) => Value::String(REDACTED_SECRET.to_string()),
            _ => Value::String(REDACTED_SECRET.to_string()),
        };
        out.insert(k.clone(), masked);
    }
    out
}

pub fn redact_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower == "env" || lower == "environment" {
                    if let Value::Object(env_map) = v {
                        out.insert(k.clone(), Value::Object(redact_env_map(env_map)));
                    } else {
                        out.insert(k.clone(), redact_json_value(v));
                    }
                } else if lower == "headers" || lower == "http_headers" || lower == "httpheaders" {
                    if let Value::Object(hdr_map) = v {
                        out.insert(k.clone(), Value::Object(redact_headers_map(hdr_map)));
                    } else if let Value::Array(items) = v {
                        let redacted_arr: Vec<Value> = items
                            .iter()
                            .map(|item| {
                                if let Value::Object(item_obj) = item {
                                    let mut next = item_obj.clone();
                                    if let Some(val) = next.get_mut("value") {
                                        if !val.is_null() {
                                            *val = Value::String(REDACTED_SECRET.to_string());
                                        }
                                    }
                                    Value::Object(next)
                                } else {
                                    redact_json_value(item)
                                }
                            })
                            .collect();
                        out.insert(k.clone(), Value::Array(redacted_arr));
                    } else {
                        out.insert(k.clone(), redact_json_value(v));
                    }
                } else if is_sensitive_key(k) {
                    let masked = match v {
                        Value::Null => Value::Null,
                        Value::String(s) if s.is_empty() => Value::String(String::new()),
                        Value::Bool(_) => v.clone(),
                        _ => Value::String(REDACTED_SECRET.to_string()),
                    };
                    out.insert(k.clone(), masked);
                } else {
                    out.insert(k.clone(), redact_json_value(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact_json_value).collect()),
        other => other.clone(),
    }
}

pub fn redact_config_json(config_str: &str) -> Value {
    match serde_json::from_str::<Value>(config_str) {
        Ok(val) => redact_json_value(&val),
        Err(_) => json!({}),
    }
}

// ---------------------------------------------------------------------------
// Fuzzy Resolvers
// ---------------------------------------------------------------------------

pub fn normalize_lookup_key(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = true;
    for ch in input.trim().chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn is_standalone_alias(query: &str) -> bool {
    let norm = normalize_lookup_key(query);
    matches!(
        norm.as_str(),
        "standalone" | "quick chat" | "quickchat" | "quick chats" | "none" | "unassigned"
    )
}

#[derive(Debug, Clone)]
pub enum ProjectTarget {
    Standalone,
    Project(Project),
}

pub async fn resolve_project(db: &Db, query: &str) -> Result<Project, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Project identifier or name must not be empty.",
        ));
    }

    let projects = service::list_projects(db)
        .await
        .map_err(AppControlError::internal)?;

    // 1. Exact ID match
    if let Some(p) = projects.iter().find(|p| p.id == trimmed) {
        return Ok(p.clone());
    }

    // 2. Exact case-insensitive name match
    let exact_name: Vec<&Project> = projects
        .iter()
        .filter(|p| p.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact_name.len() == 1 {
        return Ok(exact_name[0].clone());
    } else if exact_name.len() > 1 {
        let choices = exact_name
            .iter()
            .map(|p| format!("'{}' ({})", p.name, p.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous project '{}'. Matching projects: {}. Please specify projectId.",
            trimmed, choices
        )));
    }

    // 3. Normalized slug/key match
    let norm_query = normalize_lookup_key(trimmed);
    if !norm_query.is_empty() {
        let norm_matches: Vec<&Project> = projects
            .iter()
            .filter(|p| normalize_lookup_key(&p.name) == norm_query)
            .collect();
        if norm_matches.len() == 1 {
            return Ok(norm_matches[0].clone());
        } else if norm_matches.len() > 1 {
            let choices = norm_matches
                .iter()
                .map(|p| format!("'{}' ({})", p.name, p.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous project '{}'. Matching projects: {}. Please specify projectId.",
                trimmed, choices
            )));
        }

        // 4. Unique substring match
        let sub_matches: Vec<&Project> = projects
            .iter()
            .filter(|p| {
                p.name
                    .to_ascii_lowercase()
                    .contains(&trimmed.to_ascii_lowercase())
                    || normalize_lookup_key(&p.name).contains(&norm_query)
            })
            .collect();
        if sub_matches.len() == 1 {
            return Ok(sub_matches[0].clone());
        } else if sub_matches.len() > 1 {
            let choices = sub_matches
                .iter()
                .map(|p| format!("'{}' ({})", p.name, p.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous project '{}'. Matching projects: {}. Please specify projectId.",
                trimmed, choices
            )));
        }
    }

    Err(AppControlError::not_found(format!(
        "Project '{}' was not found.",
        trimmed
    )))
}

pub async fn resolve_project_or_standalone(
    db: &Db,
    query: &str,
) -> Result<ProjectTarget, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Project identifier or name must not be empty.",
        ));
    }
    if is_standalone_alias(trimmed) {
        return Ok(ProjectTarget::Standalone);
    }
    Ok(ProjectTarget::Project(resolve_project(db, trimmed).await?))
}

async fn list_all_sessions(db: &Db) -> Result<Vec<Session>, AppControlError> {
    query_as::<_, Session>("SELECT * FROM sessions ORDER BY updated_at DESC")
        .fetch_all(db)
        .await
        .map_err(|e| AppControlError::internal(e.to_string()))
}

pub async fn resolve_session(
    db: &Db,
    session_query: &str,
    project_name: Option<&str>,
) -> Result<Session, AppControlError> {
    let trimmed = session_query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Session identifier or title must not be empty.",
        ));
    }

    // 1. Direct exact ID lookup (unambiguous across projects)
    if let Ok(session) = service::get_session(db, trimmed.to_string()).await {
        return Ok(session);
    }

    // 2. Scope candidate sessions by optional project_name
    let candidates = match project_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pname) => match resolve_project_or_standalone(db, pname).await? {
            ProjectTarget::Standalone => service::list_standalone_sessions(db)
                .await
                .map_err(AppControlError::internal)?,
            ProjectTarget::Project(proj) => service::list_sessions_for_project(db, proj.id)
                .await
                .map_err(AppControlError::internal)?,
        },
        None => list_all_sessions(db).await?,
    };

    // 3. Exact case-insensitive title match
    let exact_title: Vec<&Session> = candidates
        .iter()
        .filter(|s| s.title.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact_title.len() == 1 {
        return Ok(exact_title[0].clone());
    } else if exact_title.len() > 1 {
        let choices = exact_title
            .iter()
            .take(5)
            .map(|s| format!("'{}' ({})", s.title, s.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous session '{}'. Matching sessions: {}. Please specify sessionId or projectName.",
            trimmed, choices
        )));
    }

    // 4. Normalized title match
    let norm_query = normalize_lookup_key(trimmed);
    if !norm_query.is_empty() {
        let norm_matches: Vec<&Session> = candidates
            .iter()
            .filter(|s| normalize_lookup_key(&s.title) == norm_query)
            .collect();
        if norm_matches.len() == 1 {
            return Ok(norm_matches[0].clone());
        } else if norm_matches.len() > 1 {
            let choices = norm_matches
                .iter()
                .take(5)
                .map(|s| format!("'{}' ({})", s.title, s.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous session '{}'. Matching sessions: {}. Please specify sessionId or projectName.",
                trimmed, choices
            )));
        }

        // 5. Unique substring match on title
        let sub_matches: Vec<&Session> = candidates
            .iter()
            .filter(|s| {
                s.title
                    .to_ascii_lowercase()
                    .contains(&trimmed.to_ascii_lowercase())
                    || normalize_lookup_key(&s.title).contains(&norm_query)
            })
            .collect();
        if sub_matches.len() == 1 {
            return Ok(sub_matches[0].clone());
        } else if sub_matches.len() > 1 {
            let choices = sub_matches
                .iter()
                .take(5)
                .map(|s| format!("'{}' ({})", s.title, s.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous session '{}'. Matching sessions: {}. Please specify sessionId or projectName.",
                trimmed, choices
            )));
        }
    }

    Err(AppControlError::not_found(format!(
        "Session '{}' was not found.",
        trimmed
    )))
}

pub async fn resolve_agent_connection(
    db: &Db,
    query: &str,
) -> Result<AgentConnection, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Agent connection identifier or name must not be empty.",
        ));
    }

    let agents = service::list_agent_connections(db)
        .await
        .map_err(AppControlError::internal)?;

    // 1. Exact ID match
    if let Some(agent) = agents.iter().find(|a| a.id == trimmed) {
        return Ok(agent.clone());
    }

    // 2. Exact case-insensitive name match
    let exact_name: Vec<&AgentConnection> = agents
        .iter()
        .filter(|a| a.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact_name.len() == 1 {
        return Ok(exact_name[0].clone());
    } else if exact_name.len() > 1 {
        let choices = exact_name
            .iter()
            .map(|a| format!("'{}' ({})", a.name, a.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous agent '{}'. Matching agents: {}. Please specify agentId.",
            trimmed, choices
        )));
    }

    // 3. Normalized name match
    let norm_query = normalize_lookup_key(trimmed);
    if !norm_query.is_empty() {
        let norm_matches: Vec<&AgentConnection> = agents
            .iter()
            .filter(|a| normalize_lookup_key(&a.name) == norm_query)
            .collect();
        if norm_matches.len() == 1 {
            return Ok(norm_matches[0].clone());
        } else if norm_matches.len() > 1 {
            let choices = norm_matches
                .iter()
                .map(|a| format!("'{}' ({})", a.name, a.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous agent '{}'. Matching agents: {}. Please specify agentId.",
                trimmed, choices
            )));
        }

        // 4. Unique substring match
        let sub_matches: Vec<&AgentConnection> = agents
            .iter()
            .filter(|a| {
                a.name
                    .to_ascii_lowercase()
                    .contains(&trimmed.to_ascii_lowercase())
                    || normalize_lookup_key(&a.name).contains(&norm_query)
            })
            .collect();
        if sub_matches.len() == 1 {
            return Ok(sub_matches[0].clone());
        } else if sub_matches.len() > 1 {
            let choices = sub_matches
                .iter()
                .map(|a| format!("'{}' ({})", a.name, a.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous agent '{}'. Matching agents: {}. Please specify agentId.",
                trimmed, choices
            )));
        }
    }

    Err(AppControlError::not_found(format!(
        "Agent connection '{}' was not found.",
        trimmed
    )))
}

// ---------------------------------------------------------------------------
// Inline Permission Approval Gate
// ---------------------------------------------------------------------------

/// Requests explicit one-shot user approval via the native inline permission card
/// (`acp-permission-request` + `acp_manager.pending_permissions`), offering only
/// `allow_once` and `reject_once`.
///
/// Fails closed with `PERMISSION_DENIED` if either `calling_session_id` or `sink`
/// is missing, or if the user rejects or closes the approval prompt.
pub async fn request_inline_approval(
    ctx: &WorkspaceContext<'_>,
    tool_name: &str,
    title: String,
    raw_input: Value,
) -> Result<(), AppControlError> {
    let Some(sid) = ctx
        .calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(AppControlError::permission_denied(format!(
            "Cannot request user approval for '{}': missing calling session context.",
            tool_name
        )));
    };

    let Some(sink) = ctx.sink else {
        return Err(AppControlError::permission_denied(format!(
            "Cannot request user approval for '{}': no frontend event sink is connected.",
            tool_name
        )));
    };

    let project_id: Option<String> =
        query_as::<_, (Option<String>,)>("SELECT project_id FROM sessions WHERE id = ?")
            .bind(sid)
            .fetch_optional(ctx.db)
            .await
            .ok()
            .flatten()
            .and_then(|(pid,)| pid)
            .filter(|s| !s.trim().is_empty());

    let request_id = Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();

    let options = vec![
        PermissionOption {
            option_id: "allow".to_string(),
            name: "Allow".to_string(),
            kind: Some("allow_once".to_string()),
        },
        PermissionOption {
            option_id: "deny".to_string(),
            name: "Deny".to_string(),
            kind: Some("reject_once".to_string()),
        },
    ];

    let mut event_payload = json!({
        "requestId": request_id,
        "sessionId": sid,
        "title": title,
        "toolName": tool_name,
        "kind": "app_control",
        "rawInput": raw_input,
        "options": options,
    });

    if let Some(TeamworkSessionBinding::Worker {
        run_id,
        task_key,
        role,
        parent_session_id,
        ..
    }) = ctx
        .acp_manager
        .teamwork_session_bindings
        .lock()
        .await
        .get(sid)
        .cloned()
    {
        if let Some(obj) = event_payload.as_object_mut() {
            obj.insert(
                "parentSessionId".to_string(),
                Value::String(parent_session_id),
            );
            obj.insert("teamworkRunId".to_string(), Value::String(run_id));
            obj.insert("taskKey".to_string(), Value::String(task_key));
            obj.insert("workerRole".to_string(), Value::String(role));
        }
    } else if let Some(meta) =
        crate::captain::enrich_child_permission_payload(ctx.db, sid, &mut event_payload).await
    {
        crate::captain::emit_captain_child_event(
            Some(sink),
            crate::captain::CaptainChildEventPayload {
                captain_session_id: meta.captain_session_id,
                child_session_id: meta.child_session_id,
                child_title: meta.child_title,
                project_id: meta.project_id,
                project_name: meta.project_name,
                worktree_branch: meta.worktree_branch,
                event_kind: "permission_requested".to_string(),
                summary: Some(title.clone()),
                timestamp: Utc::now().to_rfc3339(),
            },
        );
    }

    service::cap_pending_permission_payload(&mut event_payload);
    ctx.acp_manager.pending_permissions.lock().await.insert(
        request_id.clone(),
        PendingPermission {
            session_id: sid.to_string(),
            project_id: project_id.clone(),
            tool_name: tool_name.to_string(),
            event_payload: event_payload.clone(),
            created_at: Utc::now(),
            tx,
        },
    );

    let parent_sid_for_wake = event_payload
        .get("parentSessionId")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let _ = crate::notifications::auto_wake_snoozed_session_on_permission_with_activity(
        ctx.db,
        Some(ctx.acp_manager.as_ref()),
        Some(sink),
        sid,
        parent_sid_for_wake.as_deref(),
    )
    .await;
    crate::notifications::emit_inbox_updated(
        Some(sink),
        "permission_requested",
        project_id.as_deref(),
        Some(sid),
    );

    emit_console(
        Some(sink),
        Some(&ctx.acp_manager.session_console_logs),
        sid,
        "info",
        Some(tool_name.to_string()),
        format!("Permission requested: {}", title),
    );

    sink.emit("acp-permission-request", event_payload);

    let approved = matches!(rx.await, Ok(Some(ref opt)) if opt == "allow");
    if !approved {
        emit_console(
            Some(sink),
            Some(&ctx.acp_manager.session_console_logs),
            sid,
            "info",
            Some(tool_name.to_string()),
            format!("Denied app control action: {}", title),
        );
        return Err(AppControlError::permission_denied(format!(
            "User denied action '{}': {}",
            tool_name, title
        )));
    }

    emit_console(
        Some(sink),
        Some(&ctx.acp_manager.session_console_logs),
        sid,
        "info",
        Some(tool_name.to_string()),
        format!("Approved app control action: {}", title),
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// Internal Argument & Formatting Helpers
// ---------------------------------------------------------------------------

fn opt_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn opt_bool_val(args: &Map<String, Value>, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn opt_i64_val(args: &Map<String, Value>, key: &str) -> Option<i64> {
    args.get(key).and_then(Value::as_i64)
}

fn opt_string_vec(
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<Vec<String>>, AppControlError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| {
                    AppControlError::invalid_params(format!(
                        "'{}' entries must be non-empty strings.",
                        key
                    ))
                })?;
                out.push(s.to_string());
            }
            Ok(Some(out))
        }
        Some(_) => Err(AppControlError::invalid_params(format!(
            "'{}' must be an array of strings.",
            key
        ))),
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected)
    } else {
        collected
    }
}

fn is_self_session(ctx: &WorkspaceContext<'_>, target_session_id: &str) -> bool {
    ctx.calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|cid| cid == target_session_id)
        .unwrap_or(false)
}

async fn project_name_map(db: &Db) -> Result<HashMap<String, String>, AppControlError> {
    let projects = service::list_projects(db)
        .await
        .map_err(AppControlError::internal)?;
    Ok(projects.into_iter().map(|p| (p.id, p.name)).collect())
}

async fn best_effort_focus_session(ctx: &WorkspaceContext<'_>, session_id: &str) -> bool {
    let Some(sink) = ctx.sink else {
        return false;
    };
    ctx.app_control
        .dispatch(
            sink,
            ctx.calling_session_id.map(str::to_string),
            "app_navigate",
            json!({
                "action": "focus_session",
                "sessionId": session_id,
            }),
        )
        .await
        .is_ok()
}

async fn best_effort_close_session_tab(ctx: &WorkspaceContext<'_>, session_id: &str) {
    let Some(sink) = ctx.sink else {
        return;
    };
    let _ = ctx
        .app_control
        .dispatch(
            sink,
            ctx.calling_session_id.map(str::to_string),
            "app_navigate",
            json!({
                "action": "close_session",
                "sessionId": session_id,
            }),
        )
        .await;
}

const MAX_MCP_ATTACHMENTS: usize = 10;

enum ParsedAttachmentInput {
    File {
        bytes: Vec<u8>,
        name: String,
        mime_type: String,
        kind: String,
    },
    Existing {
        id: String,
        kind: String,
        mime_type: String,
        name: Option<String>,
        size: Option<u64>,
        has_thumbnail: Option<bool>,
    },
}

fn opt_attachment_str(
    obj: &Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<Option<String>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(AppControlError::invalid_params(format!(
                    "{} '{}' must be a non-empty string.",
                    label, key
                )));
            }
            Ok(Some(trimmed.to_string()))
        }
        Some(_) => Err(AppControlError::invalid_params(format!(
            "{} '{}' must be a string.",
            label, key
        ))),
    }
}

async fn parse_mcp_attachments(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Vec<ParsedAttachmentInput>, AppControlError> {
    let Some(raw) = args.get("attachments") else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let items = raw.as_array().ok_or_else(|| {
        AppControlError::invalid_params("'attachments' must be an array.")
    })?;
    if items.len() > MAX_MCP_ATTACHMENTS {
        return Err(AppControlError::invalid_params(format!(
            "'attachments' may contain at most {} items (got {}).",
            MAX_MCP_ATTACHMENTS,
            items.len()
        )));
    }
    let max_bytes = service::MAX_EMBEDDED_BLOB_BYTES;
    let mut out = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let label = format!("'attachments[{}]'", index);
        let obj = item.as_object().ok_or_else(|| {
            AppControlError::invalid_params(format!("{} must be an object.", label))
        })?;
        for key in obj.keys() {
            if !matches!(key.as_str(), "path" | "id" | "name" | "mimeType") {
                return Err(AppControlError::invalid_params(format!(
                    "{} has unknown field '{}'. Allowed fields: path, id, name, mimeType.",
                    label, key
                )));
            }
        }
        let path_arg = opt_attachment_str(obj, "path", &label)?;
        let id_arg = opt_attachment_str(obj, "id", &label)?;
        let name_arg = opt_attachment_str(obj, "name", &label)?;
        let mime_arg = opt_attachment_str(obj, "mimeType", &label)?;
        match (path_arg, id_arg) {
            (Some(_), Some(_)) => {
                return Err(AppControlError::invalid_params(format!(
                    "{} must specify either 'path' or 'id', not both.",
                    label
                )));
            }
            (None, None) => {
                return Err(AppControlError::invalid_params(format!(
                    "{} must specify either 'path' (absolute local file path) or 'id' (existing attachment id).",
                    label
                )));
            }
            (Some(raw_path), None) => {
                if raw_path.chars().any(|c| c == '\0' || c.is_control()) {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path must not contain null bytes or control characters.",
                        label
                    )));
                }
                if raw_path.starts_with("\\\\") || raw_path.starts_with("//") {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' must be a local file path, not a UNC or network path.",
                        label, raw_path
                    )));
                }
                if raw_path.contains("://") {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' must be an absolute local file path, not a URI.",
                        label, raw_path
                    )));
                }
                let path = PathBuf::from(raw_path.as_str());
                if !path.is_absolute() {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' must be an absolute path.",
                        label, raw_path
                    )));
                }
                let metadata = match tokio::fs::metadata(&path).await {
                    Ok(metadata) => metadata,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        return Err(AppControlError::invalid_params(format!(
                            "{} path '{}' does not exist.",
                            label, raw_path
                        )));
                    }
                    Err(err) => {
                        return Err(AppControlError::invalid_params(format!(
                            "{} path '{}' is not accessible: {}.",
                            label, raw_path, err
                        )));
                    }
                };
                if metadata.is_dir() {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is a directory; only regular files can be attached.",
                        label, raw_path
                    )));
                }
                if !metadata.is_file() {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is not a regular file.",
                        label, raw_path
                    )));
                }
                if metadata.len() > max_bytes as u64 {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is too large ({} bytes); maximum attachment size is {} bytes (10 MiB).",
                        label, raw_path, metadata.len(), max_bytes
                    )));
                }
                if metadata.len() == 0 {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is empty; empty files cannot be attached.",
                        label, raw_path
                    )));
                }
                let bytes = tokio::fs::read(&path).await.map_err(|err| {
                    AppControlError::invalid_params(format!(
                        "{} failed to read attachment file '{}': {}.",
                        label, raw_path, err
                    ))
                })?;
                if bytes.len() > max_bytes {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is too large ({} bytes); maximum attachment size is {} bytes (10 MiB).",
                        label, raw_path, bytes.len(), max_bytes
                    )));
                }
                if bytes.is_empty() {
                    return Err(AppControlError::invalid_params(format!(
                        "{} path '{}' is empty; empty files cannot be attached.",
                        label, raw_path
                    )));
                }
                let name = name_arg.unwrap_or_else(|| {
                    path.file_name()
                        .and_then(|s| s.to_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("attachment")
                        .to_string()
                });
                let mime_type = mime_arg.unwrap_or_else(|| {
                    crate::attachments::infer_mime_type_from_path(&path)
                        .or_else(|| {
                            crate::attachments::infer_mime_type_from_path(
                                std::path::Path::new(&name),
                            )
                        })
                        .unwrap_or("application/octet-stream")
                        .to_string()
                });
                let kind = crate::attachments::attachment_kind_for_mime(&mime_type).to_string();
                out.push(ParsedAttachmentInput::File {
                    bytes,
                    name,
                    mime_type,
                    kind,
                });
            }
            (None, Some(id)) => {
                let rec = crate::attachments::get_attachment(ctx.db, &id)
                    .await
                    .map_err(AppControlError::internal)?
                    .ok_or_else(|| {
                        AppControlError::invalid_params(format!(
                            "{} attachment id '{}' was not found in the attachment store.",
                            label, id
                        ))
                    })?;
                if rec.size > max_bytes as i64 {
                    return Err(AppControlError::invalid_params(format!(
                        "{} attachment '{}' is too large ({} bytes); maximum attachment size is {} bytes (10 MiB).",
                        label, id, rec.size, max_bytes
                    )));
                }
                let blob_path = ctx
                    .acp_manager
                    .attachment_store
                    .resolve_path(&rec.blob_rel_path)
                    .map_err(|err| {
                        AppControlError::invalid_params(format!(
                            "{} attachment '{}' has an invalid stored path: {}.",
                            label, id, err
                        ))
                    })?;
                let blob_ok = tokio::fs::metadata(&blob_path)
                    .await
                    .map(|m| m.is_file())
                    .unwrap_or(false);
                if !blob_ok {
                    return Err(AppControlError::invalid_params(format!(
                        "{} attachment '{}' is missing its stored file data.",
                        label, id
                    )));
                }
                out.push(ParsedAttachmentInput::Existing {
                    id: rec.id,
                    kind: rec.kind,
                    mime_type: rec.mime_type,
                    name: rec.name,
                    size: Some(rec.size.max(0) as u64),
                    has_thumbnail: Some(rec.thumb_rel_path.is_some()),
                });
            }
        }
    }
    Ok(out)
}

async fn materialize_mcp_attachments(
    ctx: &WorkspaceContext<'_>,
    session_id: &str,
    inputs: Vec<ParsedAttachmentInput>,
) -> Result<Vec<PromptAttachment>, AppControlError> {
    let mut out = Vec::with_capacity(inputs.len());
    for input in inputs {
        match input {
            ParsedAttachmentInput::File {
                bytes,
                name,
                mime_type,
                kind,
            } => {
                let stored = service::upload_attachment_bytes(
                    ctx.db,
                    &ctx.acp_manager,
                    Some(session_id.to_string()),
                    &bytes,
                    mime_type,
                    Some(name),
                    Some(kind),
                )
                .await
                .map_err(AppControlError::action_failed)?;
                out.push(stored);
            }
            ParsedAttachmentInput::Existing {
                id,
                kind,
                mime_type,
                name,
                size,
                has_thumbnail,
            } => {
                out.push(PromptAttachment {
                    id: Some(id),
                    kind,
                    data: String::new(),
                    mime_type,
                    name,
                    size,
                    has_thumbnail,
                });
            }
        }
    }
    Ok(out)
}

async fn dispatch_prompt_async(
    ctx: &WorkspaceContext<'_>,
    session_id: String,
    prompt: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<(), AppControlError> {
    service::create_agent_prompt_message_with_store(
        ctx.db,
        &ctx.acp_manager,
        &session_id,
        &prompt,
        attachments.clone(),
    )
    .await
    .map_err(AppControlError::action_failed)?;

    let db = ctx.db.clone();
    let acp = Arc::clone(&ctx.acp_manager);
    let sink = ctx.sink.cloned();
    tokio::spawn(async move {
        let _ = service::send_prompt(sink, &db, &acp, session_id, prompt, attachments).await;
    });
    Ok(())
}

fn serialize_session_summary(
    session: &Session,
    project_names: &HashMap<String, String>,
    is_running: bool,
    pending_permission_count: usize,
) -> Value {
    let project_name = session
        .project_id
        .as_deref()
        .and_then(|pid| project_names.get(pid))
        .cloned();
    let context_mode = session
        .pending_context_mode
        .clone()
        .or_else(|| session.resolved_context_mode.clone());
    json!({
        "id": session.id,
        "title": session.title,
        "sessionKind": session.session_kind,
        "parentSessionId": session.parent_session_id,
        "projectId": session.project_id,
        "projectName": project_name,
        "agentConnectionId": session.agent_connection_id,
        "resolvedModel": session.resolved_model,
        "activeModel": session.active_model.as_ref().or(session.resolved_model.as_ref()),
        "fallbackUsed": session.fallback_used,
        "fallbackReason": session.fallback_reason,
        "originalModel": session.original_model,
        "originalAgentConnectionId": session.original_agent_connection_id,
        "fallbackDisabled": session.fallback_disabled,
        "fallbackSkippedReason": session.fallback_skipped_reason,
        "fallbackSkippedDetail": session.fallback_skipped_detail,
        "resolvedMode": session.resolved_mode,
        "thoughtLevel": session.resolved_thought_level,
        "effortLevel": session.resolved_effort_level,
        "contextMode": context_mode,
        "completionState": session.completion_state,
        "completionError": session.completion_error,
        "failureCategory": session.failure_category,
        "worktreeBranch": session.worktree_branch,
        "worktreePath": session.worktree_path,
        "isRunning": is_running,
        "pendingPermissionCount": pending_permission_count,
        "createdAt": session.created_at.to_rfc3339(),
        "updatedAt": session.updated_at.to_rfc3339(),
    })
}

fn serialize_project_summary(project: &Project, session_count: Option<usize>) -> Value {
    let enabled_mcp_server_ids: Vec<String> =
        serde_json::from_str(&project.enabled_mcp_server_ids).unwrap_or_default();
    let memory_enabled = project
        .memory_provider
        .as_deref()
        .map(|p| !p.eq_ignore_ascii_case("none"))
        .unwrap_or(true);
    let mut obj = json!({
        "id": project.id,
        "name": project.name,
        "description": project.description,
        "instructions": project.instructions,
        "workingDir": project.working_dir,
        "defaultAgentId": project.default_agent_connection_id,
        "mcpServerIds": enabled_mcp_server_ids,
        "memoryEnabled": memory_enabled,
        "memoryProvider": project.memory_provider,
        "memoryBankId": project.memory_bank_id,
        "worktreeBaseBranch": project.worktree_base_branch,
        "createdAt": project.created_at.to_rfc3339(),
        "updatedAt": project.updated_at.to_rfc3339(),
    });
    if let (Some(count), Some(map)) = (session_count, obj.as_object_mut()) {
        map.insert("sessionCount".to_string(), json!(count));
    }
    obj
}

fn msg_has_captain_question_metadata(msg: &Message) -> bool {
    msg.metadata_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| v.get("captainMessageKind").and_then(Value::as_str).map(String::from))
        .is_some_and(|kind| kind == "question")
}

fn extract_pending_ask_questions_with_id(messages: &[Message]) -> (Option<Value>, Option<String>) {
    let mut skipped_unrelated_tool = false;
    for msg in messages.iter().rev() {
        if msg.role == "user" {
            return (None, None);
        }
        if msg.role == "tool" {
            if let Some(payload) = crate::activity::parse_ask_question_payload(&msg.content) {
                if skipped_unrelated_tool && !msg_has_captain_question_metadata(msg) {
                    return (None, None);
                }
                return (Some(payload), Some(msg.id.clone()));
            }
            // Synthetic planning/Captain questions persist mid-turn while ACP
            // tool calls are written at turn end. Allow skipping those later
            // visible tool messages only for Captain/planning question metadata;
            // standard sessions keep the existing latest-tool-only semantics.
            skipped_unrelated_tool = true;
            continue;
        }
    }
    (None, None)
}

fn config_option_choices(options: &[SessionConfigOption], selector: &str) -> Vec<String> {
    service::find_session_config_option(options, selector)
        .map(|opt| opt.options.iter().map(|c| c.value.clone()).collect())
        .unwrap_or_default()
}

fn effective_resolved_config(
    session: &Session,
    options: &[SessionConfigOption],
    overrides: &HashMap<String, String>,
) -> service::ResolvedSessionConfig {
    let mut resolved = service::resolved_config_with_overrides(options, overrides);
    if session.pending_context_mode.is_some() {
        resolved.context_mode = session.pending_context_mode.clone();
    } else if resolved.context_mode.is_none() {
        resolved.context_mode = session.resolved_context_mode.clone();
    }
    if resolved.model.is_none() {
        resolved.model = session.resolved_model.clone();
    }
    if resolved.mode.is_none() {
        resolved.mode = session.resolved_mode.clone();
    }
    if resolved.thought_level.is_none() {
        resolved.thought_level = session.resolved_thought_level.clone();
    }
    if resolved.effort_level.is_none() {
        resolved.effort_level = session.resolved_effort_level.clone();
    }
    resolved
}

async fn session_config_overrides(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) -> HashMap<String, String> {
    service::get_session_config_overrides(db, acp_manager, session_id).await
}

async fn session_context_percent(db: &Db, session_id: &str) -> Option<i64> {
    let stats = service::get_session_stats(db, session_id.to_string())
        .await
        .ok()?;
    let used = stats.context_used?;
    let size = stats.context_size.filter(|s| *s > 0)?;
    Some(((used as f64 / size as f64) * 100.0).round().clamp(0.0, 100.0) as i64)
}

async fn effective_permission_policy(
    ctx: &WorkspaceContext<'_>,
    session: &Session,
) -> Option<String> {
    if let Some(pid) = session.project_id.as_deref() {
        if let Ok(project) = resolve_project(ctx.db, pid).await {
            return Some(project.permission_policy);
        }
    }
    Some(service::get_quick_chat_permission_policy(ctx.db).await)
}

fn attach_create_config_fields(
    payload: &mut Value,
    options: Option<&[SessionConfigOption]>,
    session: &Session,
    include_config_options: bool,
) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    if include_config_options {
        if let Some(opts) = options {
            obj.insert(
                "configOptions".to_string(),
                serde_json::to_value(opts).unwrap_or(Value::Array(Vec::new())),
            );
        }
    }
    obj.insert(
        "resolvedModel".to_string(),
        json!(session.resolved_model),
    );
    obj.insert("resolvedMode".to_string(), json!(session.resolved_mode));
    obj.insert(
        "thoughtLevel".to_string(),
        json!(session.resolved_thought_level),
    );
    obj.insert(
        "effortLevel".to_string(),
        json!(session.resolved_effort_level),
    );
    obj.insert(
        "contextMode".to_string(),
        json!(session
            .pending_context_mode
            .clone()
            .or_else(|| session.resolved_context_mode.clone())),
    );
}

// ---------------------------------------------------------------------------
// Session Domain Handlers (7 tools)
// ---------------------------------------------------------------------------

pub async fn handle_list_sessions(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let project_id_arg = opt_str(args, "projectId");
    let project_name_arg = opt_str(args, "projectName");
    let standalone_arg = opt_bool_val(args, "standalone");
    let parent_session_id_arg = opt_str(args, "parentSessionId");
    let children_only = opt_bool_val(args, "childrenOnly").unwrap_or(false);
    let query_arg = opt_str(args, "query");
    let older_than_days = opt_i64_val(args, "olderThanDays");
    let limit = opt_i64_val(args, "limit")
        .map(|n| n.clamp(1, MAX_SESSION_LIST_LIMIT as i64) as usize)
        .unwrap_or(DEFAULT_SESSION_LIST_LIMIT);

    if let Some(days) = older_than_days {
        if days < 0 {
            return Err(AppControlError::invalid_params(
                "'olderThanDays' must be a non-negative integer.",
            ));
        }
    }

    let mut sessions = if standalone_arg == Some(true) {
        service::list_standalone_sessions(ctx.db)
            .await
            .map_err(AppControlError::internal)?
    } else if let Some(pid) = project_id_arg {
        let proj = resolve_project(ctx.db, pid).await?;
        service::list_sessions_for_project(ctx.db, proj.id)
            .await
            .map_err(AppControlError::internal)?
    } else if let Some(pname) = project_name_arg {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Standalone => service::list_standalone_sessions(ctx.db)
                .await
                .map_err(AppControlError::internal)?,
            ProjectTarget::Project(proj) => service::list_sessions_for_project(ctx.db, proj.id)
                .await
                .map_err(AppControlError::internal)?,
        }
    } else {
        list_all_sessions(ctx.db).await?
    };

    if standalone_arg == Some(false) {
        sessions.retain(|s| s.project_id.is_some());
    }

    if let Some(pid) = parent_session_id_arg {
        sessions.retain(|s| s.parent_session_id.as_deref() == Some(pid));
    } else if children_only {
        if let Some(caller) = ctx.calling_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            sessions.retain(|s| s.parent_session_id.as_deref() == Some(caller));
        } else {
            sessions.clear();
        }
    }

    let project_names = project_name_map(ctx.db).await?;

    if let Some(days) = older_than_days {
        let cutoff = Utc::now() - Duration::days(days);
        sessions.retain(|s| s.updated_at < cutoff);
    }

    if let Some(q) = query_arg {
        let q_lower = q.to_ascii_lowercase();
        let q_norm = normalize_lookup_key(q);
        sessions.retain(|s| {
            let proj_match = s
                .project_id
                .as_deref()
                .and_then(|pid| project_names.get(pid))
                .map(|pname| {
                    pname.to_ascii_lowercase().contains(&q_lower)
                        || (!q_norm.is_empty() && normalize_lookup_key(pname).contains(&q_norm))
                })
                .unwrap_or(false);
            s.id.eq_ignore_ascii_case(q)
                || s.title.to_ascii_lowercase().contains(&q_lower)
                || (!q_norm.is_empty() && normalize_lookup_key(&s.title).contains(&q_norm))
                || proj_match
        });
    }

    let total_matching = sessions.len();
    sessions.truncate(limit);

    let active_ids: HashSet<String> = ctx
        .acp_manager
        .active_turns
        .lock()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();

    let mut perm_counts: HashMap<String, usize> = HashMap::new();
    {
        let perms = ctx.acp_manager.pending_permissions.lock().await;
        for perm in perms.values() {
            *perm_counts.entry(perm.session_id.clone()).or_insert(0) += 1;
        }
    }

    let items: Vec<Value> = sessions
        .iter()
        .map(|s| {
            let is_running = active_ids.contains(&s.id);
            let pending_count = perm_counts.get(&s.id).copied().unwrap_or(0);
            let mut item = serialize_session_summary(s, &project_names, is_running, pending_count);
            if is_running {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("completionState".to_string(), json!("running"));
                    obj.insert("completionError".to_string(), Value::Null);
                    obj.insert("failureCategory".to_string(), Value::Null);
                }
            }
            item
        })
        .collect();

    Ok(json!({
        "sessions": items,
        "totalMatching": total_matching,
        "limit": limit,
    }))
}

fn is_tool_message_role(role: &str) -> bool {
    matches!(role, "tool" | "tool_call" | "tool_result" | "toolResult")
}

fn format_compact_tool_content(content: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        if let Some(obj) = parsed.as_object() {
            let title = obj
                .get("title")
                .or_else(|| obj.get("toolName"))
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let status = obj
                .get("status")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(t) = title {
                let summary = match status {
                    Some(st) => format!("[tool: {} ({})]", t, st),
                    None => format!("[tool: {}]", t),
                };
                return truncate_chars(&summary, COMPACT_TOOL_PREVIEW_MAX_CHARS);
            }
        }
    }
    truncate_chars(trimmed, COMPACT_TOOL_PREVIEW_MAX_CHARS)
}

pub async fn handle_get_session_status(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .or_else(|| opt_str(args, "query"))
        .or_else(|| opt_str(args, "title"))
        .or(ctx.calling_session_id)
        .ok_or_else(|| {
            AppControlError::invalid_params(
                "Must provide 'sessionId' or 'query' (or call from an active session).",
            )
        })?;
    let project_name = opt_str(args, "projectName");
    let message_limit = opt_i64_val(args, "recentMessageLimit")
        .or_else(|| opt_i64_val(args, "messageLimit"))
        .map(|n| n.clamp(0, MAX_STATUS_MESSAGE_LIMIT as i64) as usize)
        .unwrap_or(DEFAULT_STATUS_MESSAGE_LIMIT);
    let include_config_options = opt_bool_val(args, "includeConfigOptions").unwrap_or(true);
    let full_last_message = opt_bool_val(args, "fullLastMessage").unwrap_or(false);
    let include_changes = opt_bool_val(args, "includeChanges").unwrap_or(false);
    let include_tool_outputs = opt_bool_val(args, "includeToolOutputs").unwrap_or(false);

    let session = resolve_session(ctx.db, session_query, project_name).await?;
    let project_names = project_name_map(ctx.db).await?;
    let live_state = service::get_session_live_state_for_session(
        ctx.db,
        &ctx.acp_manager,
        session.id.clone(),
    )
    .await;

    let all_messages = service::list_messages_for_session(ctx.db, session.id.clone())
        .await
        .map_err(AppControlError::internal)?;
    let (pending_questions, pending_question_id) =
        extract_pending_ask_questions_with_id(&all_messages);

    let last_assistant_message: Option<String> = all_messages
        .iter()
        .rev()
        .find(|m| {
            m.role == "assistant"
                && m.visibility == crate::models::MESSAGE_VISIBILITY_VISIBLE
                && !m.content.trim().is_empty()
        })
        .or_else(|| {
            all_messages
                .iter()
                .rev()
                .find(|m| m.role == "assistant" && !m.content.trim().is_empty())
        })
        .map(|m| {
            if full_last_message {
                truncate_chars(m.content.trim(), FULL_LAST_ASSISTANT_MESSAGE_MAX_CHARS)
            } else {
                crate::captain::extract_tail_summary(&m.content, LAST_ASSISTANT_MESSAGE_MAX_CHARS)
            }
        });

    let recent_messages: Vec<Value> = if message_limit == 0 {
        Vec::new()
    } else {
        let filtered_messages: Vec<&Message> = all_messages
            .iter()
            .filter(|m| include_changes || m.role != "changes")
            .collect();
        let start_idx = filtered_messages.len().saturating_sub(message_limit);
        filtered_messages[start_idx..]
            .iter()
            .map(|m| {
                let content = if is_tool_message_role(&m.role) && !include_tool_outputs {
                    format_compact_tool_content(&m.content)
                } else {
                    truncate_chars(&m.content, MESSAGE_PREVIEW_MAX_CHARS)
                };
                json!({
                    "id": m.id,
                    "role": m.role,
                    "content": content,
                    "createdAt": m.created_at.to_rfc3339(),
                })
            })
            .collect()
    };

    let is_running = live_state.as_ref().map(|ls| ls.is_running).unwrap_or(false);
    let pending_permissions = live_state
        .as_ref()
        .map(|ls| ls.pending_permissions.clone())
        .unwrap_or_default();
    let streaming_text_preview = live_state
        .as_ref()
        .map(|ls| truncate_chars(&ls.streaming_text, STREAMING_PREVIEW_MAX_CHARS))
        .unwrap_or_default();
    let streaming_thought_preview = live_state
        .as_ref()
        .map(|ls| truncate_chars(&ls.streaming_thought, STREAMING_PREVIEW_MAX_CHARS))
        .unwrap_or_default();

    let config_options = service::resolve_session_config_options_with_sink(
        ctx.db,
        &ctx.acp_manager,
        &session,
        Some(std::time::Duration::from_secs(5)),
        ctx.sink.cloned(),
    )
    .await;
    let overrides = session_config_overrides(ctx.db, &ctx.acp_manager, &session.id).await;
    let resolved = effective_resolved_config(&session, &config_options, &overrides);
    let context_percent = session_context_percent(ctx.db, &session.id).await;
    let permission_policy = effective_permission_policy(ctx, &session).await;

    let pending_permission_id = pending_permissions
        .first()
        .and_then(|p| p.get("requestId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let (pending_action_type, pending_action_id) = if !pending_permissions.is_empty() {
        ("permission", pending_permission_id)
    } else if pending_questions.is_some() {
        ("question", pending_question_id)
    } else {
        ("none", None)
    };

    let live_completion = ctx.acp_manager.get_completion_state(&session.id);
    let remote_live_completion = live_state.as_ref().and_then(|ls| {
        ls.completion_state
            .clone()
            .map(|state| (state, ls.completion_error.clone(), ls.failure_category.clone()))
    });
    let (completion_state, completion_error, failure_category) = if is_running {
        ("running".to_string(), None, None)
    } else if let Some(record) = live_completion {
        (record.state, record.error, record.failure_category)
    } else if let Some((state, error, category)) = remote_live_completion {
        (state, error, category)
    } else if let Some(state) = session.completion_state.clone() {
        (
            state,
            session.completion_error.clone(),
            session.failure_category.clone(),
        )
    } else {
        ("idle".to_string(), None, None)
    };

    let teamwork_summary: Option<Value> = match crate::teamwork::list_teamwork_runs_for_session(
        ctx.db,
        session.id.clone(),
    )
    .await
    {
        Ok(runs) if !runs.is_empty() => {
            let latest = &runs[0];
            let tasks = crate::teamwork::list_teamwork_tasks(ctx.db, &latest.id)
                .await
                .unwrap_or_default();
            let completed = tasks.iter().filter(|t| t.status == "completed").count();
            let in_progress = tasks.iter().filter(|t| t.status == "in_progress").count();
            let failed = tasks.iter().filter(|t| t.status == "failed").count();
            let pending = tasks.iter().filter(|t| t.status == "pending").count();
            Some(json!({
                "runId": latest.id,
                "status": latest.status,
                "goalPrompt": truncate_chars(&latest.goal_prompt, 200),
                "totalTasks": tasks.len(),
                "completedTasks": completed,
                "inProgressTasks": in_progress,
                "pendingTasks": pending,
                "failedTasks": failed,
            }))
        }
        _ => None,
    };

    let mut session_summary = serialize_session_summary(
        &session,
        &project_names,
        is_running,
        pending_permissions.len(),
    );
    if let Some(obj) = session_summary.as_object_mut() {
        let effective_active_model = resolved
            .model
            .clone()
            .or_else(|| session.active_model.clone())
            .or_else(|| session.resolved_model.clone());
        obj.insert("resolvedModel".to_string(), json!(resolved.model));
        obj.insert("activeModel".to_string(), json!(effective_active_model));
        obj.insert("fallbackUsed".to_string(), json!(session.fallback_used));
        obj.insert("fallbackReason".to_string(), json!(session.fallback_reason));
        obj.insert("originalModel".to_string(), json!(session.original_model));
        obj.insert(
            "originalAgentConnectionId".to_string(),
            json!(session.original_agent_connection_id),
        );
        obj.insert(
            "fallbackDisabled".to_string(),
            json!(session.fallback_disabled),
        );
        obj.insert(
            "fallbackSkippedReason".to_string(),
            json!(session.fallback_skipped_reason),
        );
        obj.insert(
            "fallbackSkippedDetail".to_string(),
            json!(session.fallback_skipped_detail),
        );
        obj.insert("resolvedMode".to_string(), json!(resolved.mode));
        obj.insert("thoughtLevel".to_string(), json!(resolved.thought_level));
        obj.insert("effortLevel".to_string(), json!(resolved.effort_level));
        obj.insert("contextMode".to_string(), json!(resolved.context_mode));
        obj.insert(
            "completionState".to_string(),
            json!(completion_state),
        );
        obj.insert("completionError".to_string(), json!(completion_error));
        obj.insert("failureCategory".to_string(), json!(failure_category));
    }

    let mut response = json!({
        "session": session_summary,
        "isRunning": is_running,
        "pendingPermissionCount": pending_permissions.len(),
        "pendingPermissions": pending_permissions,
        "pendingQuestions": pending_questions,
        "pendingActionType": pending_action_type,
        "pendingActionId": pending_action_id,
        "streamingTextPreview": streaming_text_preview,
        "streamingThoughtPreview": streaming_thought_preview,
        "lastAssistantMessage": last_assistant_message,
        "totalMessageCount": all_messages.len(),
        "recentMessages": recent_messages,
        "teamwork": teamwork_summary,
        "resolvedModel": resolved.model,
        "activeModel": resolved.model.clone().or_else(|| session.active_model.clone()).or_else(|| session.resolved_model.clone()),
        "fallbackUsed": session.fallback_used,
        "fallbackReason": session.fallback_reason,
        "originalModel": session.original_model,
        "originalAgentConnectionId": session.original_agent_connection_id,
        "fallbackDisabled": session.fallback_disabled,
        "fallbackSkippedReason": session.fallback_skipped_reason,
        "fallbackSkippedDetail": session.fallback_skipped_detail,
        "resolvedMode": resolved.mode,
        "thoughtLevel": resolved.thought_level,
        "effortLevel": resolved.effort_level,
        "contextMode": resolved.context_mode,
        "contextPercent": context_percent,
        "permissionPolicy": permission_policy,
        "completionState": completion_state,
        "completionError": completion_error,
        "failureCategory": failure_category,
    });
    if include_config_options {
        if let Some(obj) = response.as_object_mut() {
            obj.insert("configOptions".to_string(), json!(config_options));
        }
    }
    Ok(response)
}

async fn ensure_captain_child_target(
    ctx: &WorkspaceContext<'_>,
    target: &Session,
    action: &str,
) -> Result<(), AppControlError> {
    let Some(caller_id) = ctx
        .calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(AppControlError::permission_denied(format!(
            "'{}' requires an active Captain session context.",
            action
        )));
    };
    if target.id == caller_id {
        return Err(AppControlError::self_target_forbidden(action));
    }
    if !crate::captain::is_captain_session(ctx.db, caller_id).await {
        return Err(AppControlError::permission_denied(format!(
            "'{}' is only available to Captain sessions controlling child sessions.",
            action
        )));
    }
    let mut current = target.parent_session_id.clone();
    let mut depth = 0;
    while let Some(parent_id) = current {
        if parent_id == caller_id {
            return Ok(());
        }
        if depth >= 8 {
            break;
        }
        depth += 1;
        current = service::get_session(ctx.db, parent_id)
            .await
            .ok()
            .and_then(|s| s.parent_session_id);
    }
    Err(AppControlError::permission_denied(format!(
        "Session '{}' ({}) is not a child of the calling Captain session.",
        target.title, target.id
    )))
}

async fn describe_worker_node(ctx: &WorkspaceContext<'_>, session: &Session) -> Option<String> {
    let node_id = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let name = service::get_worker_node(ctx.db, node_id.to_string())
        .await
        .ok()
        .map(|n| n.name)
        .unwrap_or_else(|| node_id.to_string());
    Some(format!("'{}' ({})", name, node_id))
}

async fn session_commands_for_compact(
    ctx: &WorkspaceContext<'_>,
    session: &Session,
) -> Vec<AvailableCommand> {
    let mut commands = service::list_session_available_commands(
        &ctx.acp_manager,
        session.id.clone(),
    )
    .await
    .unwrap_or_default();
    if commands.is_empty() {
        if let Some(agent_id) = session
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            commands = ctx
                .acp_manager
                .probed_available_commands
                .lock()
                .await
                .get(agent_id)
                .cloned()
                .unwrap_or_default();
        }
    }
    commands
}

pub async fn handle_get_session_config_options(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .or_else(|| opt_str(args, "query"))
        .or_else(|| opt_str(args, "title"))
        .or(ctx.calling_session_id)
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
    let session = resolve_session(ctx.db, session_query, opt_str(args, "projectName")).await?;
    let config_options = service::resolve_session_config_options_with_sink(
        ctx.db,
        &ctx.acp_manager,
        &session,
        Some(std::time::Duration::from_secs(5)),
        ctx.sink.cloned(),
    )
    .await;
    let overrides = session_config_overrides(ctx.db, &ctx.acp_manager, &session.id).await;
    let resolved = effective_resolved_config(&session, &config_options, &overrides);
    let permission_policy = effective_permission_policy(ctx, &session).await;
    let local_agent_id = session
        .agent_connection_id
        .clone()
        .filter(|s| !s.trim().is_empty());
    let effective_agent_id = local_agent_id.clone().or_else(|| {
        session
            .remote_agent_connection_id
            .clone()
            .filter(|s| !s.trim().is_empty())
    });
    let agent_name = match local_agent_id.as_deref() {
        Some(agent_id) => service::get_agent_connection(ctx.db, agent_id.to_string())
            .await
            .ok()
            .map(|a| a.name),
        None => None,
    };
    Ok(json!({
        "sessionId": session.id,
        "agentConnectionId": effective_agent_id,
        "agentName": agent_name,
        "workerNodeId": session.worker_node_id,
        "configOptions": config_options,
        "availableModels": config_option_choices(&config_options, "model"),
        "availableModes": config_option_choices(&config_options, "mode"),
        "resolvedModel": resolved.model,
        "resolvedMode": resolved.mode,
        "thoughtLevel": resolved.thought_level,
        "effortLevel": resolved.effort_level,
        "contextMode": resolved.context_mode,
        "permissionPolicy": permission_policy,
        "contextModeOptions": ["recent", "full", "compacted", "fresh"],
    }))
}

pub async fn handle_set_session_config_option(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
    let config_id = opt_str(args, "configId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'configId'."))?;
    let value = args
        .get("value")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppControlError::invalid_params("Missing required non-empty 'value'."))?;

    let session = resolve_session(ctx.db, session_query, None).await?;
    ensure_captain_child_target(ctx, &session, "app_set_session_config_option").await?;

    let config_options = service::resolve_session_config_options(
        ctx.db,
        &ctx.acp_manager,
        &session,
        Some(std::time::Duration::from_secs(5)),
    )
    .await;

    let (effective_config_id, applied_value, updated_options) =
        if let Some(option) = service::find_session_config_option(&config_options, config_id) {
            let canonical = service::validate_config_option_value(option, value)
                .map_err(AppControlError::invalid_params)?;
            let option_id = option.id.clone();
            let updated = service::set_session_config_option(
                ctx.sink.cloned(),
                ctx.db,
                &ctx.acp_manager,
                session.id.clone(),
                option_id.clone(),
                canonical.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            (option_id, canonical, updated)
        } else {
            let normalized = service::normalized_config_key(config_id);
            if matches!(
                normalized.as_str(),
                "contextmode" | "context" | "compact" | "compaction" | "compactionmode"
            ) {
                let mode = ContextTransferMode::from_str_opt(value).ok_or_else(|| {
                    AppControlError::invalid_params(format!(
                        "Invalid value '{}' for '{}'. Valid values: recent, full, compacted, fresh",
                        value, config_id
                    ))
                })?;
                let mode_str = mode.as_str().to_string();
                sqlx::query(
                    "UPDATE sessions SET pending_context_mode = ?, resolved_context_mode = ? WHERE id = ?",
                )
                .bind(&mode_str)
                .bind(&mode_str)
                .bind(&session.id)
                .execute(ctx.db)
                .await
                .map_err(|e| AppControlError::internal(e.to_string()))?;
                ("contextMode".to_string(), mode_str, config_options)
            } else {
                let available: Vec<String> =
                    config_options.iter().map(|o| o.id.clone()).collect();
                let available_label = if available.is_empty() {
                    "(none advertised by agent)".to_string()
                } else {
                    available.join(", ")
                };
                return Err(AppControlError::invalid_params(format!(
                    "Unknown config option '{}' for session '{}'. Available options: {}",
                    config_id, session.id, available_label
                )));
            }
        };

    let updated_session = service::get_session(ctx.db, session.id.clone())
        .await
        .unwrap_or(session);
    let overrides = session_config_overrides(ctx.db, &ctx.acp_manager, &updated_session.id).await;
    let resolved = effective_resolved_config(&updated_session, &updated_options, &overrides);
    let context_percent = session_context_percent(ctx.db, &updated_session.id).await;
    emit_app_control_changed(ctx.sink, "sessions");

    Ok(json!({
        "ok": true,
        "sessionId": updated_session.id,
        "configId": effective_config_id,
        "value": applied_value,
        "configOptions": updated_options,
        "resolvedModel": resolved.model,
        "resolvedMode": resolved.mode,
        "thoughtLevel": resolved.thought_level,
        "effortLevel": resolved.effort_level,
        "contextMode": resolved.context_mode,
        "contextPercent": context_percent,
    }))
}

async fn resolve_agent_options_for_create(
    ctx: &WorkspaceContext<'_>,
    agent_id: &str,
    project: Option<&Project>,
) -> Result<Vec<SessionConfigOption>, AppControlError> {
    let cached = ctx
        .acp_manager
        .probed_options
        .lock()
        .await
        .get(agent_id)
        .cloned()
        .unwrap_or_default();
    let mut options = if cached.is_empty() {
        let cwd = project
            .map(|p| p.working_dir.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        service::probe_agent_config_options_with_timeout(
            ctx.db,
            &ctx.acp_manager,
            agent_id.to_string(),
            cwd,
            std::time::Duration::from_secs(10),
        )
        .await
        .map_err(|e| {
            AppControlError::action_failed(format!("Could not load config options for agent: {}", e))
        })?
    } else {
        cached
    };
    if let Ok(agent) = service::get_agent_connection(ctx.db, agent_id.to_string()).await {
        let defaults = service::merge_default_config_options_for_catalog(
            &options,
            &agent.default_config_options,
            project.map(|p| p.default_config_options.as_str()),
        );
        service::apply_config_option_values(&mut options, &defaults);
    }
    Ok(options)
}

struct ResolvedChildSpawnConfig {
    agent_id: Option<String>,
    config_overrides: Vec<(String, String)>,
    resolved_options: Option<Vec<SessionConfigOption>>,
}

fn find_option_for_saved_key<'a>(
    options: &'a [SessionConfigOption],
    raw_key: &str,
) -> Option<&'a SessionConfigOption> {
    if let Some(opt) = service::find_session_config_option(options, raw_key) {
        return Some(opt);
    }
    let lower = raw_key.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "thought" | "thoughtlevel" | "thought_level" | "effort" | "effortlevel" | "effort_level"
    ) {
        return service::find_session_config_option(options, "thought")
            .or_else(|| service::find_session_config_option(options, "effort"));
    }
    None
}

/// Resolve the calling Captain session's current agent for child-session inheritance.
/// Returns `None` when the caller is not a Captain, has no agent, or the agent connection
/// no longer exists (so callers fall back to project/global default instead of a dangling id).
async fn resolve_inherited_captain_agent(
    ctx: &WorkspaceContext<'_>,
    caller_is_captain: bool,
    calling_session: Option<&Session>,
) -> Option<String> {
    if !caller_is_captain {
        return None;
    }
    let agent_id = calling_session
        .and_then(|s| s.agent_connection_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    match service::get_agent_connection(ctx.db, agent_id.to_string()).await {
        Ok(agent) => Some(agent.id),
        Err(_) => {
            eprintln!(
                "[helix] Warning: Captain session agent '{}' no longer exists; falling back to project/global default agent.",
                agent_id
            );
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn resolve_child_spawn_agent_and_config(
    ctx: &WorkspaceContext<'_>,
    caller_is_captain: bool,
    calling_session: Option<&Session>,
    resolved_project: Option<&Project>,
    resolved_worker_node_id: Option<&str>,
    agent_id_arg: Option<&str>,
    agent_name_arg: Option<&str>,
    model_arg: Option<&str>,
    mode_arg: Option<&str>,
    reasoning_arg: Option<&str>,
    extra_config_options: &BTreeMap<String, String>,
) -> Result<ResolvedChildSpawnConfig, AppControlError> {
    // Remote worker sessions must NOT silently inject a local-only captainDefaultChildAgentId
    // or fail create-time validation against a local catalog.
    if let Some(node_id) = resolved_worker_node_id {
        // A coordinator-local agent reference is not a valid worker-side agent ID.
        // Drop it so the worker resolves its own default instead of failing probe/lookup
        // with "Agent connection not found"; keep worker-side pins opaque.
        let explicit_remote_agent_id = if let Some(aid) = agent_id_arg {
            match resolve_agent_connection(ctx.db, aid).await {
                Ok(_local_agent) => None,
                Err(_) => Some(aid.to_string()),
            }
        } else if let Some(aname) = agent_name_arg {
            match resolve_agent_connection(ctx.db, aname).await {
                Ok(_local_agent) => None,
                Err(_) => Some(aname.to_string()),
            }
        } else {
            None
        };
        let mapped_remote_agent_id = if let Some(proj) = resolved_project {
            crate::worker_nodes::list_project_node_mappings(ctx.db, Some(&proj.id), Some(node_id))
                .await
                .ok()
                .and_then(|mut mappings| mappings.pop())
                .and_then(|m| m.remote_agent_connection_id)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        let resolved_agent_id = explicit_remote_agent_id.or(mapped_remote_agent_id);

        let mut override_map: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in extra_config_options {
            let ck = k.trim();
            let cv = v.trim();
            if !ck.is_empty() && !cv.is_empty() {
                override_map.insert(ck.to_string(), cv.to_string());
            }
        }
        if let Some(model) = model_arg {
            override_map.insert("model".to_string(), model.to_string());
        }
        if let Some(mode) = mode_arg {
            override_map.insert("mode".to_string(), mode.to_string());
        }
        if let Some(reasoning) = reasoning_arg {
            override_map.insert("thought_level".to_string(), reasoning.to_string());
        }
        let config_overrides: Vec<(String, String)> = override_map.into_iter().collect();

        return Ok(ResolvedChildSpawnConfig {
            agent_id: resolved_agent_id,
            config_overrides,
            resolved_options: None,
        });
    }

    let ui_settings = if caller_is_captain {
        Some(crate::ui_preferences::get_ui_settings(ctx.db).await)
    } else {
        None
    };
    let saved_default_agent_id = ui_settings
        .as_ref()
        .and_then(|s| s.captain_default_child_agent_id.clone());

    // Precedence for Captain callers: Explicit ad-hoc args > Settings -> Captain child default
    // > Inherit from Captain's current agent > project default > global default.
    // Inherit is always eligible for Captain callers (even when the project has a default agent),
    // but only when the Captain's agent connection still exists.
    let (resolved_agent_id, saved_defaults_eligible) = if let Some(aid) = agent_id_arg {
        let resolved = resolve_agent_connection(ctx.db, aid).await?.id;
        let eligible = if !caller_is_captain {
            false
        } else if let Some(ref saved_aid) = saved_default_agent_id {
            resolved == *saved_aid
        } else {
            calling_session
                .and_then(|s| s.agent_connection_id.as_deref())
                .map(|cid| cid == resolved)
                .unwrap_or(false)
        };
        (Some(resolved), eligible)
    } else if let Some(aname) = agent_name_arg {
        let resolved = resolve_agent_connection(ctx.db, aname).await?.id;
        let eligible = if !caller_is_captain {
            false
        } else if let Some(ref saved_aid) = saved_default_agent_id {
            resolved == *saved_aid
        } else {
            calling_session
                .and_then(|s| s.agent_connection_id.as_deref())
                .map(|cid| cid == resolved)
                .unwrap_or(false)
        };
        (Some(resolved), eligible)
    } else if caller_is_captain {
        if let Some(saved_aid) = &saved_default_agent_id {
            match service::get_agent_connection(ctx.db, saved_aid.clone()).await {
                Ok(agent) => (Some(agent.id), true),
                Err(_) => {
                    eprintln!(
                        "[helix] Warning: saved captainDefaultChildAgentId '{}' no longer exists; falling back to Inherit from Captain.",
                        saved_aid
                    );
                    (
                        resolve_inherited_captain_agent(ctx, caller_is_captain, calling_session)
                            .await,
                        false,
                    )
                }
            }
        } else {
            (
                resolve_inherited_captain_agent(ctx, caller_is_captain, calling_session).await,
                true,
            )
        }
    } else {
        (None, false)
    };

    let saved_opts: HashMap<String, String> = if saved_defaults_eligible {
        ui_settings
            .map(|s| s.captain_default_child_config_options)
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let has_explicit_config =
        model_arg.is_some() || mode_arg.is_some() || reasoning_arg.is_some();
    let has_extra_config = !extra_config_options.is_empty();

    if !has_explicit_config && !has_extra_config && saved_opts.is_empty() {
        return Ok(ResolvedChildSpawnConfig {
            agent_id: resolved_agent_id,
            config_overrides: Vec::new(),
            resolved_options: None,
        });
    }

    let config_agent_id = match &resolved_agent_id {
        Some(id) => Some(id.clone()),
        None => match resolved_project.and_then(|p| p.default_agent_connection_id.clone()) {
            Some(id) => Some(id),
            None => service::fetch_default_agent_id(ctx.db).await,
        },
    };

    let Some(aid) = config_agent_id else {
        if has_explicit_config {
            return Err(AppControlError::invalid_params(
                "Cannot apply model/mode/thoughtLevel without an agent connection.",
            ));
        }
        if has_extra_config {
            let direct_overrides: Vec<(String, String)> = extra_config_options
                .iter()
                .filter_map(|(k, v)| {
                    let ck = k.trim();
                    let cv = v.trim();
                    if ck.is_empty() || cv.is_empty() {
                        None
                    } else {
                        Some((ck.to_string(), cv.to_string()))
                    }
                })
                .collect();
            return Ok(ResolvedChildSpawnConfig {
                agent_id: resolved_agent_id,
                config_overrides: direct_overrides,
                resolved_options: None,
            });
        }
        eprintln!(
            "[helix] Warning: skipping Captain child default config options because no agent connection could be resolved."
        );
        return Ok(ResolvedChildSpawnConfig {
            agent_id: resolved_agent_id,
            config_overrides: Vec::new(),
            resolved_options: None,
        });
    };

    let mut options = match resolve_agent_options_for_create(ctx, &aid, resolved_project).await {
        Ok(opts) => opts,
        Err(err) => {
            if has_explicit_config {
                return Err(err);
            }
            if has_extra_config {
                let direct_overrides: Vec<(String, String)> = extra_config_options
                    .iter()
                    .filter_map(|(k, v)| {
                        let ck = k.trim();
                        let cv = v.trim();
                        if ck.is_empty() || cv.is_empty() {
                            None
                        } else {
                            Some((ck.to_string(), cv.to_string()))
                        }
                    })
                    .collect();
                return Ok(ResolvedChildSpawnConfig {
                    agent_id: resolved_agent_id,
                    config_overrides: direct_overrides,
                    resolved_options: None,
                });
            }
            eprintln!(
                "[helix] Warning: could not load config catalog for agent '{}' while applying Captain child defaults ({}); falling back to agent defaults.",
                aid, err.message
            );
            return Ok(ResolvedChildSpawnConfig {
                agent_id: resolved_agent_id,
                config_overrides: Vec::new(),
                resolved_options: None,
            });
        }
    };

    let mut override_map: BTreeMap<String, String> = BTreeMap::new();

    // 1. Apply eligible saved Captain child defaults (best-effort; stale/unsupported entries warn & skip).
    if !saved_opts.is_empty() {
        let mut sorted_saved: Vec<(&String, &String)> = saved_opts.iter().collect();
        sorted_saved.sort_by(|a, b| a.0.cmp(b.0));
        for (raw_key, raw_val) in sorted_saved {
            let Some(option) = find_option_for_saved_key(&options, raw_key) else {
                eprintln!(
                    "[helix] Warning: ignoring unsupported Captain child default config option '{}' for agent '{}'.",
                    raw_key, aid
                );
                continue;
            };
            match service::validate_config_option_value(option, raw_val) {
                Ok(valid_val) => {
                    override_map.insert(option.id.clone(), valid_val);
                }
                Err(reason) => {
                    eprintln!(
                        "[helix] Warning: ignoring stale Captain child default '{}'='{}' for agent '{}': {}",
                        raw_key, raw_val, aid, reason
                    );
                }
            }
        }
    }

    // 2. Apply explicit extra provider configOptions (e.g. Devin org_id/repos/playbook_id/snapshot_id/max_acu_limit or Hermes options).
    for (raw_key, raw_val) in extra_config_options {
        let ck = raw_key.trim();
        let cv = raw_val.trim();
        if ck.is_empty() || cv.is_empty() {
            continue;
        }
        if let Some(option) = find_option_for_saved_key(&options, ck) {
            if option.options.is_empty() {
                override_map.insert(option.id.clone(), cv.to_string());
            } else {
                match service::validate_config_option_value(option, cv) {
                    Ok(valid_val) => {
                        override_map.insert(option.id.clone(), valid_val);
                    }
                    Err(_) => {
                        // Allow provider-specific free-form values (e.g. Devin repo/playbook/snapshot IDs not yet in cached catalog).
                        override_map.insert(option.id.clone(), cv.to_string());
                    }
                }
            }
        } else {
            override_map.insert(ck.to_string(), cv.to_string());
        }
    }

    // 3. Apply explicit ad-hoc overrides strictly (always win over saved defaults and extra configOptions).
    if let Some(model) = model_arg {
        let option = service::find_session_config_option(&options, "model").ok_or_else(|| {
            AppControlError::invalid_params(
                "Agent does not advertise a 'model' config option; cannot set 'model'.",
            )
        })?;
        let value = service::validate_config_option_value(option, model)
            .map_err(AppControlError::invalid_params)?;
        override_map.insert(option.id.clone(), value);
    }
    if let Some(mode_value) = mode_arg {
        let option = service::find_session_config_option(&options, "mode").ok_or_else(|| {
            AppControlError::invalid_params(
                "Agent does not advertise a 'mode' config option; cannot set 'mode'.",
            )
        })?;
        let value = service::validate_config_option_value(option, mode_value)
            .map_err(AppControlError::invalid_params)?;
        override_map.insert(option.id.clone(), value);
    }
    if let Some(thought) = reasoning_arg {
        let option = service::find_session_config_option(&options, "thought")
            .or_else(|| service::find_session_config_option(&options, "effort"))
            .ok_or_else(|| {
                AppControlError::invalid_params(
                    "Agent does not advertise a thought/effort config option.",
                )
            })?;
        let value = service::validate_config_option_value(option, thought)
            .map_err(AppControlError::invalid_params)?;
        override_map.insert(option.id.clone(), value);
    }

    if override_map.is_empty() {
        return Ok(ResolvedChildSpawnConfig {
            agent_id: resolved_agent_id,
            config_overrides: Vec::new(),
            resolved_options: None,
        });
    }

    let hash_overrides: HashMap<String, String> = override_map
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    service::apply_config_option_values(&mut options, &hash_overrides);
    let config_overrides: Vec<(String, String)> = override_map.into_iter().collect();

    Ok(ResolvedChildSpawnConfig {
        agent_id: resolved_agent_id,
        config_overrides,
        resolved_options: Some(options),
    })
}

pub async fn handle_create_session(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let standalone = opt_bool_val(args, "standalone").unwrap_or(false);
    let project_id_arg = opt_str(args, "projectId");
    let project_name_arg = opt_str(args, "projectName");
    let title_arg = opt_str(args, "title");
    let agent_id_arg = opt_str(args, "agentId");
    let agent_name_arg = opt_str(args, "agentName");
    let model_arg = opt_str(args, "model");
    let mode_arg = opt_str(args, "mode");
    let thought_level_arg = opt_str(args, "thoughtLevel");
    let effort_level_arg = opt_str(args, "effortLevel");
    let context_mode_arg = opt_str(args, "contextMode");
    if let (Some(thought), Some(effort)) = (thought_level_arg, effort_level_arg) {
        if !thought.eq_ignore_ascii_case(effort) {
            return Err(AppControlError::invalid_params(
                "'thoughtLevel' and 'effortLevel' cannot be set to different values.",
            ));
        }
    }
    let reasoning_arg = thought_level_arg.or(effort_level_arg);
    let mut extra_config_options: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw_opts) = args.get("configOptions").and_then(|v| v.as_object()) {
        for (k, v) in raw_opts {
            if let Some(s) = v.as_str() {
                let ck = k.trim();
                let cv = s.trim();
                if !ck.is_empty() && !cv.is_empty() {
                    extra_config_options.insert(ck.to_string(), cv.to_string());
                }
            }
        }
    }
    let use_worktree_arg = opt_bool_val(args, "useWorktree");
    let lightweight = opt_bool_val(args, "lightweight").unwrap_or(false);
    let branch_name_arg = opt_str(args, "branchName");
    let worker_node_ref = opt_str(args, "workerNodeId").or_else(|| opt_str(args, "workerNodeName"));
    let parent_session_id_arg = opt_str(args, "parentSessionId");
    let prompt_arg = opt_str(args, "prompt");
    let focus = opt_bool_val(args, "focus").unwrap_or(false);
    let include_config_options = opt_bool_val(args, "includeConfigOptions").unwrap_or(true);
    let attachment_inputs = parse_mcp_attachments(ctx, args).await?;
    let attachment_count = attachment_inputs.len();
    if attachment_count > 0 && prompt_arg.is_none() {
        return Err(AppControlError::invalid_params(
            "'attachments' requires 'prompt' on app_create_session.",
        ));
    }

    let calling_session: Option<Session> = match ctx
        .calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(cid) => service::get_session(ctx.db, cid.to_string()).await.ok(),
        None => None,
    };
    let caller_is_captain = calling_session
        .as_ref()
        .map(|s| {
            s.session_kind
                .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN)
        })
        .unwrap_or(false);

    let resolved_project: Option<Project> = if standalone {
        None
    } else if let Some(pid) = project_id_arg {
        Some(resolve_project(ctx.db, pid).await?)
    } else if let Some(pname) = project_name_arg {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Standalone => None,
            ProjectTarget::Project(p) => Some(p),
        }
    } else if caller_is_captain {
        // Project-scoped Captains default child sessions to their own project.
        if let Some(ref captain_pid) = calling_session.as_ref().and_then(|s| s.project_id.clone()) {
            resolve_project(ctx.db, captain_pid).await.ok()
        } else {
            None
        }
    } else {
        None
    };

    let mut validated_context_mode: Option<String> = None;
    if let Some(raw_context_mode) = context_mode_arg {
        let mode = ContextTransferMode::from_str_opt(raw_context_mode).ok_or_else(|| {
            AppControlError::invalid_params(format!(
                "Invalid 'contextMode' '{}'. Expected recent, full, compacted, or fresh.",
                raw_context_mode
            ))
        })?;
        validated_context_mode = Some(mode.as_str().to_string());
    }

    let worker_opts = if let Some(raw_node) = worker_node_ref {
        let resolved_node_id = crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node)
            .await
            .ok_or_else(|| {
                AppControlError::not_found(format!(
                    "Remote worker node '{}' not found or disabled.",
                    raw_node
                ))
            })?;
        Some(crate::worker::CreateSessionWorkerOptions {
            worker_node_id: Some(resolved_node_id),
            remote_working_dir: None,
            remote_sync_mode: None,
            save_project_mapping: Some(false),
        })
    } else {
        None
    };

    let resolved_spawn = resolve_child_spawn_agent_and_config(
        ctx,
        caller_is_captain,
        calling_session.as_ref(),
        resolved_project.as_ref(),
        worker_opts
            .as_ref()
            .and_then(|o| o.worker_node_id.as_deref()),
        agent_id_arg,
        agent_name_arg,
        model_arg,
        mode_arg,
        reasoning_arg,
        &extra_config_options,
    )
    .await?;
    let resolved_agent_id = resolved_spawn.agent_id;
    let create_overrides = resolved_spawn.config_overrides;
    let create_options = resolved_spawn.resolved_options;

    let title = title_arg
        .map(str::to_string)
        .unwrap_or_else(|| {
            if resolved_project.is_some() {
                "New chat".to_string()
            } else {
                "Quick chat".to_string()
            }
        });

    let effective_parent_session_id: Option<String> = if let Some(pid) = parent_session_id_arg {
        Some(pid.to_string())
    } else if caller_is_captain {
        calling_session.as_ref().map(|s| s.id.clone())
    } else {
        None
    };

    let mut session = service::create_session_with_worker(
        ctx.db,
        resolved_project.as_ref().map(|p| p.id.clone()),
        title,
        resolved_agent_id,
        worker_opts,
    )
    .await
    .map_err(AppControlError::action_failed)?;

    if let Some(ref parent_id) = effective_parent_session_id {
        sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
            .bind(parent_id)
            .bind(&session.id)
            .execute(ctx.db)
            .await
            .map_err(|e| AppControlError::internal(e.to_string()))?;
        session.parent_session_id = Some(parent_id.clone());
    }

    if lightweight {
        sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
            .bind(crate::models::SESSION_KIND_HELPER)
            .bind(&session.id)
            .execute(ctx.db)
            .await
            .map_err(|e| AppControlError::internal(e.to_string()))?;
        session.session_kind = crate::models::SESSION_KIND_HELPER.to_string();
    }

    let should_use_worktree = if lightweight || session.worker_node_id.is_some() {
        false
    } else {
        match use_worktree_arg {
            Some(flag) => flag,
            None => {
                caller_is_captain
                    && resolved_project
                        .as_ref()
                        .and_then(|p| p.default_use_worktree)
                        .unwrap_or(false)
            }
        }
    };

    if should_use_worktree {
        session = service::create_session_worktree_with_sink(
            ctx.sink,
            ctx.db,
            &ctx.acp_manager,
            session.id.clone(),
            branch_name_arg.map(str::to_string),
        )
        .await
        .map_err(AppControlError::action_failed)?;
    }

    if !create_overrides.is_empty() {
        service::merge_session_config_overrides(
            ctx.db,
            &ctx.acp_manager,
            &session.id,
            &create_overrides,
        )
        .await;
    }
    if let Some(context_mode) = &validated_context_mode {
        sqlx::query(
            "UPDATE sessions SET pending_context_mode = ?, resolved_context_mode = ? WHERE id = ?",
        )
        .bind(context_mode)
        .bind(context_mode)
        .bind(&session.id)
        .execute(ctx.db)
        .await
        .map_err(|e| AppControlError::internal(e.to_string()))?;
        session.pending_context_mode = Some(context_mode.clone());
        session.resolved_context_mode = Some(context_mode.clone());
    }
    if let Some(options) = &create_options {
        let mut resolved = service::resolved_config_from_options(options);
        if validated_context_mode.is_some() {
            resolved.context_mode = validated_context_mode.clone();
        }
        service::persist_session_resolved_config(ctx.db, &session.id, &resolved).await;
        session.resolved_model = resolved.model;
        session.resolved_mode = resolved.mode;
        session.resolved_thought_level = resolved.thought_level;
        session.resolved_effort_level = resolved.effort_level;
        session.resolved_context_mode = resolved.context_mode;
    }

    let prompt_attachments = if attachment_inputs.is_empty() {
        None
    } else {
        Some(materialize_mcp_attachments(ctx, &session.id, attachment_inputs).await?)
    };

    let mut prompt_dispatched = false;
    let mut queued_summary: Option<crate::workstream_governor::QueuedWorkstreamSummary> = None;
    if let Some(prompt) = prompt_arg {
        let is_remote = service::session_is_remote_workstream(ctx.db, &session.id).await;
        let attachments_for_prompt = prompt_attachments.clone();

        service::create_agent_prompt_message_with_store(
            ctx.db,
            &ctx.acp_manager,
            &session.id,
            prompt,
            attachments_for_prompt.clone(),
        )
        .await
        .map_err(AppControlError::action_failed)?;

        let payload = match attachments_for_prompt.clone() {
            Some(attachments) => {
                crate::workstream_governor::QueuedWorkstreamPayload::SessionPromptWithAttachments {
                    prompt: prompt.to_string(),
                    attachments: Some(attachments),
                }
            }
            None => crate::workstream_governor::QueuedWorkstreamPayload::SessionPrompt {
                prompt: prompt.to_string(),
            },
        };
        let submit = ctx
            .acp_manager
            .workstream_governor
            .submit_or_enqueue(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                crate::workstream_governor::WorkstreamLaunchRequest {
                    session_id: session.id.clone(),
                    title: session.title.clone(),
                    project_id: session.project_id.clone(),
                    project_name: resolved_project.as_ref().map(|p| p.name.clone()),
                    parent_session_id: session.parent_session_id.clone(),
                    is_remote,
                    worker_node_id: session.worker_node_id.clone(),
                    calling_session_id: ctx.calling_session_id.map(str::to_string),
                    payload,
                },
            )
            .await
            .map_err(AppControlError::action_failed)?;

        match submit {
            crate::workstream_governor::SubmitWorkstreamOutcome::Admitted { bypassed_governor } => {
                let db = ctx.db.clone();
                let acp = Arc::clone(&ctx.acp_manager);
                let sink = ctx.sink.cloned();
                let sid = session.id.clone();
                let prompt_str = prompt.to_string();
                let attachments_for_spawn = attachments_for_prompt.clone();
                let helper_guard = if lightweight {
                    Some(acp.workstream_governor.track_helper_in_flight(sid.clone()))
                } else {
                    None
                };
                tokio::spawn(async move {
                    let flight_guard = if bypassed_governor {
                        None
                    } else {
                        Some(acp.workstream_governor.track_in_flight(sid.clone()))
                    };
                    let _ = service::send_prompt(
                        sink.clone(),
                        &db,
                        &acp,
                        sid,
                        prompt_str,
                        attachments_for_spawn,
                    )
                    .await;
                    drop(helper_guard);
                    drop(flight_guard);
                    acp.workstream_governor
                        .trigger_drain(sink, db, Arc::clone(&acp));
                });
                prompt_dispatched = true;
            }
            crate::workstream_governor::SubmitWorkstreamOutcome::Queued(summary) => {
                queued_summary = Some(summary);
            }
        }
    }

    if let Some(parent_id) = &session.parent_session_id {
        if crate::captain::is_captain_session(ctx.db, parent_id).await {
            crate::captain::emit_captain_child_event(
                ctx.sink,
                crate::captain::CaptainChildEventPayload {
                    captain_session_id: parent_id.clone(),
                    child_session_id: session.id.clone(),
                    child_title: session.title.clone(),
                    project_id: session.project_id.clone(),
                    project_name: resolved_project.as_ref().map(|p| p.name.clone()),
                    worktree_branch: session.worktree_branch.clone(),
                    event_kind: "created".to_string(),
                    summary: None,
                    timestamp: Utc::now().to_rfc3339(),
                },
            );
        }
    }

    emit_app_control_changed(ctx.sink, "sessions");

    let focused = if focus {
        best_effort_focus_session(ctx, &session.id).await
    } else {
        false
    };

    let mut project_names = HashMap::new();
    if let Some(proj) = resolved_project {
        project_names.insert(proj.id, proj.name);
    }

    if let Some(q) = queued_summary {
        let message = format!(
            "Queued waiting for local resources ({}). It will start automatically when capacity is available.",
            q.reason_detail
        );
        let mut payload = json!({
            "session": serialize_session_summary(&session, &project_names, false, 0),
            "promptDispatched": false,
            "queued": true,
            "status": "queued",
            "queueItemId": q.id,
            "queuePosition": q.position,
            "queueReason": q.reason,
            "queueReasonDetail": q.reason_detail,
            "focused": focused,
            "message": message,
        });
        if attachment_count > 0 {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("attachmentCount".to_string(), json!(attachment_count));
            }
        }
        attach_create_config_fields(
            &mut payload,
            create_options.as_deref(),
            &session,
            include_config_options,
        );
        return Ok(payload);
    }

    let mut payload = json!({
        "session": serialize_session_summary(&session, &project_names, prompt_dispatched, 0),
        "promptDispatched": prompt_dispatched,
        "queued": false,
        "lightweight": lightweight,
        "focused": focused,
    });
    if attachment_count > 0 {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("attachmentCount".to_string(), json!(attachment_count));
        }
    }
    attach_create_config_fields(
        &mut payload,
        create_options.as_deref(),
        &session,
        include_config_options,
    );
    if caller_is_captain && prompt_dispatched {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "message".to_string(),
                json!("Child workstream started asynchronously in the background. Do not wait or poll for completion in this turn — call captain_post_message to acknowledge to the user and end your turn now; Helix will automatically wake you when it finishes."),
            );
        }
    }
    Ok(payload)
}

pub async fn handle_send_prompt(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .or_else(|| opt_str(args, "query"))
        .or_else(|| opt_str(args, "title"))
        .ok_or_else(|| {
            AppControlError::invalid_params("Missing required 'sessionId' or 'query'.")
        })?;
    let project_name = opt_str(args, "projectName");
    let prompt = opt_str(args, "prompt")
        .ok_or_else(|| AppControlError::invalid_params("Missing required non-empty 'prompt'."))?;
    let focus = opt_bool_val(args, "focus").unwrap_or(false);
    let interrupt = opt_bool_val(args, "interrupt").unwrap_or(false);
    let attachment_inputs = parse_mcp_attachments(ctx, args).await?;
    let attachment_count = attachment_inputs.len();

    let session = resolve_session(ctx.db, session_query, project_name).await?;
    if is_self_session(ctx, &session.id) {
        return Err(AppControlError::self_target_forbidden("app_send_prompt"));
    }

    if interrupt {
        if let Some(node_id) = session
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Err(AppControlError::invalid_params(format!(
                "'interrupt: true' is not supported for session '{}' bound to remote worker '{}' yet. Omit 'interrupt' (or set interrupt: false) to queue the prompt behind the running turn.",
                session.title, node_id
            )));
        }
    }

    let attachments = if attachment_inputs.is_empty() {
        None
    } else {
        Some(materialize_mcp_attachments(ctx, &session.id, attachment_inputs).await?)
    };

    let mut queued = false;
    let mut interrupted = false;
    let mut pending_message_id: Option<String> = None;

    if interrupt {
        let busy = service::is_session_busy(&ctx.acp_manager, &session.id).await;
        if busy {
            service::create_agent_prompt_message_with_store(
                ctx.db,
                &ctx.acp_manager,
                &session.id,
                prompt,
                attachments.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let input = crate::pending_messages::PendingMessageInput {
                text: prompt.to_string(),
                persisted_user_content: Some(prompt.to_string()),
                prompt_text: Some(prompt.to_string()),
                attachments: attachments.clone().unwrap_or_default(),
                already_persisted: true,
                ..Default::default()
            };
            let (msg, _state) = ctx.acp_manager.pending_messages.enqueue(&session.id, input);
            pending_message_id = Some(msg.id.clone());
            match service::send_pending_message_now(
                ctx.sink.cloned(),
                ctx.db,
                &ctx.acp_manager,
                session.id.clone(),
                msg.id.clone(),
            )
            .await
            {
                Ok(_) => {
                    interrupted = true;
                }
                Err(err) => {
                    // Keep the already persisted prompt queue-prioritized so it still
                    // drains once the active turn settles, and report the fallback.
                    let (rearmed, state) = ctx
                        .acp_manager
                        .pending_messages
                        .set_priority(&session.id, Some(&msg.id));
                    if rearmed {
                        service::emit_pending_messages_updated(
                            ctx.sink,
                            &session.id,
                            state,
                            false,
                            None,
                        );
                    }
                    queued = true;
                    emit_console(
                        ctx.sink,
                        Some(&ctx.acp_manager.session_console_logs),
                        &session.id,
                        "stderr",
                        None,
                        format!(
                            "Interrupt request failed for session '{}'; prompt remains queued: {}",
                            session.id, err
                        ),
                    );
                }
            }
        } else {
            dispatch_prompt_async(
                ctx,
                session.id.clone(),
                prompt.to_string(),
                attachments.clone(),
            )
            .await?;
        }
    } else {
        queued = service::is_session_busy(&ctx.acp_manager, &session.id).await;
        if queued {
            service::create_agent_prompt_message_with_store(
                ctx.db,
                &ctx.acp_manager,
                &session.id,
                prompt,
                attachments.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let input = crate::pending_messages::PendingMessageInput {
                text: prompt.to_string(),
                persisted_user_content: Some(prompt.to_string()),
                prompt_text: Some(prompt.to_string()),
                attachments: attachments.clone().unwrap_or_default(),
                already_persisted: true,
                ..Default::default()
            };
            service::enqueue_pending_message(
                ctx.sink.cloned(),
                ctx.db,
                &ctx.acp_manager,
                session.id.clone(),
                input,
            )
            .await
            .map_err(AppControlError::action_failed)?;
        } else {
            dispatch_prompt_async(
                ctx,
                session.id.clone(),
                prompt.to_string(),
                attachments.clone(),
            )
            .await?;
        }
    }
    emit_app_control_changed(ctx.sink, "sessions");

    let focused = if focus {
        best_effort_focus_session(ctx, &session.id).await
    } else {
        false
    };

    let mut payload = json!({
        "sessionId": session.id,
        "title": session.title,
        "dispatched": true,
        "queued": queued,
        "interrupted": interrupted,
        "focused": focused,
    });
    if attachment_count > 0 {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("attachmentCount".to_string(), json!(attachment_count));
        }
    }
    if let Some(message_id) = pending_message_id {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("pendingMessageId".to_string(), json!(message_id));
        }
    }
    Ok(payload)
}

pub async fn handle_answer_question(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .or_else(|| opt_str(args, "query"))
        .or_else(|| opt_str(args, "title"))
        .ok_or_else(|| {
            AppControlError::invalid_params("Missing required 'sessionId' or 'query'.")
        })?;
    let project_name = opt_str(args, "projectName");
    let answer = opt_str(args, "answer")
        .ok_or_else(|| AppControlError::invalid_params("Missing required non-empty 'answer'."))?;
    let focus = opt_bool_val(args, "focus").unwrap_or(false);

    let session = resolve_session(ctx.db, session_query, project_name).await?;
    if is_self_session(ctx, &session.id) {
        return Err(AppControlError::self_target_forbidden(
            "app_answer_question",
        ));
    }

    dispatch_prompt_async(ctx, session.id.clone(), answer.to_string(), None).await?;
    emit_app_control_changed(ctx.sink, "sessions");

    let focused = if focus {
        best_effort_focus_session(ctx, &session.id).await
    } else {
        false
    };

    Ok(json!({
        "sessionId": session.id,
        "title": session.title,
        "answered": true,
        "focused": focused,
    }))
}

pub async fn handle_cancel_session(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let session_query = opt_str(args, "sessionId")
        .or_else(|| opt_str(args, "query"))
        .or_else(|| opt_str(args, "title"))
        .ok_or_else(|| {
            AppControlError::invalid_params("Missing required 'sessionId' or 'query'.")
        })?;
    let project_name = opt_str(args, "projectName");
    let reason = opt_str(args, "reason");

    let session = resolve_session(ctx.db, session_query, project_name).await?;
    if is_self_session(ctx, &session.id) {
        return Err(AppControlError::self_target_forbidden("app_cancel_session"));
    }

    let project_names = project_name_map(ctx.db).await?;
    let proj_label = session
        .project_id
        .as_deref()
        .and_then(|pid| project_names.get(pid))
        .map(String::as_str)
        .unwrap_or("Quick chat");

    let title = format!("Cancel session '{}' ({})", session.title, proj_label);
    let mut raw_input = json!({
        "sessionId": session.id,
        "title": session.title,
        "projectName": proj_label,
    });
    if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
        obj.insert("reason".to_string(), json!(r));
    }

    request_inline_approval(ctx, "app_cancel_session", title, raw_input).await?;

    service::cancel_prompt_for_session(
        ctx.sink.cloned(),
        Some(ctx.db),
        &ctx.acp_manager,
        session.id.clone(),
    )
    .await
    .map_err(AppControlError::action_failed)?;

    emit_app_control_changed(ctx.sink, "sessions");

    Ok(json!({
        "sessionId": session.id,
        "title": session.title,
        "cancelled": true,
    }))
}

pub async fn handle_delete_sessions(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let single_id = opt_str(args, "sessionId");
    let list_ids = opt_string_vec(args, "sessionIds")?;
    let project_name = opt_str(args, "projectName");
    let reason = opt_str(args, "reason");

    let mut raw_queries: Vec<String> = Vec::new();
    if let Some(id) = single_id {
        raw_queries.push(id.to_string());
    }
    if let Some(ids) = list_ids {
        raw_queries.extend(ids);
    }
    if raw_queries.is_empty() {
        return Err(AppControlError::invalid_params(
            "Must provide 'sessionId' or a non-empty 'sessionIds' array.",
        ));
    }

    let mut seen_ids = HashSet::new();
    let mut targets: Vec<Session> = Vec::new();
    for q in &raw_queries {
        let session = resolve_session(ctx.db, q, project_name).await?;
        if seen_ids.insert(session.id.clone()) {
            targets.push(session);
        }
    }

    for target in &targets {
        if is_self_session(ctx, &target.id) {
            return Err(AppControlError::self_target_forbidden(
                "app_delete_sessions",
            ));
        }
    }

    let project_names = project_name_map(ctx.db).await?;
    let summary_entries: Vec<String> = targets
        .iter()
        .map(|s| {
            let pname = s
                .project_id
                .as_deref()
                .and_then(|pid| project_names.get(pid))
                .map(String::as_str)
                .unwrap_or("Quick chat");
            format!("'{}' ({})", s.title, pname)
        })
        .collect();

    let title = if targets.len() == 1 {
        format!("Delete session {}", summary_entries[0])
    } else {
        let preview = if summary_entries.len() <= 5 {
            summary_entries.join(", ")
        } else {
            format!(
                "{}, and {} more",
                summary_entries[..5].join(", "),
                summary_entries.len() - 5
            )
        };
        format!("Delete {} sessions: {}", targets.len(), preview)
    };

    let target_details: Vec<Value> = targets
        .iter()
        .map(|s| {
            let pname = s
                .project_id
                .as_deref()
                .and_then(|pid| project_names.get(pid))
                .cloned();
            json!({
                "id": s.id,
                "title": s.title,
                "projectId": s.project_id,
                "projectName": pname,
            })
        })
        .collect();

    let mut raw_input = json!({
        "count": targets.len(),
        "sessions": target_details,
    });
    if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
        obj.insert("reason".to_string(), json!(r));
    }

    request_inline_approval(ctx, "app_delete_sessions", title, raw_input).await?;

    let mut deleted: Vec<Value> = Vec::with_capacity(targets.len());
    for target in targets {
        service::delete_session(ctx.db, &ctx.acp_manager, target.id.clone())
            .await
            .map_err(AppControlError::action_failed)?;
        best_effort_close_session_tab(ctx, &target.id).await;
        let pname = target
            .project_id
            .as_deref()
            .and_then(|pid| project_names.get(pid))
            .cloned();
        deleted.push(json!({
            "id": target.id,
            "title": target.title,
            "projectId": target.project_id,
            "projectName": pname,
        }));
    }

    emit_app_control_changed(ctx.sink, "sessions");

    Ok(json!({
        "deletedCount": deleted.len(),
        "deletedSessions": deleted,
    }))
}

// ---------------------------------------------------------------------------
// Project Domain Handlers (2 tools)
// ---------------------------------------------------------------------------

pub async fn handle_list_projects(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let query_arg = opt_str(args, "query");
    let mut projects = service::list_projects(ctx.db)
        .await
        .map_err(AppControlError::internal)?;

    if let Some(q) = query_arg {
        let q_lower = q.to_ascii_lowercase();
        let q_norm = normalize_lookup_key(q);
        projects.retain(|p| {
            p.id.eq_ignore_ascii_case(q)
                || p.name.to_ascii_lowercase().contains(&q_lower)
                || p.description.to_ascii_lowercase().contains(&q_lower)
                || (!q_norm.is_empty() && normalize_lookup_key(&p.name).contains(&q_norm))
        });
    }

    let counts_rows: Vec<(String, i64)> = query_as(
        "SELECT project_id, COUNT(*) FROM sessions WHERE project_id IS NOT NULL GROUP BY project_id",
    )
    .fetch_all(ctx.db)
    .await
    .unwrap_or_default();
    let counts: HashMap<String, usize> = counts_rows
        .into_iter()
        .map(|(pid, c)| (pid, c.max(0) as usize))
        .collect();

    let items: Vec<Value> = projects
        .iter()
        .map(|p| serialize_project_summary(p, Some(counts.get(&p.id).copied().unwrap_or(0))))
        .collect();

    Ok(json!({
        "projects": items,
        "total": items.len(),
    }))
}

pub async fn handle_manage_project(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match action {
        "create" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'create' requires non-empty 'name'.")
                })?
                .to_string();
            let description = opt_str(args, "description").unwrap_or("").to_string();
            let instructions = opt_str(args, "instructions").unwrap_or("").to_string();
            let working_dir = opt_str(args, "workingDir").unwrap_or("").to_string();
            let default_agent_id = if let Some(aid) = opt_str(args, "defaultAgentId") {
                Some(resolve_agent_connection(ctx.db, aid).await?.id)
            } else if let Some(aname) = opt_str(args, "defaultAgentName") {
                Some(resolve_agent_connection(ctx.db, aname).await?.id)
            } else {
                None
            };
            let _ = parse_worktree_base_branch_arg(args)?;

            let mut project = service::create_project(
                ctx.db,
                name,
                description,
                instructions,
                working_dir,
                default_agent_id,
                None,
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            project = apply_project_config_updates(ctx.db, project, args).await?;
            emit_app_control_changed(ctx.sink, "projects");

            Ok(json!({
                "action": "create",
                "project": serialize_project_summary(&project, Some(0)),
            }))
        }
        "update" => {
            let project_query = opt_str(args, "projectId")
                .or_else(|| opt_str(args, "projectName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'update' requires 'projectId' or 'projectName'.",
                    )
                })?;
            let existing = resolve_project(ctx.db, project_query).await?;

            let name = opt_str(args, "name")
                .map(str::to_string)
                .unwrap_or_else(|| existing.name.clone());
            let description = match args.get("description") {
                Some(Value::String(s)) => s.clone(),
                _ => existing.description.clone(),
            };
            let instructions = match args.get("instructions") {
                Some(Value::String(s)) => s.clone(),
                _ => existing.instructions.clone(),
            };
            let working_dir = match args.get("workingDir") {
                Some(Value::String(s)) => s.trim().to_string(),
                _ => existing.working_dir.clone(),
            };
            let default_agent_id = if args.contains_key("defaultAgentId") {
                match args.get("defaultAgentId") {
                    Some(Value::Null) => None,
                    Some(Value::String(s)) if s.trim().is_empty() => None,
                    Some(Value::String(s)) => Some(resolve_agent_connection(ctx.db, s).await?.id),
                    _ => {
                        return Err(AppControlError::invalid_params(
                            "'defaultAgentId' must be a string or null.",
                        ));
                    }
                }
            } else if let Some(aname) = opt_str(args, "defaultAgentName") {
                Some(resolve_agent_connection(ctx.db, aname).await?.id)
            } else {
                existing.default_agent_connection_id.clone()
            };
            let _ = parse_worktree_base_branch_arg(args)?;

            let mut project = service::update_project(
                ctx.db,
                &ctx.acp_manager,
                existing.id,
                name,
                description,
                instructions,
                working_dir,
                default_agent_id,
                None,
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            project = apply_project_config_updates(ctx.db, project, args).await?;
            emit_app_control_changed(ctx.sink, "projects");

            Ok(json!({
                "action": "update",
                "project": serialize_project_summary(&project, None),
            }))
        }
        "update_config" => {
            let project_query = opt_str(args, "projectId")
                .or_else(|| opt_str(args, "projectName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'update_config' requires 'projectId' or 'projectName'.",
                    )
                })?;
            let existing = resolve_project(ctx.db, project_query).await?;
            let _ = parse_worktree_base_branch_arg(args)?;

            let mut project = if args.contains_key("defaultAgentId")
                || args.contains_key("defaultAgentName")
            {
                let default_agent_id = if args.contains_key("defaultAgentId") {
                    match args.get("defaultAgentId") {
                        Some(Value::Null) => None,
                        Some(Value::String(s)) if s.trim().is_empty() => None,
                        Some(Value::String(s)) => {
                            Some(resolve_agent_connection(ctx.db, s).await?.id)
                        }
                        _ => {
                            return Err(AppControlError::invalid_params(
                                "'defaultAgentId' must be a string or null.",
                            ));
                        }
                    }
                } else if let Some(aname) = opt_str(args, "defaultAgentName") {
                    Some(resolve_agent_connection(ctx.db, aname).await?.id)
                } else {
                    existing.default_agent_connection_id.clone()
                };
                service::update_project(
                    ctx.db,
                    &ctx.acp_manager,
                    existing.id.clone(),
                    existing.name.clone(),
                    existing.description.clone(),
                    existing.instructions.clone(),
                    existing.working_dir.clone(),
                    default_agent_id,
                    None,
                    None,
                )
                .await
                .map_err(AppControlError::action_failed)?
            } else {
                existing
            };

            project = apply_project_config_updates(ctx.db, project, args).await?;
            emit_app_control_changed(ctx.sink, "projects");

            Ok(json!({
                "action": "update_config",
                "project": serialize_project_summary(&project, None),
            }))
        }
        "delete" => {
            let project_query = opt_str(args, "projectId")
                .or_else(|| opt_str(args, "projectName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'delete' requires 'projectId' or 'projectName'.",
                    )
                })?;
            let project = resolve_project(ctx.db, project_query).await?;
            let sessions = service::list_sessions_for_project(ctx.db, project.id.clone())
                .await
                .unwrap_or_default();
            let reason = opt_str(args, "reason");

            let title = if sessions.is_empty() {
                format!("Delete project '{}'", project.name)
            } else {
                format!(
                    "Delete project '{}' (and {} session{})",
                    project.name,
                    sessions.len(),
                    if sessions.len() == 1 { "" } else { "s" }
                )
            };

            let mut raw_input = json!({
                "projectId": project.id,
                "name": project.name,
                "workingDir": project.working_dir,
                "sessionCount": sessions.len(),
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_project", title, raw_input).await?;

            service::delete_project(ctx.db, &ctx.acp_manager, project.id.clone())
                .await
                .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "projects");
            emit_app_control_changed(ctx.sink, "sessions");

            Ok(json!({
                "action": "delete",
                "deletedProject": {
                    "id": project.id,
                    "name": project.name,
                },
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Invalid project action '{}'. Allowed values: create, update, update_config, delete.",
            other
        ))),
    }
}

async fn apply_project_config_updates(
    db: &Db,
    mut project: Project,
    args: &Map<String, Value>,
) -> Result<Project, AppControlError> {
    if let Some(mcp_ids) = opt_string_vec(args, "mcpServerIds")? {
        project = service::update_project_mcp_servers(db, project.id.clone(), mcp_ids)
            .await
            .map_err(AppControlError::action_failed)?;
    }

    let has_memory_update = args.contains_key("memoryEnabled")
        || args.contains_key("memoryProvider")
        || args.contains_key("memoryBankId");
    if has_memory_update {
        let mut next_provider = project.memory_provider.clone();
        if let Some(enabled) = opt_bool_val(args, "memoryEnabled") {
            if !enabled {
                next_provider = Some("none".to_string());
            } else if next_provider
                .as_deref()
                .map(|p| p.eq_ignore_ascii_case("none"))
                .unwrap_or(false)
            {
                next_provider = None;
            }
        }
        if args.contains_key("memoryProvider") {
            next_provider = match args.get("memoryProvider") {
                Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_string())
                    }
                }
                _ => {
                    return Err(AppControlError::invalid_params(
                        "'memoryProvider' must be a string or null.",
                    ));
                }
            };
        }
        let next_bank = if args.contains_key("memoryBankId") {
            match args.get("memoryBankId") {
                Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_string())
                    }
                }
                _ => {
                    return Err(AppControlError::invalid_params(
                        "'memoryBankId' must be a string or null.",
                    ));
                }
            }
        } else {
            project.memory_bank_id.clone()
        };

        project = service::update_project_memory(db, project.id.clone(), next_provider, next_bank)
            .await
            .map_err(AppControlError::action_failed)?;
    }

    if let Some(next_base_branch) = parse_worktree_base_branch_arg(args)? {
        project =
            service::update_project_worktree_base_branch(db, project.id.clone(), next_base_branch)
                .await
                .map_err(AppControlError::action_failed)?;
    }

    Ok(project)
}

fn parse_worktree_base_branch_arg(
    args: &Map<String, Value>,
) -> Result<Option<Option<String>>, AppControlError> {
    if !args.contains_key("worktreeBaseBranch") {
        return Ok(None);
    }
    match args.get("worktreeBaseBranch") {
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => crate::models::validate_and_normalize_worktree_base_branch(Some(
            s.as_str(),
        ))
        .map(Some)
        .map_err(AppControlError::invalid_params),
        _ => Err(AppControlError::invalid_params(
            "'worktreeBaseBranch' must be a string or null.",
        )),
    }
}

// ---------------------------------------------------------------------------
// Custom Themes Domain Handlers (2 tools)
// ---------------------------------------------------------------------------

fn resolve_custom_theme(
    themes: &[CustomThemeRecord],
    query: &str,
) -> Result<CustomThemeRecord, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Custom theme identifier or name must not be empty.",
        ));
    }

    if let Some(t) = themes.iter().find(|t| t.id == trimmed) {
        return Ok(t.clone());
    }

    let exact_name: Vec<&CustomThemeRecord> = themes
        .iter()
        .filter(|t| t.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact_name.len() == 1 {
        return Ok(exact_name[0].clone());
    } else if exact_name.len() > 1 {
        let choices = exact_name
            .iter()
            .map(|t| format!("'{}' ({})", t.name, t.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous custom theme '{}'. Matches: {}. Please specify themeId.",
            trimmed, choices
        )));
    }

    let norm_q = normalize_lookup_key(trimmed);
    if !norm_q.is_empty() {
        let norm_matches: Vec<&CustomThemeRecord> = themes
            .iter()
            .filter(|t| normalize_lookup_key(&t.name) == norm_q)
            .collect();
        if norm_matches.len() == 1 {
            return Ok(norm_matches[0].clone());
        } else if norm_matches.len() > 1 {
            let choices = norm_matches
                .iter()
                .map(|t| format!("'{}' ({})", t.name, t.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous custom theme '{}'. Matches: {}. Please specify themeId.",
                trimmed, choices
            )));
        }

        let sub_matches: Vec<&CustomThemeRecord> = themes
            .iter()
            .filter(|t| {
                t.name
                    .to_ascii_lowercase()
                    .contains(&trimmed.to_ascii_lowercase())
                    || normalize_lookup_key(&t.name).contains(&norm_q)
            })
            .collect();
        if sub_matches.len() == 1 {
            return Ok(sub_matches[0].clone());
        } else if sub_matches.len() > 1 {
            let choices = sub_matches
                .iter()
                .map(|t| format!("'{}' ({})", t.name, t.id))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(AppControlError::invalid_params(format!(
                "Ambiguous custom theme '{}'. Matches: {}. Please specify themeId.",
                trimmed, choices
            )));
        }
    }

    Err(AppControlError::not_found(format!(
        "Custom theme '{}' was not found.",
        trimmed
    )))
}

pub async fn handle_list_custom_themes(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let query_arg = opt_str(args, "query");
    let mut themes = service::get_custom_themes(ctx.db).await;

    if let Some(q) = query_arg {
        let q_lower = q.to_ascii_lowercase();
        let q_norm = normalize_lookup_key(q);
        themes.retain(|t| {
            t.id.eq_ignore_ascii_case(q)
                || t.name.to_ascii_lowercase().contains(&q_lower)
                || (!q_norm.is_empty() && normalize_lookup_key(&t.name).contains(&q_norm))
        });
    }

    let total = themes.len();
    Ok(json!({
        "themes": themes,
        "total": total,
    }))
}

pub async fn handle_manage_custom_theme(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match action {
        "save" => {
            let mut themes = service::get_custom_themes(ctx.db).await;
            let requested_id = opt_str(args, "themeId").or_else(|| opt_str(args, "id"));
            if let Some(id) = requested_id {
                if !theme_ai::is_valid_custom_theme_id(id) {
                    return Err(AppControlError::invalid_params(
                        "Custom theme ID must start with 'custom-' followed by 4-64 alphanumeric, '-' or '_' characters.",
                    ));
                }
            }

            let existing_idx = requested_id
                .and_then(|id| themes.iter().position(|t| t.id == id));
            let existing = existing_idx.map(|i| themes[i].clone());

            let id = match requested_id {
                Some(id) => id.to_string(),
                None => format!("custom-{}", Uuid::new_v4()),
            };

            let raw_name = opt_str(args, "name")
                .map(str::to_string)
                .or_else(|| existing.as_ref().map(|e| e.name.clone()))
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'save' requires non-empty 'name'.")
                })?;
            let name = theme_ai::sanitize_custom_theme_name(&raw_name, "Custom Theme");

            let base_preset_arg = opt_str(args, "basePresetId");
            if let Some(bp) = base_preset_arg {
                if !theme_ai::is_valid_preset_id(bp) {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'basePresetId' '{}'.",
                        bp
                    )));
                }
            }

            let polarity = if let Some(pol) = opt_str(args, "polarity") {
                if pol != "dark" && pol != "light" {
                    return Err(AppControlError::invalid_params(
                        "'polarity' must be 'dark' or 'light'.",
                    ));
                }
                pol.to_string()
            } else if let Some(bp) = base_preset_arg {
                if theme_ai::LIGHT_PRESET_IDS.contains(&bp) {
                    "light".to_string()
                } else {
                    "dark".to_string()
                }
            } else if let Some(ref ex) = existing {
                ex.polarity.clone()
            } else {
                "dark".to_string()
            };

            let base_preset_id = base_preset_arg
                .map(str::to_string)
                .or_else(|| existing.as_ref().map(|e| e.base_preset_id.clone()))
                .unwrap_or_else(|| theme_ai::default_preset_for_polarity(&polarity).to_string());

            let overrides: HashMap<String, String> = match args.get("overrides") {
                None | Some(Value::Null) => existing
                    .as_ref()
                    .map(|e| e.overrides.clone())
                    .unwrap_or_default(),
                Some(Value::Object(map)) => {
                    let mut parsed = HashMap::with_capacity(map.len());
                    for (k, v) in map {
                        if !theme_ai::THEME_TOKEN_KEYS.contains(&k.as_str()) {
                            return Err(AppControlError::invalid_params(format!(
                                "Unknown theme token key '{}'.",
                                k
                            )));
                        }
                        let raw_val = v.as_str().ok_or_else(|| {
                            AppControlError::invalid_params(format!(
                                "Theme token '{}' value must be an HSL triplet string (e.g. '220 50% 10%').",
                                k
                            ))
                        })?;
                        if theme_ai::parse_hsl_triplet(raw_val).is_none() {
                            return Err(AppControlError::invalid_params(format!(
                                "Theme token '{}' value '{}' is not a valid HSL triplet ('H S% L%').",
                                k, raw_val
                            )));
                        }
                        parsed.insert(k.clone(), raw_val.trim().to_string());
                    }
                    parsed
                }
                Some(_) => {
                    return Err(AppControlError::invalid_params(
                        "'overrides' must be an object mapping token keys to HSL triplet strings.",
                    ));
                }
            };

            let glass: Option<CustomThemeGlass> = match args.get("glass") {
                None => existing.as_ref().and_then(|e| e.glass.clone()),
                Some(Value::Null) => None,
                Some(v) => {
                    let g: CustomThemeGlass = serde_json::from_value(v.clone()).map_err(|e| {
                        AppControlError::invalid_params(format!(
                            "Invalid 'glass' settings object: {}",
                            e
                        ))
                    })?;
                    Some(theme_ai::sanitize_glass_settings(g))
                }
            };

            let now = Utc::now().to_rfc3339();
            let created_at = existing
                .as_ref()
                .map(|e| e.created_at.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| now.clone());

            let background_image = existing
                .as_ref()
                .and_then(|e| e.background_image.clone());

            let record = CustomThemeRecord {
                id: id.clone(),
                name,
                polarity,
                base_preset_id,
                overrides,
                glass,
                background_image,
                created_at,
                updated_at: now,
            };

            if let Some(idx) = existing_idx {
                themes[idx] = record;
            } else {
                themes.push(record);
            }

            let saved_list = service::save_custom_themes(ctx.db, themes, ctx.sink)
                .await
                .map_err(AppControlError::action_failed)?;
            let saved = saved_list
                .into_iter()
                .find(|t| t.id == id)
                .ok_or_else(|| {
                    AppControlError::action_failed("Saved custom theme could not be reloaded.")
                })?;

            emit_app_control_changed(ctx.sink, "themes");

            let apply_now = opt_bool_val(args, "apply").unwrap_or(false);
            let applied = if apply_now {
                if let Some(sink) = ctx.sink {
                    ctx.app_control
                        .dispatch(
                            sink,
                            ctx.calling_session_id.map(str::to_string),
                            "app_set_theme",
                            json!({ "customThemeId": saved.id }),
                        )
                        .await
                        .is_ok()
                } else {
                    false
                }
            } else {
                false
            };

            Ok(json!({
                "action": "save",
                "theme": saved,
                "applied": applied,
            }))
        }
        "delete" => {
            let query = opt_str(args, "themeId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'delete' requires 'themeId', 'id', or 'name'.",
                    )
                })?;
            let themes = service::get_custom_themes(ctx.db).await;
            let target = resolve_custom_theme(&themes, query)?;
            let reason = opt_str(args, "reason");

            let title = format!("Delete custom theme '{}'", target.name);
            let mut raw_input = json!({
                "themeId": target.id,
                "name": target.name,
                "polarity": target.polarity,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_custom_theme", title, raw_input).await?;

            let remaining: Vec<CustomThemeRecord> =
                themes.into_iter().filter(|t| t.id != target.id).collect();
            service::save_custom_themes(ctx.db, remaining, ctx.sink)
                .await
                .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "themes");

            Ok(json!({
                "action": "delete",
                "deletedTheme": {
                    "id": target.id,
                    "name": target.name,
                },
            }))
        }
        "apply" => {
            let query = opt_str(args, "themeId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'apply' requires 'themeId', 'id', or 'name'.",
                    )
                })?;
            let themes = service::get_custom_themes(ctx.db).await;
            let target = resolve_custom_theme(&themes, query)?;

            let Some(sink) = ctx.sink else {
                return Err(AppControlError::no_frontend());
            };

            let frontend_result = ctx
                .app_control
                .dispatch(
                    sink,
                    ctx.calling_session_id.map(str::to_string),
                    "app_set_theme",
                    json!({ "customThemeId": target.id }),
                )
                .await?;

            Ok(json!({
                "action": "apply",
                "theme": target,
                "applied": true,
                "frontendResult": frontend_result,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Invalid custom theme action '{}'. Allowed values: save, delete, apply.",
            other
        ))),
    }
}

// ---------------------------------------------------------------------------
// Backend App Settings Domain Handlers (2 tools)
// ---------------------------------------------------------------------------

pub async fn handle_get_backend_settings(
    ctx: &WorkspaceContext<'_>,
    _args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let terminal_cfg = service::get_terminal_config(ctx.db).await;
    let available_shells = crate::terminal::detect_available_shells();
    let storage_cfg = service::get_storage_retention_config(ctx.db).await;
    let browser_cfg = service::get_browser_config(ctx.db).await;
    let memory_cfg = crate::memory::load_memory_config(ctx.db).await;
    let memory_json =
        redact_json_value(&serde_json::to_value(&memory_cfg).unwrap_or_else(|_| json!({})));

    Ok(json!({
        "terminal": {
            "preferredShell": terminal_cfg.preferred_shell,
            "availableShells": available_shells,
        },
        "storageRetention": storage_cfg,
        "browser": browser_cfg,
        "memory": memory_json,
    }))
}

pub async fn handle_update_backend_settings(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    for forbidden in ["appControl", "app_control", "secretsAccess", "secrets_access"] {
        if args.contains_key(forbidden) {
            return Err(AppControlError::permission_denied(
                "Modifying 'app_control' or 'secrets_access' settings via helix-app is forbidden.",
            ));
        }
    }

    let mut updated = Map::new();

    if let Some(term_val) = args.get("terminal") {
        let term_obj = term_val.as_object().ok_or_else(|| {
            AppControlError::invalid_params("'terminal' must be a JSON object.")
        })?;
        let preferred_shell = opt_str(term_obj, "preferredShell")
            .ok_or_else(|| {
                AppControlError::invalid_params(
                    "'terminal.preferredShell' must be a non-empty string.",
                )
            })?
            .to_string();
        let saved = service::update_terminal_config(ctx.db, TerminalConfig { preferred_shell })
            .await
            .map_err(AppControlError::action_failed)?;
        updated.insert("terminal".to_string(), json!(saved));
    }

    if let Some(storage_val) = args.get("storageRetention") {
        let storage_obj = storage_val.as_object().ok_or_else(|| {
            AppControlError::invalid_params("'storageRetention' must be a JSON object.")
        })?;
        let current = service::get_storage_retention_config(ctx.db).await;
        let enabled = opt_bool_val(storage_obj, "enabled").unwrap_or(current.enabled);
        let retention_days = match opt_i64_val(storage_obj, "retentionDays") {
            Some(d) if (1..=3650).contains(&d) => d as u32,
            Some(_) => {
                return Err(AppControlError::invalid_params(
                    "'storageRetention.retentionDays' must be between 1 and 3650.",
                ));
            }
            None => current.retention_days,
        };
        let saved = service::update_storage_retention_config(ctx.db, enabled, retention_days)
            .await
            .map_err(AppControlError::action_failed)?;
        updated.insert("storageRetention".to_string(), json!(saved));
    }

    if let Some(browser_val) = args.get("browser") {
        let browser_obj = browser_val.as_object().ok_or_else(|| {
            AppControlError::invalid_params("'browser' must be a JSON object.")
        })?;
        let mut cfg = service::get_browser_config(ctx.db).await;
        if let Some(v) = opt_bool_val(browser_obj, "enabled") {
            cfg.enabled = v;
        }
        if let Some(v) = opt_bool_val(browser_obj, "headless") {
            cfg.headless = v;
        }
        if let Some(v) = browser_obj.get("executablePath") {
            let s = v.as_str().ok_or_else(|| {
                AppControlError::invalid_params("'browser.executablePath' must be a string.")
            })?;
            cfg.executable_path = s.trim().to_string();
        }
        if let Some(domains) = opt_string_vec(browser_obj, "allowedDomains")? {
            cfg.allowed_domains = domains;
        }
        let saved = service::update_browser_config(ctx.db, cfg)
            .await
            .map_err(AppControlError::action_failed)?;
        updated.insert("browser".to_string(), json!(saved));
    }

    if let Some(mem_val) = args.get("memory") {
        let mem_obj = mem_val.as_object().ok_or_else(|| {
            AppControlError::invalid_params("'memory' must be a JSON object.")
        })?;
        if mem_obj.contains_key("hindsightApiKey") || mem_obj.contains_key("hindsight_api_key") {
            return Err(AppControlError::permission_denied(
                "Updating 'memory.hindsightApiKey' via helix-app is not allowed; manage API keys in Settings -> Secrets.",
            ));
        }
        let mut cfg = crate::memory::load_memory_config(ctx.db).await;
        if let Some(p) = opt_str(mem_obj, "provider") {
            cfg.provider = match p {
                "local" => ProviderKind::Local,
                "hindsight" => ProviderKind::Hindsight,
                "none" | "disabled" => ProviderKind::None,
                other => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'memory.provider' '{}'. Allowed: local, hindsight, none.",
                        other
                    )));
                }
            };
        }
        if let Some(mode) = opt_str(mem_obj, "retrievalMode") {
            cfg.retrieval_mode = match mode {
                "mcp" => RetrievalMode::Mcp,
                "auto_recall" => RetrievalMode::AutoRecall,
                "both" => RetrievalMode::Both,
                "manual" => RetrievalMode::Manual,
                other => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'memory.retrievalMode' '{}'. Allowed: mcp, auto_recall, both, manual.",
                        other
                    )));
                }
            };
        }
        if let Some(v) = opt_bool_val(mem_obj, "autoRetain") {
            cfg.auto_retain = v;
        }
        if let Some(n) = opt_i64_val(mem_obj, "autoRetainEveryNTurns") {
            if !(1..=100).contains(&n) {
                return Err(AppControlError::invalid_params(
                    "'memory.autoRetainEveryNTurns' must be between 1 and 100.",
                ));
            }
            cfg.auto_retain_every_n_turns = n as usize;
        }
        if let Some(n) = opt_i64_val(mem_obj, "maxRecallItems") {
            if !(1..=50).contains(&n) {
                return Err(AppControlError::invalid_params(
                    "'memory.maxRecallItems' must be between 1 and 50.",
                ));
            }
            cfg.max_recall_items = n as usize;
        }
        if let Some(v) = opt_str(mem_obj, "hindsightBaseUrl") {
            cfg.hindsight_base_url = v.to_string();
        }
        if let Some(v) = opt_str(mem_obj, "hindsightDefaultBank") {
            cfg.hindsight_default_bank = v.to_string();
        }
        if let Some(s) = opt_str(mem_obj, "hindsightScoping") {
            cfg.hindsight_scoping = match s {
                "tagged" => HindsightScoping::Tagged,
                "per_project_bank" => HindsightScoping::PerProjectBank,
                "global" => HindsightScoping::Global,
                other => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'memory.hindsightScoping' '{}'. Allowed: tagged, per_project_bank, global.",
                        other
                    )));
                }
            };
        }
        if let Some(b) = opt_str(mem_obj, "hindsightRecallBudget") {
            cfg.hindsight_recall_budget = match b {
                "low" => HindsightRecallBudget::Low,
                "mid" => HindsightRecallBudget::Mid,
                "high" => HindsightRecallBudget::High,
                other => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'memory.hindsightRecallBudget' '{}'. Allowed: low, mid, high.",
                        other
                    )));
                }
            };
        }
        if let Some(n) = opt_i64_val(mem_obj, "hindsightRecallMaxTokens") {
            if !(256..=100_000).contains(&n) {
                return Err(AppControlError::invalid_params(
                    "'memory.hindsightRecallMaxTokens' must be between 256 and 100000.",
                ));
            }
            cfg.hindsight_recall_max_tokens = n as usize;
        }
        if let Some(t_val) = mem_obj.get("hindsightTimeouts") {
            let t_obj = t_val.as_object().ok_or_else(|| {
                AppControlError::invalid_params("'memory.hindsightTimeouts' must be a JSON object.")
            })?;
            let mut timeouts = cfg.hindsight_timeouts;
            if let Some(v) = opt_i64_val(t_obj, "requestSecs") {
                if v < 1 {
                    return Err(AppControlError::invalid_params(
                        "'requestSecs' must be >= 1.",
                    ));
                }
                timeouts.request_secs = v as u64;
            }
            if let Some(v) = opt_i64_val(t_obj, "recallSecs") {
                if v < 1 {
                    return Err(AppControlError::invalid_params(
                        "'recallSecs' must be >= 1.",
                    ));
                }
                timeouts.recall_secs = v as u64;
            }
            if let Some(v) = opt_i64_val(t_obj, "retainSecs") {
                if v < 1 {
                    return Err(AppControlError::invalid_params(
                        "'retainSecs' must be >= 1.",
                    ));
                }
                timeouts.retain_secs = v as u64;
            }
            if let Some(v) = opt_i64_val(t_obj, "reflectSecs") {
                if v < 1 {
                    return Err(AppControlError::invalid_params(
                        "'reflectSecs' must be >= 1.",
                    ));
                }
                timeouts.reflect_secs = v as u64;
            }
            cfg.hindsight_timeouts = HindsightTimeouts::clamped(timeouts);
        }

        let saved = crate::memory::save_memory_config(ctx.db, &cfg)
            .await
            .map_err(AppControlError::action_failed)?;
        let redacted =
            redact_json_value(&serde_json::to_value(&saved).unwrap_or_else(|_| json!({})));
        updated.insert("memory".to_string(), redacted);
    }

    if updated.is_empty() {
        return Err(AppControlError::invalid_params(
            "At least one of 'terminal', 'storageRetention', 'browser', or 'memory' must be provided.",
        ));
    }

    emit_app_control_changed(ctx.sink, "settings");

    Ok(json!({ "updated": Value::Object(updated) }))
}

// ---------------------------------------------------------------------------
// Chat Macros & Skills Domain Handlers (2 tools)
// ---------------------------------------------------------------------------

async fn resolve_chat_macro(db: &Db, query: &str) -> Result<ChatMacro, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Macro identifier or trigger must not be empty.",
        ));
    }
    let macros = service::list_chat_macros(db)
        .await
        .map_err(AppControlError::internal)?;
    if let Some(m) = macros.iter().find(|m| m.id == trimmed) {
        return Ok(m.clone());
    }
    let stripped = trimmed.trim_start_matches('/').to_ascii_lowercase();
    if let Some(m) = macros
        .iter()
        .find(|m| m.trigger.trim_start_matches('/').eq_ignore_ascii_case(&stripped))
    {
        return Ok(m.clone());
    }
    Err(AppControlError::not_found(format!(
        "Chat macro '{}' was not found.",
        trimmed
    )))
}

async fn resolve_project_skill(
    db: &Db,
    id_or_name: &str,
    project_id: Option<&str>,
) -> Result<Skill, AppControlError> {
    let trimmed = id_or_name.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "Project skill identifier or name must not be empty.",
        ));
    }
    if let Ok(Some(skill)) =
        query_as::<_, Skill>("SELECT * FROM skills WHERE id = ?")
            .bind(trimmed)
            .fetch_optional(db)
            .await
    {
        return Ok(skill);
    }

    let candidates = match project_id {
        Some(pid) => service::list_skills_for_project(db, pid.to_string())
            .await
            .map_err(AppControlError::internal)?,
        None => query_as::<_, Skill>("SELECT * FROM skills ORDER BY created_at ASC")
            .fetch_all(db)
            .await
            .map_err(|e| AppControlError::internal(e.to_string()))?,
    };

    let exact: Vec<&Skill> = candidates
        .iter()
        .filter(|s| s.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    } else if exact.len() > 1 {
        let choices = exact
            .iter()
            .map(|s| format!("'{}' ({})", s.name, s.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous project skill '{}'. Matches: {}. Please specify id or projectId.",
            trimmed, choices
        )));
    }

    Err(AppControlError::not_found(format!(
        "Project skill '{}' was not found.",
        trimmed
    )))
}

pub async fn handle_list_macros_and_skills(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let kind = opt_str(args, "kind").unwrap_or("all");
    let query_arg = opt_str(args, "query");

    let resolved_project: Option<Project> = if let Some(pid) = opt_str(args, "projectId") {
        Some(resolve_project(ctx.db, pid).await?)
    } else if let Some(pname) = opt_str(args, "projectName") {
        Some(resolve_project(ctx.db, pname).await?)
    } else {
        None
    };

    let q_lower = query_arg.map(|q| q.to_ascii_lowercase());

    let macros = if kind == "all" || kind == "macro" {
        let mut items = service::list_chat_macros(ctx.db)
            .await
            .map_err(AppControlError::internal)?;
        if let Some(ref ql) = q_lower {
            items.retain(|m| {
                m.trigger.to_ascii_lowercase().contains(ql)
                    || m.description.to_ascii_lowercase().contains(ql)
                    || m.template.to_ascii_lowercase().contains(ql)
            });
        }
        items
    } else {
        Vec::new()
    };

    let project_skills = if kind == "all" || kind == "project_skill" {
        let mut items = match resolved_project.as_ref() {
            Some(proj) => service::list_skills_for_project(ctx.db, proj.id.clone())
                .await
                .map_err(AppControlError::internal)?,
            None => query_as::<_, Skill>("SELECT * FROM skills ORDER BY created_at ASC")
                .fetch_all(ctx.db)
                .await
                .map_err(|e| AppControlError::internal(e.to_string()))?,
        };
        if let Some(ref ql) = q_lower {
            items.retain(|s| {
                s.name.to_ascii_lowercase().contains(ql)
                    || s.content.to_ascii_lowercase().contains(ql)
            });
        }
        items
    } else {
        Vec::new()
    };

    let agent_skills = if kind == "all" || kind == "agent_skill" {
        let mut items = service::list_agent_skills(
            ctx.db,
            resolved_project.as_ref().map(|p| p.id.clone()),
        )
        .await
        .map_err(AppControlError::internal)?;
        if let Some(ref ql) = q_lower {
            items.retain(|s| {
                s.name.to_ascii_lowercase().contains(ql)
                    || s.description.to_ascii_lowercase().contains(ql)
                    || s.skill_key.to_ascii_lowercase().contains(ql)
            });
        }
        items
    } else {
        Vec::new()
    };

    Ok(json!({
        "macros": macros,
        "projectSkills": project_skills,
        "agentSkills": agent_skills,
    }))
}

pub async fn handle_manage_macro_or_skill(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let kind = opt_str(args, "kind")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'kind'."))?;
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match kind {
        "macro" => match action {
            "create" => {
                let trigger = opt_str(args, "trigger")
                    .ok_or_else(|| {
                        AppControlError::invalid_params(
                            "Creating a macro requires non-empty 'trigger'.",
                        )
                    })?
                    .to_string();
                let template = opt_str(args, "template")
                    .or_else(|| opt_str(args, "content"))
                    .ok_or_else(|| {
                        AppControlError::invalid_params(
                            "Creating a macro requires non-empty 'template'.",
                        )
                    })?
                    .to_string();
                let description = opt_str(args, "description").unwrap_or("").to_string();
                let created =
                    service::create_chat_macro(ctx.db, trigger, description, template)
                        .await
                        .map_err(AppControlError::action_failed)?;
                emit_app_control_changed(ctx.sink, "macros");
                Ok(json!({
                    "kind": "macro",
                    "action": "create",
                    "macro": created,
                }))
            }
            "update" => {
                let lookup = opt_str(args, "id")
                    .or_else(|| opt_str(args, "trigger"))
                    .ok_or_else(|| {
                        AppControlError::invalid_params(
                            "Updating a macro requires 'id' or 'trigger'.",
                        )
                    })?;
                let existing = resolve_chat_macro(ctx.db, lookup).await?;
                let trigger = opt_str(args, "trigger")
                    .map(str::to_string)
                    .unwrap_or_else(|| existing.trigger.clone());
                let description = match args.get("description") {
                    Some(Value::String(s)) => s.clone(),
                    _ => existing.description.clone(),
                };
                let template = opt_str(args, "template")
                    .or_else(|| opt_str(args, "content"))
                    .map(str::to_string)
                    .unwrap_or_else(|| existing.template.clone());
                let updated = service::update_chat_macro(
                    ctx.db,
                    existing.id,
                    trigger,
                    description,
                    template,
                )
                .await
                .map_err(AppControlError::action_failed)?;
                emit_app_control_changed(ctx.sink, "macros");
                Ok(json!({
                    "kind": "macro",
                    "action": "update",
                    "macro": updated,
                }))
            }
            "delete" => {
                let lookup = opt_str(args, "id")
                    .or_else(|| opt_str(args, "trigger"))
                    .ok_or_else(|| {
                        AppControlError::invalid_params(
                            "Deleting a macro requires 'id' or 'trigger'.",
                        )
                    })?;
                let target = resolve_chat_macro(ctx.db, lookup).await?;
                let reason = opt_str(args, "reason");
                let title = format!("Delete chat macro '/{}'", target.trigger);
                let mut raw_input = json!({
                    "kind": "macro",
                    "id": target.id,
                    "trigger": target.trigger,
                });
                if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                    obj.insert("reason".to_string(), json!(r));
                }
                request_inline_approval(ctx, "app_manage_macro_or_skill", title, raw_input)
                    .await?;
                service::delete_chat_macro(ctx.db, target.id.clone())
                    .await
                    .map_err(AppControlError::action_failed)?;
                emit_app_control_changed(ctx.sink, "macros");
                Ok(json!({
                    "kind": "macro",
                    "action": "delete",
                    "deletedMacro": { "id": target.id, "trigger": target.trigger },
                }))
            }
            other => Err(AppControlError::invalid_params(format!(
                "Invalid action '{}'. Allowed values: create, update, delete.",
                other
            ))),
        },
        "project_skill" => {
            let resolved_project: Option<Project> =
                if let Some(pid) = opt_str(args, "projectId") {
                    Some(resolve_project(ctx.db, pid).await?)
                } else if let Some(pname) = opt_str(args, "projectName") {
                    Some(resolve_project(ctx.db, pname).await?)
                } else {
                    None
                };

            match action {
                "create" => {
                    let project = resolved_project.ok_or_else(|| {
                        AppControlError::invalid_params(
                            "Creating a project_skill requires 'projectId' or 'projectName'.",
                        )
                    })?;
                    let name = opt_str(args, "name")
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Creating a project_skill requires non-empty 'name'.",
                            )
                        })?
                        .to_string();
                    let content = opt_str(args, "content")
                        .or_else(|| opt_str(args, "body"))
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Creating a project_skill requires non-empty 'content'.",
                            )
                        })?
                        .to_string();
                    let created =
                        service::create_skill(ctx.db, project.id, name, content)
                            .await
                            .map_err(AppControlError::action_failed)?;
                    emit_app_control_changed(ctx.sink, "macros");
                    Ok(json!({
                        "kind": "project_skill",
                        "action": "create",
                        "projectSkill": created,
                    }))
                }
                "update" => {
                    let lookup = opt_str(args, "id")
                        .or_else(|| opt_str(args, "name"))
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Updating a project_skill requires 'id' or 'name'.",
                            )
                        })?;
                    let existing = resolve_project_skill(
                        ctx.db,
                        lookup,
                        resolved_project.as_ref().map(|p| p.id.as_str()),
                    )
                    .await?;
                    let name = opt_str(args, "name")
                        .map(str::to_string)
                        .unwrap_or_else(|| existing.name.clone());
                    let content = opt_str(args, "content")
                        .or_else(|| opt_str(args, "body"))
                        .map(str::to_string)
                        .unwrap_or_else(|| existing.content.clone());
                    let updated =
                        service::update_skill(ctx.db, existing.id, name, content)
                            .await
                            .map_err(AppControlError::action_failed)?;
                    emit_app_control_changed(ctx.sink, "macros");
                    Ok(json!({
                        "kind": "project_skill",
                        "action": "update",
                        "projectSkill": updated,
                    }))
                }
                "delete" => {
                    let lookup = opt_str(args, "id")
                        .or_else(|| opt_str(args, "name"))
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Deleting a project_skill requires 'id' or 'name'.",
                            )
                        })?;
                    let target = resolve_project_skill(
                        ctx.db,
                        lookup,
                        resolved_project.as_ref().map(|p| p.id.as_str()),
                    )
                    .await?;
                    let reason = opt_str(args, "reason");
                    let title = format!("Delete project skill '{}'", target.name);
                    let mut raw_input = json!({
                        "kind": "project_skill",
                        "id": target.id,
                        "name": target.name,
                        "projectId": target.project_id,
                    });
                    if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                        obj.insert("reason".to_string(), json!(r));
                    }
                    request_inline_approval(ctx, "app_manage_macro_or_skill", title, raw_input)
                        .await?;
                    service::delete_skill(ctx.db, target.id.clone())
                        .await
                        .map_err(AppControlError::action_failed)?;
                    emit_app_control_changed(ctx.sink, "macros");
                    Ok(json!({
                        "kind": "project_skill",
                        "action": "delete",
                        "deletedProjectSkill": {
                            "id": target.id,
                            "name": target.name,
                            "projectId": target.project_id,
                        },
                    }))
                }
                other => Err(AppControlError::invalid_params(format!(
                    "Invalid action '{}'. Allowed values: create, update, delete.",
                    other
                ))),
            }
        }
        "agent_skill" => {
            let resolved_project: Option<Project> =
                if let Some(pid) = opt_str(args, "projectId") {
                    Some(resolve_project(ctx.db, pid).await?)
                } else if let Some(pname) = opt_str(args, "projectName") {
                    Some(resolve_project(ctx.db, pname).await?)
                } else {
                    None
                };

            let scope = match opt_str(args, "scope") {
                Some("project") => SkillScope::Project,
                Some("global") => SkillScope::Global,
                Some(other) => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'scope' '{}'. Allowed values: global, project.",
                        other
                    )));
                }
                None => {
                    if resolved_project.is_some() {
                        SkillScope::Project
                    } else {
                        SkillScope::Global
                    }
                }
            };

            if scope == SkillScope::Project && resolved_project.is_none() {
                return Err(AppControlError::invalid_params(
                    "Project-scoped agent_skill requires 'projectId' or 'projectName'.",
                ));
            }
            let project_id = resolved_project.as_ref().map(|p| p.id.clone());

            match action {
                "create" | "update" => {
                    let name = opt_str(args, "name")
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Saving an agent_skill requires non-empty 'name'.",
                            )
                        })?
                        .to_string();
                    let description = opt_str(args, "description")
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Saving an agent_skill requires non-empty 'description'.",
                            )
                        })?
                        .to_string();
                    let body = opt_str(args, "body")
                        .or_else(|| opt_str(args, "content"))
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Saving an agent_skill requires non-empty 'body' (or 'content').",
                            )
                        })?
                        .to_string();
                    let license = opt_str(args, "license").map(str::to_string);
                    let compatibility = opt_str(args, "compatibility").map(str::to_string);
                    let allowed_tools = opt_str(args, "allowedTools").map(str::to_string);
                    let paths = opt_string_vec(args, "paths")?.unwrap_or_default();
                    let metadata: BTreeMap<String, String> = match args.get("metadata") {
                        None | Some(Value::Null) => BTreeMap::new(),
                        Some(Value::Object(map)) => {
                            let mut out = BTreeMap::new();
                            for (k, v) in map {
                                let s = v.as_str().ok_or_else(|| {
                                    AppControlError::invalid_params(
                                        "'metadata' values must be strings.",
                                    )
                                })?;
                                out.insert(k.clone(), s.to_string());
                            }
                            out
                        }
                        Some(_) => {
                            return Err(AppControlError::invalid_params(
                                "'metadata' must be a JSON object of string values.",
                            ));
                        }
                    };
                    let disable_model_invocation =
                        opt_bool_val(args, "disableModelInvocation").unwrap_or(false);
                    let original_name = opt_str(args, "originalName").map(str::to_string);

                    let saved = service::save_agent_skill(
                        ctx.db,
                        SaveAgentSkillInput {
                            scope,
                            project_id,
                            name,
                            description,
                            body,
                            license,
                            compatibility,
                            allowed_tools,
                            paths,
                            metadata,
                            disable_model_invocation,
                            original_name,
                        },
                    )
                    .await
                    .map_err(AppControlError::action_failed)?;
                    emit_app_control_changed(ctx.sink, "macros");
                    Ok(json!({
                        "kind": "agent_skill",
                        "action": action,
                        "agentSkill": saved,
                    }))
                }
                "delete" => {
                    let name = opt_str(args, "name")
                        .ok_or_else(|| {
                            AppControlError::invalid_params(
                                "Deleting an agent_skill requires non-empty 'name'.",
                            )
                        })?
                        .to_string();
                    let reason = opt_str(args, "reason");
                    let title = format!("Delete agent skill '{}' ({})", name, scope.as_str());
                    let mut raw_input = json!({
                        "kind": "agent_skill",
                        "name": name,
                        "scope": scope.as_str(),
                        "projectId": project_id,
                    });
                    if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                        obj.insert("reason".to_string(), json!(r));
                    }
                    request_inline_approval(ctx, "app_manage_macro_or_skill", title, raw_input)
                        .await?;
                    service::delete_agent_skill(ctx.db, scope, name.clone(), project_id.clone())
                        .await
                        .map_err(AppControlError::action_failed)?;
                    emit_app_control_changed(ctx.sink, "macros");
                    Ok(json!({
                        "kind": "agent_skill",
                        "action": "delete",
                        "deletedAgentSkill": {
                            "name": name,
                            "scope": scope.as_str(),
                            "projectId": project_id,
                        },
                    }))
                }
                other => Err(AppControlError::invalid_params(format!(
                    "Invalid action '{}'. Allowed values: create, update, delete.",
                    other
                ))),
            }
        }
        other => Err(AppControlError::invalid_params(format!(
            "Invalid 'kind' '{}'. Allowed values: macro, project_skill, agent_skill.",
            other
        ))),
    }
}

// ---------------------------------------------------------------------------
// MCP Servers & Agent Connections Domain Handlers (4 tools)
// ---------------------------------------------------------------------------

fn serialize_mcp_server_redacted(srv: &McpServer) -> Value {
    serialize_mcp_server_redacted_with_oauth(srv, None)
}

fn serialize_mcp_server_redacted_with_oauth(
    srv: &McpServer,
    oauth_status: Option<&crate::models::McpOAuthStatus>,
) -> Value {
    let oauth_enabled = crate::mcp_oauth::is_mcp_oauth_enabled(srv);
    let mut obj = json!({
        "id": srv.id,
        "name": srv.name,
        "transport": srv.transport,
        "config": redact_config_json(&srv.config),
        "enabledByDefault": srv.enabled_by_default,
        "oauthEnabled": oauth_enabled,
        "createdAt": srv.created_at.to_rfc3339(),
        "updatedAt": srv.updated_at.to_rfc3339(),
    });
    if oauth_enabled {
        let status_val = match oauth_status {
            Some(st) => json!({
                "status": st.status,
                "expiresAt": st.expires_at,
                "scope": st.scope,
                "hasRefreshToken": st.has_refresh_token,
            }),
            None => json!({
                "status": "not_connected",
                "hasRefreshToken": false,
            }),
        };
        if let Some(map) = obj.as_object_mut() {
            map.insert("oauthStatus".to_string(), status_val);
        }
    }
    obj
}

fn serialize_agent_redacted(agent: &AgentConnection) -> Value {
    let default_opts: Value =
        serde_json::from_str(&agent.default_config_options).unwrap_or_else(|_| json!({}));
    json!({
        "id": agent.id,
        "name": agent.name,
        "transport": agent.transport,
        "config": redact_config_json(&agent.config),
        "isDefault": agent.is_default,
        "defaultConfigOptions": default_opts,
        "createdAt": agent.created_at.to_rfc3339(),
    })
}

fn parse_config_json_arg(
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<(String, Value)>, AppControlError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(_)) => {
            let val = args.get(key).unwrap().clone();
            let s = serde_json::to_string(&val).map_err(|e| {
                AppControlError::invalid_params(format!("Failed to serialize '{}': {}", key, e))
            })?;
            Ok(Some((s, val)))
        }
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let val: Value = serde_json::from_str(trimmed).map_err(|e| {
                AppControlError::invalid_params(format!(
                    "'{}' must be valid JSON object: {}",
                    key, e
                ))
            })?;
            if !val.is_object() {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be a JSON object.",
                    key
                )));
            }
            Ok(Some((trimmed.to_string(), val)))
        }
        Some(_) => Err(AppControlError::invalid_params(format!(
            "'{}' must be a JSON object or JSON object string.",
            key
        ))),
    }
}

fn summarize_exec_target(transport: &str, config: &Value) -> String {
    if let Some(cmd) = config.get("command").and_then(Value::as_str) {
        let args_preview: Vec<&str> = config
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .take(3)
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if args_preview.is_empty() {
            format!("command: {}", cmd)
        } else {
            format!("command: {} {}", cmd, args_preview.join(" "))
        }
    } else if let Some(url) = config
        .get("url")
        .or_else(|| config.get("endpoint"))
        .and_then(Value::as_str)
    {
        format!("url: {}", url)
    } else {
        format!("transport: {}", transport)
    }
}

async fn resolve_mcp_server(db: &Db, query: &str) -> Result<McpServer, AppControlError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "MCP server identifier or name must not be empty.",
        ));
    }
    let servers = service::list_mcp_servers(db)
        .await
        .map_err(AppControlError::internal)?;

    if let Some(srv) = servers.iter().find(|s| s.id == trimmed) {
        return Ok(srv.clone());
    }

    let exact: Vec<&McpServer> = servers
        .iter()
        .filter(|s| s.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    } else if exact.len() > 1 {
        let choices = exact
            .iter()
            .map(|s| format!("'{}' ({})", s.name, s.id))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppControlError::invalid_params(format!(
            "Ambiguous MCP server '{}'. Matches: {}. Please specify serverId.",
            trimmed, choices
        )));
    }

    let norm_q = normalize_lookup_key(trimmed);
    if !norm_q.is_empty() {
        let norm_matches: Vec<&McpServer> = servers
            .iter()
            .filter(|s| normalize_lookup_key(&s.name) == norm_q)
            .collect();
        if norm_matches.len() == 1 {
            return Ok(norm_matches[0].clone());
        }
    }

    Err(AppControlError::not_found(format!(
        "MCP server '{}' was not found.",
        trimmed
    )))
}

pub async fn handle_list_mcp_servers(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let query_arg = opt_str(args, "query");
    let mut servers = service::list_mcp_servers(ctx.db)
        .await
        .map_err(AppControlError::internal)?;

    if let Some(q) = query_arg {
        let q_lower = q.to_ascii_lowercase();
        let q_norm = normalize_lookup_key(q);
        servers.retain(|s| {
            s.id.eq_ignore_ascii_case(q)
                || s.name.to_ascii_lowercase().contains(&q_lower)
                || (!q_norm.is_empty() && normalize_lookup_key(&s.name).contains(&q_norm))
        });
    }

    let statuses = service::list_mcp_oauth_statuses(ctx.db, &ctx.acp_manager)
        .await
        .unwrap_or_default();
    let status_map: HashMap<&str, &crate::models::McpOAuthStatus> = statuses
        .iter()
        .map(|s| (s.mcp_server_id.as_str(), s))
        .collect();

    let items: Vec<Value> = servers
        .iter()
        .map(|s| serialize_mcp_server_redacted_with_oauth(s, status_map.get(s.id.as_str()).copied()))
        .collect();
    Ok(json!({
        "mcpServers": items,
        "total": items.len(),
    }))
}

pub async fn handle_manage_mcp_server(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match action {
        "create" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'create' requires non-empty 'name'.")
                })?
                .to_string();
            let transport = opt_str(args, "transport")
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'create' requires 'transport' ('stdio' or 'http').",
                    )
                })?
                .to_string();
            if !transport.eq_ignore_ascii_case("stdio") && !transport.eq_ignore_ascii_case("http") {
                return Err(AppControlError::invalid_params(
                    "'transport' must be 'stdio' or 'http'.",
                ));
            }
            let (config_str, config_val) = parse_config_json_arg(args, "config")?
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'create' requires 'config'.")
                })?;
            let enabled_by_default = opt_bool_val(args, "enabledByDefault").unwrap_or(false);
            let reason = opt_str(args, "reason");

            let summary = summarize_exec_target(&transport, &config_val);
            let title = format!("Add MCP server '{}' ({})", name, summary);
            let mut raw_input = json!({
                "action": "create",
                "name": name,
                "transport": transport,
                "config": redact_json_value(&config_val),
                "enabledByDefault": enabled_by_default,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_mcp_server", title, raw_input).await?;

            let created = service::create_mcp_server(
                ctx.db,
                name,
                transport,
                config_str,
                enabled_by_default,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "mcp_servers");

            Ok(json!({
                "action": "create",
                "mcpServer": serialize_mcp_server_redacted(&created),
            }))
        }
        "update" => {
            let lookup = opt_str(args, "serverId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "serverName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'update' requires 'serverId' (or 'serverName').",
                    )
                })?;
            let existing = resolve_mcp_server(ctx.db, lookup).await?;
            let name = opt_str(args, "name")
                .map(str::to_string)
                .unwrap_or_else(|| existing.name.clone());
            let transport = opt_str(args, "transport")
                .map(str::to_string)
                .unwrap_or_else(|| existing.transport.clone());
            if !transport.eq_ignore_ascii_case("stdio") && !transport.eq_ignore_ascii_case("http") {
                return Err(AppControlError::invalid_params(
                    "'transport' must be 'stdio' or 'http'.",
                ));
            }
            let (config_str, config_val) = match parse_config_json_arg(args, "config")? {
                Some(pair) => pair,
                None => {
                    let existing_val = serde_json::from_str::<Value>(&existing.config)
                        .unwrap_or_else(|_| json!({}));
                    (existing.config.clone(), existing_val)
                }
            };
            let enabled_by_default =
                opt_bool_val(args, "enabledByDefault").unwrap_or(existing.enabled_by_default);
            let reason = opt_str(args, "reason");

            let summary = summarize_exec_target(&transport, &config_val);
            let title = format!("Update MCP server '{}' ({})", name, summary);
            let mut raw_input = json!({
                "action": "update",
                "serverId": existing.id,
                "name": name,
                "transport": transport,
                "config": redact_json_value(&config_val),
                "enabledByDefault": enabled_by_default,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_mcp_server", title, raw_input).await?;

            let updated = service::update_mcp_server(
                ctx.db,
                existing.id,
                name,
                transport,
                config_str,
                enabled_by_default,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "mcp_servers");

            Ok(json!({
                "action": "update",
                "mcpServer": serialize_mcp_server_redacted(&updated),
            }))
        }
        "delete" => {
            let lookup = opt_str(args, "serverId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "serverName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'delete' requires 'serverId' (or 'name').",
                    )
                })?;
            let target = resolve_mcp_server(ctx.db, lookup).await?;
            let reason = opt_str(args, "reason");

            let title = format!("Delete MCP server '{}'", target.name);
            let mut raw_input = json!({
                "action": "delete",
                "serverId": target.id,
                "name": target.name,
                "transport": target.transport,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_mcp_server", title, raw_input).await?;

            service::delete_mcp_server(ctx.db, target.id.clone())
                .await
                .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "mcp_servers");

            Ok(json!({
                "action": "delete",
                "deletedMcpServer": {
                    "id": target.id,
                    "name": target.name,
                },
            }))
        }
        "assign_project" => {
            let project_query = opt_str(args, "projectId")
                .or_else(|| opt_str(args, "projectName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'assign_project' requires 'projectId' or 'projectName'.",
                    )
                })?;
            let project = resolve_project(ctx.db, project_query).await?;
            let raw_ids = opt_string_vec(args, "mcpServerIds")?.ok_or_else(|| {
                AppControlError::invalid_params(
                    "Action 'assign_project' requires 'mcpServerIds' array.",
                )
            })?;

            let mut resolved_ids = Vec::with_capacity(raw_ids.len());
            let mut seen = HashSet::new();
            for item in raw_ids {
                let srv = resolve_mcp_server(ctx.db, &item).await?;
                if seen.insert(srv.id.clone()) {
                    resolved_ids.push(srv.id);
                }
            }

            let updated =
                service::update_project_mcp_servers(ctx.db, project.id, resolved_ids)
                    .await
                    .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "projects");

            Ok(json!({
                "action": "assign_project",
                "project": serialize_project_summary(&updated, None),
            }))
        }
        "connect_oauth" => {
            let lookup = opt_str(args, "serverId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "serverName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'connect_oauth' requires 'serverId' (or 'serverName'/'name').",
                    )
                })?;
            let target = resolve_mcp_server(ctx.db, lookup).await?;
            if !target.transport.eq_ignore_ascii_case("http") {
                return Err(AppControlError::invalid_params(format!(
                    "MCP server '{}' uses '{}' transport; OAuth 2.1 is only supported for HTTP MCP servers.",
                    target.name, target.transport
                )));
            }
            let redirect_uri = opt_str(args, "redirectUri").map(str::to_string);
            let started = service::start_mcp_oauth(
                ctx.db,
                &ctx.acp_manager,
                target.id.clone(),
                redirect_uri,
                ctx.sink.cloned(),
            )
            .await
            .map_err(AppControlError::action_failed)?;

            Ok(json!({
                "action": "connect_oauth",
                "mcpServerId": target.id,
                "mcpServerName": target.name,
                "flowId": started.flow_id,
                "authorizationUrl": started.authorization_url,
                "redirectUri": started.redirect_uri,
                "usesLocalLoopback": started.uses_local_loopback,
                "instructions": "Ask the user to open authorizationUrl in their browser to complete OAuth login. Once approved, Helix will automatically store the encrypted tokens.",
            }))
        }
        "disconnect_oauth" => {
            let lookup = opt_str(args, "serverId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "serverName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'disconnect_oauth' requires 'serverId' (or 'serverName'/'name').",
                    )
                })?;
            let target = resolve_mcp_server(ctx.db, lookup).await?;
            let reason = opt_str(args, "reason");
            let title = format!("Disconnect OAuth credentials for MCP server '{}'", target.name);
            let mut raw_input = json!({
                "action": "disconnect_oauth",
                "serverId": target.id,
                "name": target.name,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }
            request_inline_approval(ctx, "app_manage_mcp_server", title, raw_input).await?;

            service::disconnect_mcp_oauth(
                ctx.db,
                &ctx.acp_manager,
                target.id.clone(),
                ctx.sink.cloned(),
            )
            .await
            .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "mcp_servers");

            Ok(json!({
                "action": "disconnect_oauth",
                "mcpServerId": target.id,
                "mcpServerName": target.name,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Invalid MCP server action '{}'. Allowed values: create, update, delete, assign_project, connect_oauth, disconnect_oauth.",
            other
        ))),
    }
}

pub async fn handle_list_agents(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let query_arg = opt_str(args, "query");
    let mut agents = service::list_agent_connections(ctx.db)
        .await
        .map_err(AppControlError::internal)?;

    if let Some(q) = query_arg {
        let q_lower = q.to_ascii_lowercase();
        let q_norm = normalize_lookup_key(q);
        agents.retain(|a| {
            a.id.eq_ignore_ascii_case(q)
                || a.name.to_ascii_lowercase().contains(&q_lower)
                || (!q_norm.is_empty() && normalize_lookup_key(&a.name).contains(&q_norm))
        });
    }

    let probed = ctx.acp_manager.probed_options.lock().await.clone();
    let items: Vec<Value> = agents
        .iter()
        .map(|agent| {
            let mut item = serialize_agent_redacted(agent);
            let mut options = probed.get(&agent.id).cloned().unwrap_or_default();
            if !options.is_empty() {
                let defaults = service::merge_default_config_options_for_catalog(
                    &options,
                    &agent.default_config_options,
                    None,
                );
                service::apply_config_option_values(&mut options, &defaults);
            }
            if let Some(obj) = item.as_object_mut() {
                obj.insert(
                    "availableModels".to_string(),
                    json!(config_option_choices(&options, "model")),
                );
                obj.insert(
                    "availableModes".to_string(),
                    json!(config_option_choices(&options, "mode")),
                );
                obj.insert(
                    "configOptions".to_string(),
                    serde_json::to_value(&options).unwrap_or(Value::Array(Vec::new())),
                );
            }
            item
        })
        .collect();
    Ok(json!({
        "agents": items,
        "total": items.len(),
    }))
}

pub async fn handle_manage_agent(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match action {
        "create" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'create' requires non-empty 'name'.")
                })?
                .to_string();
            let transport = opt_str(args, "transport")
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'create' requires 'transport' ('stdio', 'websocket', or 'http').",
                    )
                })?
                .to_string();
            if !matches!(
                transport.to_ascii_lowercase().as_str(),
                "stdio" | "websocket" | "http"
            ) {
                return Err(AppControlError::invalid_params(
                    "'transport' must be 'stdio', 'websocket', or 'http'.",
                ));
            }
            let (config_str, config_val) = parse_config_json_arg(args, "config")?
                .ok_or_else(|| {
                    AppControlError::invalid_params("Action 'create' requires 'config'.")
                })?;
            let default_config_options =
                parse_config_json_arg(args, "defaultConfigOptions")?.map(|(s, _)| s);
            let set_default = opt_bool_val(args, "setDefault").unwrap_or(false);
            let reason = opt_str(args, "reason");

            let summary = summarize_exec_target(&transport, &config_val);
            let title = format!("Add agent '{}' ({})", name, summary);
            let mut raw_input = json!({
                "action": "create",
                "name": name,
                "transport": transport,
                "config": redact_json_value(&config_val),
                "setDefault": set_default,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_agent", title, raw_input).await?;

            let mut created = service::create_agent_connection(
                ctx.db,
                name,
                transport,
                config_str,
                default_config_options,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            if set_default {
                created = service::set_default_agent_connection(ctx.db, created.id)
                    .await
                    .map_err(AppControlError::action_failed)?;
            }

            emit_app_control_changed(ctx.sink, "agents");

            Ok(json!({
                "action": "create",
                "agent": serialize_agent_redacted(&created),
            }))
        }
        "update" => {
            let lookup = opt_str(args, "agentId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "agentName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'update' requires 'agentId' (or 'agentName').",
                    )
                })?;
            let existing = resolve_agent_connection(ctx.db, lookup).await?;
            let name = opt_str(args, "name")
                .map(str::to_string)
                .unwrap_or_else(|| existing.name.clone());
            let transport = opt_str(args, "transport")
                .map(str::to_string)
                .unwrap_or_else(|| existing.transport.clone());
            if !matches!(
                transport.to_ascii_lowercase().as_str(),
                "stdio" | "websocket" | "http"
            ) {
                return Err(AppControlError::invalid_params(
                    "'transport' must be 'stdio', 'websocket', or 'http'.",
                ));
            }
            let (config_str, config_val) = match parse_config_json_arg(args, "config")? {
                Some(pair) => pair,
                None => {
                    let existing_val = serde_json::from_str::<Value>(&existing.config)
                        .unwrap_or_else(|_| json!({}));
                    (existing.config.clone(), existing_val)
                }
            };
            let default_config_options =
                parse_config_json_arg(args, "defaultConfigOptions")?.map(|(s, _)| s);
            let set_default = opt_bool_val(args, "setDefault").unwrap_or(false);
            let reason = opt_str(args, "reason");

            let summary = summarize_exec_target(&transport, &config_val);
            let title = format!("Update agent '{}' ({})", name, summary);
            let mut raw_input = json!({
                "action": "update",
                "agentId": existing.id,
                "name": name,
                "transport": transport,
                "config": redact_json_value(&config_val),
                "setDefault": set_default,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_agent", title, raw_input).await?;

            let mut updated = service::update_agent_connection(
                ctx.db,
                &ctx.acp_manager,
                existing.id,
                name,
                transport,
                config_str,
                default_config_options,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            if set_default {
                updated = service::set_default_agent_connection(ctx.db, updated.id)
                    .await
                    .map_err(AppControlError::action_failed)?;
            }

            emit_app_control_changed(ctx.sink, "agents");

            Ok(json!({
                "action": "update",
                "agent": serialize_agent_redacted(&updated),
            }))
        }
        "delete" => {
            let lookup = opt_str(args, "agentId")
                .or_else(|| opt_str(args, "id"))
                .or_else(|| opt_str(args, "agentName"))
                .or_else(|| opt_str(args, "name"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'delete' requires 'agentId' (or 'agentName').",
                    )
                })?;
            let target = resolve_agent_connection(ctx.db, lookup).await?;
            let reason = opt_str(args, "reason");

            let title = format!("Delete agent '{}'", target.name);
            let mut raw_input = json!({
                "action": "delete",
                "agentId": target.id,
                "name": target.name,
                "transport": target.transport,
            });
            if let (Some(r), Some(obj)) = (reason, raw_input.as_object_mut()) {
                obj.insert("reason".to_string(), json!(r));
            }

            request_inline_approval(ctx, "app_manage_agent", title, raw_input).await?;

            service::delete_agent_connection(ctx.db, &ctx.acp_manager, target.id.clone())
                .await
                .map_err(AppControlError::action_failed)?;

            emit_app_control_changed(ctx.sink, "agents");

            Ok(json!({
                "action": "delete",
                "deletedAgent": {
                    "id": target.id,
                    "name": target.name,
                },
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Invalid agent action '{}'. Allowed values: create, update, delete.",
            other
        ))),
    }
}

// ---------------------------------------------------------------------------
// Task Queue Tools (app_enqueue_task, app_list_tasks, app_cancel_task)
// ---------------------------------------------------------------------------

async fn handle_enqueue_task(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let project_lookup = opt_str(args, "projectId")
        .or_else(|| opt_str(args, "projectName"))
        .ok_or_else(|| {
            AppControlError::invalid_params("Missing required 'projectId' or 'projectName'.")
        })?;
    let project = resolve_project(ctx.db, project_lookup).await?;

    let title = opt_str(args, "title")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'title'."))?
        .to_string();
    let prompt = opt_str(args, "prompt")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'prompt'."))?
        .to_string();
    let description = args
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let priority = args.get("priority").and_then(Value::as_i64).unwrap_or(0);
    let execution_mode = opt_str(args, "executionMode")
        .unwrap_or(crate::automations::EXECUTION_MODE_PROMPT)
        .to_string();
    let use_worktree = args.get("useWorktree").and_then(Value::as_bool);

    let agent_connection_id = match opt_str(args, "agentId").or_else(|| opt_str(args, "agentName"))
    {
        Some(q) => Some(resolve_agent_connection(ctx.db, q).await?.id),
        None => None,
    };

    // Inherit origin_connector_id / origin_platform if the calling session originated from a connector.
    let (origin_connector_id, origin_platform) = if let Some(sid) = ctx.calling_session_id {
        if let Ok(sess) = service::get_session(ctx.db, sid.to_string()).await {
            (sess.origin_connector_id, sess.origin_platform)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    let task = crate::task_queue::create_queued_task(
        ctx.db,
        ctx.sink,
        crate::task_queue::CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title,
            description,
            prompt,
            priority,
            execution_mode,
            agent_connection_id,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree,
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id,
            origin_platform,
            // app_enqueue_task is an agent/MCP tool path.
            render_markdown: true,
        },
    )
    .await
    .map_err(AppControlError::action_failed)?;

    emit_app_control_changed(ctx.sink, "task_queue");

    Ok(json!({
        "task": task,
        "projectName": project.name,
    }))
}

async fn handle_list_tasks(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let project_filter = match opt_str(args, "projectId").or_else(|| opt_str(args, "projectName")) {
        Some(q) => Some(resolve_project(ctx.db, q).await?),
        None => None,
    };
    let status_filter = opt_str(args, "status").map(str::to_string);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, 100))
        .unwrap_or(25);

    let statuses = status_filter.map(|s| vec![s]);
    let all_tasks = crate::activity::list_all_queued_tasks(
        ctx.db,
        statuses,
        project_filter.as_ref().map(|p| p.id.clone()),
    )
    .await
    .map_err(AppControlError::internal)?;

    let total = all_tasks.len();
    let tasks: Vec<_> = all_tasks.into_iter().take(limit).collect();

    Ok(json!({
        "tasks": tasks,
        "total": total,
    }))
}

async fn handle_cancel_task(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let task_id = opt_str(args, "taskId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'taskId'."))?;

    let task = crate::task_queue::cancel_queued_task_with_acp(
        ctx.db,
        &ctx.acp_manager,
        ctx.sink,
        task_id,
    )
    .await
        .map_err(|e| {
            if e.contains("not found") {
                AppControlError::not_found(e)
            } else {
                AppControlError::action_failed(e)
            }
        })?;

    emit_app_control_changed(ctx.sink, "task_queue");

    Ok(json!({
        "task": task,
    }))
}

// ---------------------------------------------------------------------------
// Teamwork Orchestration Tools (app_start_teamwork, app_get_teamwork_status, app_manage_teamwork)
// ---------------------------------------------------------------------------

async fn resolve_teamwork_run_for_tool(
    db: &Db,
    args: &Map<String, Value>,
) -> Result<crate::teamwork::TeamworkRun, AppControlError> {
    if let Some(run_id) = opt_str(args, "runId") {
        return crate::teamwork::get_teamwork_run(db, run_id)
            .await
            .map_err(|e| AppControlError::not_found(format!("Teamwork run not found: {}", e)));
    }
    if let Some(session_id) = opt_str(args, "sessionId") {
        let runs = crate::teamwork::list_teamwork_runs_for_session(db, session_id.to_string())
            .await
            .map_err(AppControlError::action_failed)?;
        return runs.into_iter().next().ok_or_else(|| {
            AppControlError::not_found(format!(
                "No Teamwork runs found for session '{}'.",
                session_id
            ))
        });
    }
    Err(AppControlError::invalid_params(
        "Provide either 'runId' or 'sessionId'.",
    ))
}

fn compute_teamwork_stages(
    tasks: &[crate::teamwork::TeamworkTask],
) -> Vec<(usize, Vec<&crate::teamwork::TeamworkTask>)> {
    let mut depth_by_key: HashMap<String, usize> = HashMap::new();
    let deps_by_key: HashMap<String, Vec<String>> = tasks
        .iter()
        .map(|t| {
            let deps: Vec<String> = serde_json::from_str(&t.depends_on_json).unwrap_or_default();
            (t.task_key.clone(), deps)
        })
        .collect();

    for _ in 0..=tasks.len() {
        let mut changed = false;
        for t in tasks {
            let deps = deps_by_key.get(&t.task_key);
            let max_dep = deps
                .map(|list| {
                    list.iter()
                        .filter_map(|d| depth_by_key.get(d).copied())
                        .max()
                        .unwrap_or(0)
                })
                .unwrap_or(0);
            let next_depth = if deps.map(|d| d.is_empty()).unwrap_or(true) {
                1
            } else {
                max_dep + 1
            };
            if depth_by_key.get(&t.task_key).copied() != Some(next_depth) {
                depth_by_key.insert(t.task_key.clone(), next_depth);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    let max_stage = depth_by_key.values().copied().max().unwrap_or(0);
    let mut stages = Vec::new();
    for s in 1..=max_stage {
        let stage_tasks: Vec<&crate::teamwork::TeamworkTask> = tasks
            .iter()
            .filter(|t| depth_by_key.get(&t.task_key).copied().unwrap_or(1) == s)
            .collect();
        if !stage_tasks.is_empty() {
            stages.push((s, stage_tasks));
        }
    }
    stages
}

pub async fn handle_start_teamwork(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let goal = opt_str(args, "goal")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'goal'."))?
        .to_string();
    let existing_session_id = opt_str(args, "sessionId");
    let project_id_arg = opt_str(args, "projectId");
    let project_name_arg = opt_str(args, "projectName");
    let title_arg = opt_str(args, "title");
    let agent_id_arg = opt_str(args, "agentId");
    let agent_name_arg = opt_str(args, "agentName");
    let model_arg = opt_str(args, "model");
    let mode_arg = opt_str(args, "mode");
    let thought_level_arg = opt_str(args, "thoughtLevel");
    let effort_level_arg = opt_str(args, "effortLevel");
    if let (Some(thought), Some(effort)) = (thought_level_arg, effort_level_arg) {
        if !thought.eq_ignore_ascii_case(effort) {
            return Err(AppControlError::invalid_params(
                "'thoughtLevel' and 'effortLevel' cannot be set to different values.",
            ));
        }
    }
    let reasoning_arg = thought_level_arg.or(effort_level_arg);
    let mut extra_config_options: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw_opts) = args.get("configOptions").and_then(|v| v.as_object()) {
        for (k, v) in raw_opts {
            if let Some(s) = v.as_str() {
                let ck = k.trim();
                let cv = s.trim();
                if !ck.is_empty() && !cv.is_empty() {
                    extra_config_options.insert(ck.to_string(), cv.to_string());
                }
            }
        }
    }
    let worker_node_ref = opt_str(args, "workerNodeId").or_else(|| opt_str(args, "workerNodeName"));
    let parent_session_id_arg = opt_str(args, "parentSessionId");
    let preset_id = opt_str(args, "presetId").map(String::from);
    let auto_team = opt_bool_val(args, "autoTeam").unwrap_or(preset_id.is_none());
    let auto_run_plan = opt_bool_val(args, "autoRunPlan").unwrap_or(true);
    let max_parallel_workers = args.get("maxParallelWorkers").and_then(|v| v.as_i64());
    let max_retries = args.get("maxRetries").and_then(|v| v.as_i64());
    let auto_approve_workers = opt_bool_val(args, "autoApproveWorkers").or(Some(true));
    let auto_merge_worktrees = opt_bool_val(args, "autoMergeWorktrees").or(Some(true));
    let focus = opt_bool_val(args, "focus").unwrap_or(false);

    let calling_session: Option<Session> = match ctx
        .calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(cid) => service::get_session(ctx.db, cid.to_string()).await.ok(),
        None => None,
    };
    let caller_is_captain = calling_session
        .as_ref()
        .map(|s| {
            s.session_kind
                .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN)
        })
        .unwrap_or(false);

    let (session, mut inherited_config_options) = if let Some(sid) = existing_session_id {
        let existing = service::get_session(ctx.db, sid.to_string())
            .await
            .map_err(|e| AppControlError::not_found(format!("Session not found: {}", e)))?;
        let mut opts = HashMap::new();
        if model_arg.is_some()
            || mode_arg.is_some()
            || reasoning_arg.is_some()
            || !extra_config_options.is_empty()
        {
            if existing
                .worker_node_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|w| !w.is_empty())
            {
                for (k, v) in &extra_config_options {
                    let ck = k.trim();
                    let cv = v.trim();
                    if !ck.is_empty() && !cv.is_empty() {
                        opts.insert(ck.to_string(), cv.to_string());
                    }
                }
                if let Some(m) = model_arg {
                    opts.insert("model".to_string(), m.to_string());
                }
                if let Some(mode) = mode_arg {
                    opts.insert("mode".to_string(), mode.to_string());
                }
                if let Some(reasoning) = reasoning_arg {
                    opts.insert("thought_level".to_string(), reasoning.to_string());
                }
            } else {
                let existing_project = match existing.project_id.as_deref() {
                    Some(pid) => resolve_project(ctx.db, pid).await.ok(),
                    None => None,
                };
                let resolved_cfg = resolve_child_spawn_agent_and_config(
                    ctx,
                    false,
                    None,
                    existing_project.as_ref(),
                    None,
                    existing.agent_connection_id.as_deref(),
                    None,
                    model_arg,
                    mode_arg,
                    reasoning_arg,
                    &extra_config_options,
                )
                .await?;
                for (k, v) in resolved_cfg.config_overrides {
                    opts.insert(k, v);
                }
            }
        }
        (existing, opts)
    } else {
        let resolved_project: Option<Project> = if let Some(pid) = project_id_arg {
            Some(resolve_project(ctx.db, pid).await?)
        } else if let Some(pname) = project_name_arg {
            match resolve_project_or_standalone(ctx.db, pname).await? {
                ProjectTarget::Standalone => None,
                ProjectTarget::Project(p) => Some(p),
            }
        } else if caller_is_captain {
            if let Some(ref captain_pid) =
                calling_session.as_ref().and_then(|s| s.project_id.clone())
            {
                resolve_project(ctx.db, captain_pid).await.ok()
            } else {
                None
            }
        } else {
            None
        };

        let worker_opts = if let Some(raw_node) = worker_node_ref {
            let resolved_node_id =
                crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node)
                    .await
                    .ok_or_else(|| {
                        AppControlError::not_found(format!(
                            "Remote worker node '{}' not found or disabled.",
                            raw_node
                        ))
                    })?;
            Some(crate::worker::CreateSessionWorkerOptions {
                worker_node_id: Some(resolved_node_id),
                remote_working_dir: None,
                remote_sync_mode: None,
                save_project_mapping: Some(false),
            })
        } else {
            None
        };

        let resolved_spawn = resolve_child_spawn_agent_and_config(
            ctx,
            caller_is_captain,
            calling_session.as_ref(),
            resolved_project.as_ref(),
            worker_opts
                .as_ref()
                .and_then(|o| o.worker_node_id.as_deref()),
            agent_id_arg,
            agent_name_arg,
            model_arg,
            mode_arg,
            reasoning_arg,
            &extra_config_options,
        )
        .await?;

        let title = title_arg
            .map(str::to_string)
            .unwrap_or_else(|| format!("Teamwork: {}", truncate_chars(&goal, 60)));

        let mut created = service::create_session_with_worker(
            ctx.db,
            resolved_project.as_ref().map(|p| p.id.clone()),
            title,
            resolved_spawn.agent_id,
            worker_opts,
        )
        .await
        .map_err(AppControlError::action_failed)?;

        if !resolved_spawn.config_overrides.is_empty() {
            service::merge_session_config_overrides(
                ctx.db,
                &ctx.acp_manager,
                &created.id,
                &resolved_spawn.config_overrides,
            )
            .await;
        }
        if let Some(options) = &resolved_spawn.resolved_options {
            let resolved = service::resolved_config_from_options(options);
            service::persist_session_resolved_config(ctx.db, &created.id, &resolved).await;
            created.resolved_model = resolved.model;
            created.resolved_mode = resolved.mode;
            created.resolved_thought_level = resolved.thought_level;
            created.resolved_effort_level = resolved.effort_level;
        }

        let effective_parent = if let Some(pid) = parent_session_id_arg {
            Some(pid.to_string())
        } else if caller_is_captain {
            calling_session.as_ref().map(|s| s.id.clone())
        } else {
            None
        };
        if let Some(parent_id) = &effective_parent {
            sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                .bind(parent_id)
                .bind(&created.id)
                .execute(ctx.db)
                .await
                .map_err(|e| AppControlError::internal(e.to_string()))?;
            created.parent_session_id = Some(parent_id.clone());
            if crate::captain::is_captain_session(ctx.db, parent_id).await {
                crate::captain::emit_captain_child_event(
                    ctx.sink,
                    crate::captain::CaptainChildEventPayload {
                        captain_session_id: parent_id.clone(),
                        child_session_id: created.id.clone(),
                        child_title: created.title.clone(),
                        project_id: created.project_id.clone(),
                        project_name: resolved_project.as_ref().map(|p| p.name.clone()),
                        worktree_branch: created.worktree_branch.clone(),
                        event_kind: "created".to_string(),
                        summary: None,
                        timestamp: Utc::now().to_rfc3339(),
                    },
                );
            }
        }
        emit_app_control_changed(ctx.sink, "sessions");
        let inherited: HashMap<String, String> =
            resolved_spawn.config_overrides.into_iter().collect();
        (created, inherited)
    };

    // Parse optional explicit roles (resolving targetNodeId by ID/name/OS)
    let parsed_roles: Option<Vec<crate::teamwork::TeamRoleConfig>> =
        if let Some(arr) = args.get("roles").and_then(|v| v.as_array()) {
            let mut out = Vec::new();
            for item in arr {
                let role_key = item
                    .get("role")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("implementer")
                    .to_lowercase();
                let label = item
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&role_key)
                    .to_string();
                let instructions = item
                    .get("instructions")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let role_agent_id = match item.get("agentId").and_then(|v| v.as_str()) {
                    Some(a) if !a.trim().is_empty() => Some(resolve_agent_connection(ctx.db, a).await?.id),
                    _ => session.agent_connection_id.clone(),
                };
                let mut config_options = if role_agent_id == session.agent_connection_id {
                    inherited_config_options.clone()
                } else {
                    HashMap::new()
                };
                if let Some(m) = item
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    config_options.insert("model".to_string(), m.to_string());
                }
                if let Some(mode_val) = item
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    config_options.insert("mode".to_string(), mode_val.to_string());
                }
                if let Some(thought_val) = item
                    .get("thoughtLevel")
                    .or_else(|| item.get("effortLevel"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    config_options.insert("thought_level".to_string(), thought_val.to_string());
                }
                let target_node_id = match item
                    .get("targetNodeId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw_node) => {
                        crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node).await
                    }
                    None => None,
                };
                out.push(crate::teamwork::TeamRoleConfig {
                    role: role_key,
                    label,
                    agent_connection_id: role_agent_id,
                    agent_kind: None,
                    agent_name: None,
                    config_options,
                    instructions,
                    enabled: true,
                    target_node_id,
                });
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        } else {
            None
        };

    // Keep inherited_config_options populated with any explicit model fallback if not already set.
    if let Some(m) = model_arg {
        inherited_config_options
            .entry("model".to_string())
            .or_insert_with(|| m.to_string());
    }

    let input = crate::teamwork::StartTeamworkRunInput {
        session_id: session.id.clone(),
        goal_prompt: goal,
        preset_id,
        roles: parsed_roles,
        max_parallel_workers,
        max_retries,
        auto_run_plan: Some(auto_run_plan),
        auto_approve_workers,
        auto_merge_worktrees,
        auto_roles: auto_team,
        inherited_config_options: if inherited_config_options.is_empty() {
            None
        } else {
            Some(inherited_config_options)
        },
        // app_start_teamwork is an agent/MCP tool path.
        render_markdown: true,
    };

    let is_remote_teamwork = service::session_is_remote_workstream(ctx.db, &session.id).await;
    let project_name_for_queue = if let Some(ref pid) = session.project_id {
        service::list_projects(ctx.db)
            .await
            .ok()
            .and_then(|projs| projs.into_iter().find(|p| &p.id == pid).map(|p| p.name))
    } else {
        None
    };

    let submit = ctx
        .acp_manager
        .workstream_governor
        .submit_or_enqueue(
            ctx.sink.cloned(),
            ctx.db.clone(),
            Arc::clone(&ctx.acp_manager),
            crate::workstream_governor::WorkstreamLaunchRequest {
                session_id: session.id.clone(),
                title: session.title.clone(),
                project_id: session.project_id.clone(),
                project_name: project_name_for_queue,
                parent_session_id: session.parent_session_id.clone(),
                is_remote: is_remote_teamwork,
                worker_node_id: session.worker_node_id.clone(),
                calling_session_id: ctx.calling_session_id.map(str::to_string),
                payload: crate::workstream_governor::QueuedWorkstreamPayload::TeamworkRun {
                    input: input.clone(),
                },
            },
        )
        .await
        .map_err(AppControlError::action_failed)?;

    if let crate::workstream_governor::SubmitWorkstreamOutcome::Queued(q) = submit {
        if focus {
            if let Some(sink) = ctx.sink {
                let _ = ctx
                    .app_control
                    .dispatch(
                        sink,
                        ctx.calling_session_id.map(str::to_string),
                        "app_navigate",
                        json!({ "action": "focus_session", "sessionId": session.id }),
                    )
                    .await;
            }
        }
        let message = format!(
            "Queued waiting for local resources ({}). It will start automatically when capacity is available.",
            q.reason_detail
        );
        return Ok(json!({
            "ok": true,
            "queued": true,
            "queueItemId": q.id,
            "queuePosition": q.position,
            "queueReason": q.reason,
            "queueReasonDetail": q.reason_detail,
            "runId": Value::Null,
            "sessionId": session.id,
            "title": session.title,
            "status": "queued",
            "autoTeam": auto_team,
            "autoRunPlan": auto_run_plan,
            "workerNodeId": session.worker_node_id,
            "message": message,
        }));
    }

    let run_res = crate::teamwork::engine::start_teamwork_run(
        ctx.sink.cloned(),
        ctx.db.clone(),
        Arc::clone(&ctx.acp_manager),
        input,
    )
    .await;
    // Once start_teamwork_run finishes inserting the DB row (or errors), release the
    // temporary in-flight marker so active count comes from `teamwork_runs`.
    ctx.acp_manager
        .workstream_governor
        .unmark_in_flight(&session.id);
    let run = match run_res {
        Ok(r) => r,
        Err(err) => {
            ctx.acp_manager.workstream_governor.trigger_drain(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
            );
            return Err(AppControlError::action_failed(err));
        }
    };

    if focus {
        if let Some(sink) = ctx.sink {
            let _ = ctx
                .app_control
                .dispatch(
                    sink,
                    ctx.calling_session_id.map(str::to_string),
                    "app_navigate",
                    json!({ "action": "focus_session", "sessionId": session.id }),
                )
                .await;
        }
    }

    let cfg: crate::teamwork::TeamworkRunConfig =
        serde_json::from_str(&run.config_json).unwrap_or_default();

    Ok(json!({
        "ok": true,
        "queued": false,
        "runId": run.id,
        "sessionId": run.session_id,
        "title": session.title,
        "status": run.status,
        "autoTeam": cfg.auto_roles,
        "autoRunPlan": cfg.auto_run_plan,
        "workerNodeId": run.worker_node_id,
        "roles": cfg.roles.iter().map(|r| json!({
            "role": r.role,
            "label": r.label,
            "targetNodeId": r.target_node_id,
            "enabled": r.enabled,
        })).collect::<Vec<_>>(),
    }))
}

pub async fn handle_get_teamwork_status(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let run = resolve_teamwork_run_for_tool(ctx.db, args).await?;
    let tasks = crate::teamwork::list_teamwork_tasks(ctx.db, &run.id)
        .await
        .map_err(AppControlError::action_failed)?;
    let include_notes = opt_bool_val(args, "includeNotes").unwrap_or(true);
    let notes = if include_notes {
        crate::teamwork::list_teamwork_notes(ctx.db, &run.id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let cfg: crate::teamwork::TeamworkRunConfig =
        serde_json::from_str(&run.config_json).unwrap_or_default();

    let node_names: HashMap<String, String> = crate::worker_nodes::list_worker_nodes(ctx.db)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|n| (n.id, n.name))
        .collect();

    let stages_raw = compute_teamwork_stages(&tasks);
    let active_stage = stages_raw
        .iter()
        .find(|(_, st)| {
            st.iter()
                .any(|t| t.status == "in_progress" || t.status == "awaiting_gate")
        })
        .or_else(|| {
            stages_raw
                .iter()
                .find(|(_, st)| st.iter().any(|t| t.status == "pending"))
        })
        .map(|(idx, _)| *idx);

    let stages_json: Vec<Value> = stages_raw
        .into_iter()
        .map(|(stage_num, st_tasks)| {
            json!({
                "stage": stage_num,
                "tasks": st_tasks.into_iter().map(|t| {
                    let deps: Vec<String> = serde_json::from_str(&t.depends_on_json).unwrap_or_default();
                    let effective_node = crate::teamwork::executor::resolve_effective_target_node_id(t, &cfg);
                    let target_node_name = effective_node
                        .as_deref()
                        .and_then(|id| node_names.get(id).cloned());
                    let outputs: Option<Value> = t
                        .outputs_json
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
                    let gate_payload: Option<Value> = t
                        .gate_payload_json
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
                    json!({
                        "id": t.id,
                        "taskKey": t.task_key,
                        "title": t.title,
                        "assignedRole": t.assigned_role,
                        "status": t.status,
                        "nodeKind": t.node_kind,
                        "dependsOn": deps,
                        "targetNodeId": effective_node,
                        "targetNodeName": target_node_name,
                        "useWorktree": t.use_worktree,
                        "worktreeBranch": t.worktree_branch,
                        "workerSessionId": t.worker_session_id,
                        "retryCount": t.retry_count,
                        "loopIteration": t.loop_iteration,
                        "loopMaxIterations": t.loop_max_iterations,
                        "outputs": outputs,
                        "gatePayload": gate_payload,
                        "resultSummary": t.result_summary.as_deref().map(|s| truncate_chars(s, 400)),
                        "reworkFeedback": t.rework_feedback.as_deref().map(|s| truncate_chars(s, 300)),
                    })
                }).collect::<Vec<_>>(),
            })
        })
        .collect();

    let completed = tasks.iter().filter(|t| t.status == "completed").count();
    let in_progress = tasks.iter().filter(|t| t.status == "in_progress").count();
    let awaiting_gate = tasks.iter().filter(|t| t.status == "awaiting_gate").count();
    let pending = tasks.iter().filter(|t| t.status == "pending").count();
    let failed = tasks.iter().filter(|t| t.status == "failed").count();
    let blocked = tasks.iter().filter(|t| t.status == "blocked").count();
    let skipped = tasks.iter().filter(|t| t.status == "skipped").count();

    let worker_messages: Option<Value> = if let Some(key_or_id) =
        opt_str(args, "includeWorkerMessages")
    {
        let matched_task = tasks.iter().find(|t| {
            t.task_key.eq_ignore_ascii_case(key_or_id) || t.id == key_or_id
        });
        if let Some(wsid) = matched_task.and_then(|t| t.worker_session_id.as_ref()) {
            let msgs = service::list_messages_for_session(ctx.db, wsid.clone())
                .await
                .unwrap_or_default();
            let recent: Vec<Value> = msgs
                .into_iter()
                .rev()
                .take(10)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|m| {
                    json!({
                        "role": m.role,
                        "content": truncate_chars(&m.content, 500),
                        "createdAt": m.created_at.to_rfc3339(),
                    })
                })
                .collect();
            Some(json!({
                "taskKey": matched_task.map(|t| t.task_key.as_str()),
                "workerSessionId": wsid,
                "messages": recent,
            }))
        } else {
            None
        }
    } else {
        None
    };

    let workflow_inputs: Option<Value> = run
        .workflow_inputs_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());

    Ok(json!({
        "run": {
            "id": run.id,
            "sessionId": run.session_id,
            "status": run.status,
            "goalPrompt": run.goal_prompt,
            "error": run.error,
            "workerNodeId": run.worker_node_id,
            "executionMode": run.execution_mode,
            "workflowId": run.workflow_id,
            "workflowSlug": run.workflow_slug,
            "workflowVersion": run.workflow_version,
            "workflowInputs": workflow_inputs,
            "autoTeam": cfg.auto_roles,
            "autoRunPlan": cfg.auto_run_plan,
            "maxParallelWorkers": cfg.max_parallel_workers,
            "maxRetries": cfg.max_retries,
            "createdAt": run.created_at.to_rfc3339(),
            "updatedAt": run.updated_at.to_rfc3339(),
        },
        "summary": {
            "totalTasks": tasks.len(),
            "completed": completed,
            "inProgress": in_progress,
            "awaitingGate": awaiting_gate,
            "pending": pending,
            "failed": failed,
            "blocked": blocked,
            "skipped": skipped,
            "activeStage": active_stage,
        },
        "roles": cfg.roles.iter().map(|r| json!({
            "role": r.role,
            "label": r.label,
            "targetNodeId": r.target_node_id,
            "targetNodeName": r.target_node_id.as_deref().and_then(|id| node_names.get(id).cloned()),
            "agentConnectionId": r.agent_connection_id,
            "enabled": r.enabled,
        })).collect::<Vec<_>>(),
        "stages": stages_json,
        "notes": notes.iter().rev().take(20).rev().map(|n| json!({
            "authorRole": n.author_role,
            "content": truncate_chars(&n.content, 400),
            "createdAt": n.created_at.to_rfc3339(),
        })).collect::<Vec<_>>(),
        "workerMessages": worker_messages,
    }))
}

pub async fn handle_manage_teamwork(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let run = resolve_teamwork_run_for_tool(ctx.db, args).await?;
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;

    match action {
        "approve_plan" => {
            let updated = crate::teamwork::engine::approve_teamwork_run(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                run.id.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "runId": updated.id, "status": updated.status }))
        }
        "cancel" => {
            if let Some(reason) = opt_str(args, "reason") {
                let _ = crate::teamwork::add_teamwork_note(
                    ctx.db,
                    ctx.sink,
                    run.id.clone(),
                    None,
                    "captain".to_string(),
                    "Captain".to_string(),
                    "note".to_string(),
                    format!("Cancelled by Captain: {}", reason),
                )
                .await;
            }
            let updated = crate::teamwork::engine::cancel_teamwork_run(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                run.id.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "runId": updated.id, "status": updated.status }))
        }
        "retry_task" => {
            let key_or_id = opt_str(args, "taskKey").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'taskKey' for retry_task.")
            })?;
            let tasks = crate::teamwork::list_teamwork_tasks(ctx.db, &run.id)
                .await
                .map_err(AppControlError::action_failed)?;
            let task = tasks
                .into_iter()
                .find(|t| t.task_key.eq_ignore_ascii_case(key_or_id) || t.id == key_or_id)
                .ok_or_else(|| {
                    AppControlError::not_found(format!(
                        "Task '{}' not found in Teamwork run '{}'.",
                        key_or_id, run.id
                    ))
                })?;

            // Optional targetNodeId reassignment before retrying
            if let Some(raw_node) = opt_str(args, "targetNodeId") {
                let resolved_node = if raw_node.eq_ignore_ascii_case("local") {
                    None
                } else {
                    Some(
                        crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node)
                            .await
                            .ok_or_else(|| {
                                AppControlError::not_found(format!(
                                    "Remote worker node '{}' not found or disabled.",
                                    raw_node
                                ))
                            })?,
                    )
                };
                let _ = crate::teamwork::update_teamwork_task(
                    ctx.db,
                    ctx.sink,
                    task.id.clone(),
                    crate::teamwork::UpdateTeamworkTaskPatch {
                        target_node_id: Some(resolved_node),
                        ..Default::default()
                    },
                )
                .await
                .map_err(AppControlError::action_failed)?;
            }

            let feedback = opt_str(args, "feedback").map(String::from);
            let reset_downstream = opt_bool_val(args, "resetDownstream").unwrap_or(false);
            let assigned_role = opt_str(args, "assignedRole").map(String::from);
            let agent_id = match opt_str(args, "agentId") {
                Some(a) => Some(resolve_agent_connection(ctx.db, a).await?.id),
                None => None,
            };
            let config_options = opt_str(args, "model").map(|m| {
                let mut map = HashMap::new();
                map.insert("model".to_string(), m.to_string());
                map
            });

            let retried = crate::teamwork::engine::orchestrator_retry_teamwork_task(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                task.id.clone(),
                feedback,
                reset_downstream,
                assigned_role,
                agent_id,
                config_options,
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;

            Ok(json!({
                "ok": true,
                "runId": run.id,
                "taskKey": retried.task_key,
                "status": retried.status,
                "targetNodeId": retried.target_node_id,
            }))
        }
        "skip_task" => {
            let key_or_id = opt_str(args, "taskKey").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'taskKey' for skip_task.")
            })?;
            let tasks = crate::teamwork::list_teamwork_tasks(ctx.db, &run.id)
                .await
                .map_err(AppControlError::action_failed)?;
            let task = tasks
                .into_iter()
                .find(|t| t.task_key.eq_ignore_ascii_case(key_or_id) || t.id == key_or_id)
                .ok_or_else(|| {
                    AppControlError::not_found(format!(
                        "Task '{}' not found in Teamwork run '{}'.",
                        key_or_id, run.id
                    ))
                })?;
            if let Some(reason) = opt_str(args, "reason") {
                let _ = crate::teamwork::add_teamwork_note(
                    ctx.db,
                    ctx.sink,
                    run.id.clone(),
                    Some(task.id.clone()),
                    "captain".to_string(),
                    "Captain".to_string(),
                    "note".to_string(),
                    format!("Skipped {}: {}", task.task_key, reason),
                )
                .await;
            }
            let skipped = crate::teamwork::engine::skip_teamwork_task(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                task.id.clone(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "runId": run.id,
                "taskKey": skipped.task_key,
                "status": skipped.status,
            }))
        }
        "post_note" => {
            let content = opt_str(args, "content").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'content' for post_note.")
            })?;
            let note = crate::teamwork::add_teamwork_note(
                ctx.db,
                ctx.sink,
                run.id.clone(),
                None,
                "captain".to_string(),
                "Captain".to_string(),
                "note".to_string(),
                content.to_string(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "runId": run.id,
                "noteId": note.id,
            }))
        }
        "update_config" => {
            let max_parallel = args.get("maxParallelWorkers").and_then(|v| v.as_i64());
            let max_retries = args.get("maxRetries").and_then(|v| v.as_i64());
            let auto_merge = opt_bool_val(args, "autoMergeWorktrees");
            let updated = crate::teamwork::engine::update_teamwork_run_config(
                ctx.sink.cloned(),
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                run.id.clone(),
                max_retries,
                max_parallel,
                None,
                auto_merge,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "runId": updated.id,
                "status": updated.status,
            }))
        }
        "steer_orchestrator" => {
            let prompt = opt_str(args, "prompt").ok_or_else(|| {
                AppControlError::invalid_params(
                    "Missing required 'prompt' for steer_orchestrator.",
                )
            })?;
            let db_bg = ctx.db.clone();
            let acp_bg = Arc::clone(&ctx.acp_manager);
            let sink_bg = ctx.sink.cloned();
            let sess_id = run.session_id.clone();
            let prompt_owned = prompt.to_string();
            tokio::spawn(async move {
                let _ = service::send_prompt(
                    sink_bg,
                    &db_bg,
                    &acp_bg,
                    sess_id,
                    prompt_owned,
                    None,
                )
                .await;
            });
            Ok(json!({
                "ok": true,
                "runId": run.id,
                "sessionId": run.session_id,
                "dispatched": true,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported action '{}'.",
            other
        ))),
    }
}

// ---------------------------------------------------------------------------
// Inbox, Automations, Git, Task Queue, Session Org, Quotas, Presets & Sync Tools
// ---------------------------------------------------------------------------

pub async fn handle_get_inbox(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let resolved_project_id = if let Some(pid) = opt_str(args, "projectId") {
        Some(resolve_project(ctx.db, pid).await?.id)
    } else if let Some(pname) = opt_str(args, "projectName") {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Project(p) => Some(p.id),
            ProjectTarget::Standalone => None,
        }
    } else {
        None
    };
    let include_read = opt_bool_val(args, "includeReadNotifications").unwrap_or(false);

    let summary = crate::activity::get_inbox_summary(ctx.db, &ctx.acp_manager)
        .await
        .map_err(AppControlError::action_failed)?;
    let action_items = crate::activity::list_action_needed_items(
        ctx.db,
        &ctx.acp_manager,
        resolved_project_id.as_deref(),
    )
    .await
    .map_err(AppControlError::action_failed)?;
    let notifications = crate::notifications::list_notifications(
        ctx.db,
        crate::notifications::ListNotificationsFilter {
            unread_only: Some(!include_read),
            include_dismissed: Some(false),
            include_snoozed: Some(false),
            project_id: resolved_project_id,
            limit: Some(50),
            ..Default::default()
        },
    )
    .await
    .map_err(AppControlError::action_failed)?;

    Ok(json!({
        "summary": summary,
        "actionNeededItems": action_items,
        "notifications": notifications,
    }))
}

pub async fn handle_manage_inbox(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    match action {
        "snooze" => {
            let sid = opt_str(args, "sessionId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'sessionId' for snooze.")
            })?;
            let until = if let Some(raw) = opt_str(args, "snoozeUntil") {
                chrono::DateTime::parse_from_rfc3339(raw)
                    .map(|dt| dt.with_timezone(&Utc))
                    .map_err(|e| {
                        AppControlError::invalid_params(format!("Invalid snoozeUntil: {}", e))
                    })?
            } else {
                let mins = args
                    .get("snoozeMinutes")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(60);
                Utc::now() + chrono::Duration::minutes(mins)
            };
            let sess = crate::notifications::snooze_session(
                ctx.db,
                &ctx.acp_manager,
                ctx.sink,
                sid,
                until,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "sessionId": sess.id, "snoozedUntil": until.to_rfc3339() }))
        }
        "unsnooze" => {
            let sid = opt_str(args, "sessionId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'sessionId' for unsnooze.")
            })?;
            let sess = crate::notifications::unsnooze_session(
                ctx.db,
                &ctx.acp_manager,
                ctx.sink,
                sid,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "sessionId": sess.id }))
        }
        "mark_notification_read" => {
            let nid = opt_str(args, "notificationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'notificationId'.")
            })?;
            let n = crate::notifications::mark_notification_read(ctx.db, ctx.sink, nid)
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "notification": n }))
        }
        "mark_all_notifications_read" => {
            let pid = opt_str(args, "projectId");
            let count = crate::notifications::mark_all_notifications_read(ctx.db, ctx.sink, pid)
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "updatedCount": count }))
        }
        "dismiss_notification" => {
            let nid = opt_str(args, "notificationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'notificationId'.")
            })?;
            let n = crate::notifications::dismiss_notification(
                ctx.db,
                Some(&ctx.acp_manager),
                ctx.sink,
                nid,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "notification": n }))
        }
        "dismiss_all_notifications" => {
            let pid = opt_str(args, "projectId");
            let count = crate::notifications::dismiss_all_notifications(
                ctx.db,
                Some(&ctx.acp_manager),
                ctx.sink,
                pid,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "dismissedCount": count }))
        }
        "dismiss_action_item" => {
            let item_id = opt_str(args, "itemId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'itemId' for dismiss_action_item.")
            })?;
            let dismissed = crate::activity::dismiss_inbox_action_item(
                ctx.db,
                Some(&ctx.acp_manager),
                ctx.sink,
                item_id,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "itemId": item_id,
                "dismissedActionItemIds": dismissed,
            }))
        }
        "restore_action_item" => {
            let item_id = opt_str(args, "itemId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'itemId' for restore_action_item.")
            })?;
            let dismissed = crate::activity::restore_inbox_action_item(
                ctx.db,
                Some(&ctx.acp_manager),
                ctx.sink,
                item_id,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "itemId": item_id,
                "dismissedActionItemIds": dismissed,
            }))
        }
        "clear_dismissed_action_items" => {
            let cleared = crate::activity::clear_dismissed_inbox_action_items(
                ctx.db,
                Some(&ctx.acp_manager),
                ctx.sink,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "clearedCount": cleared,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported inbox action '{}'.",
            other
        ))),
    }
}

pub async fn handle_list_automations(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let resolved_project_id = if let Some(pid) = opt_str(args, "projectId") {
        Some(resolve_project(ctx.db, pid).await?.id)
    } else if let Some(pname) = opt_str(args, "projectName") {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Project(p) => Some(p.id),
            ProjectTarget::Standalone => None,
        }
    } else {
        None
    };

    let automations = crate::automations::list_automations(ctx.db, resolved_project_id)
        .await
        .map_err(AppControlError::action_failed)?;

    let runs = if let Some(aid) = opt_str(args, "automationId") {
        let limit = args.get("runsLimit").and_then(|v| v.as_i64()).or(Some(10));
        Some(
            crate::automations::list_automation_runs(ctx.db, aid, limit)
                .await
                .map_err(AppControlError::action_failed)?,
        )
    } else {
        None
    };

    Ok(json!({
        "automations": automations,
        "runs": runs,
    }))
}

fn automation_config_options_json(
    args: &Map<String, Value>,
) -> Result<Option<String>, AppControlError> {
    let Some(raw) = args.get("configOptions") else {
        return Ok(None);
    };
    let opts = raw.as_object().ok_or_else(|| {
        AppControlError::invalid_params("'configOptions' must be an object of string values.")
    })?;
    let mut out = serde_json::Map::new();
    for (key, value) in opts {
        let trimmed_key = key.trim();
        let trimmed_val = value
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppControlError::invalid_params(
                    "'configOptions' keys and values must be non-empty strings.",
                )
            })?;
        if trimmed_key.is_empty() {
            return Err(AppControlError::invalid_params(
                "'configOptions' keys and values must be non-empty strings.",
            ));
        }
        if trimmed_key == "queuedTaskExecutionMode" {
            match trimmed_val {
                "prompt" | "teamwork" => {}
                other => {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid queuedTaskExecutionMode '{}'. Expected 'prompt' or 'teamwork'.",
                        other
                    )));
                }
            }
        }
        out.insert(
            trimmed_key.to_string(),
            Value::String(trimmed_val.to_string()),
        );
    }
    Ok(Some(Value::Object(out).to_string()))
}

pub async fn handle_manage_automation(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    match action {
        "create" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'name'."))?
                .to_string();
            let prompt = opt_str(args, "prompt")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'prompt'."))?
                .to_string();
            let project_id = if let Some(pid) = opt_str(args, "projectId") {
                Some(resolve_project(ctx.db, pid).await?.id)
            } else if let Some(pname) = opt_str(args, "projectName") {
                match resolve_project_or_standalone(ctx.db, pname).await? {
                    ProjectTarget::Project(p) => Some(p.id),
                    ProjectTarget::Standalone => None,
                }
            } else {
                None
            };
            let agent_id = if let Some(aid) = opt_str(args, "agentId") {
                Some(resolve_agent_connection(ctx.db, aid).await?.id)
            } else if let Some(aname) = opt_str(args, "agentName") {
                Some(resolve_agent_connection(ctx.db, aname).await?.id)
            } else {
                None
            };
            let target_node_id = match opt_str(args, "targetNodeId") {
                Some(raw) if !raw.eq_ignore_ascii_case("local") => {
                    crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw).await
                }
                _ => None,
            };
            let permission_policy = match opt_str(args, "permissionPolicy") {
                Some(raw) => {
                    let trimmed = raw.trim();
                    match trimmed {
                        "allow-all" | "read-only" | "deny-all" => trimmed.to_string(),
                        other => {
                            return Err(AppControlError::invalid_params(format!(
                                "Invalid permissionPolicy '{}'. Expected one of: allow-all, read-only, deny-all.",
                                other
                            )));
                        }
                    }
                }
                None => "read-only".to_string(),
            };
            let config_options_json = automation_config_options_json(args)?;
            let input = crate::automations::CreateAutomationInput {
                name,
                description: opt_str(args, "description").unwrap_or("").to_string(),
                project_id,
                working_dir: None,
                execution_mode: opt_str(args, "executionMode")
                    .unwrap_or("prompt")
                    .to_string(),
                agent_connection_id: agent_id,
                config_options_json: config_options_json
                    .unwrap_or_else(|| "{}".to_string()),
                team_preset_id: opt_str(args, "teamPresetId").map(String::from),
                prompt_template: prompt,
                cron_expression: opt_str(args, "cronExpression")
                    .unwrap_or("0 9 * * *")
                    .to_string(),
                timezone: opt_str(args, "timezone").unwrap_or("UTC").to_string(),
                enabled: opt_bool_val(args, "enabled").unwrap_or(true),
                target_node_id,
                use_worktree: opt_bool_val(args, "useWorktree").unwrap_or(false),
                permission_policy,
                notify_on_completion: true,
                notify_on_failure: true,
                trigger_type: "schedule".to_string(),
                webhook_provider: "generic".to_string(),
                webhook_secret: None,
                event_filter_json: "{}".to_string(),
                rate_limit_per_minute: None,
                // app_manage_automation is an agent/MCP tool path.
                render_markdown: true,
            };
            let created = crate::automations::create_automation(ctx.db, input)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "automations");
            Ok(json!({ "ok": true, "automation": created }))
        }
        "update" => {
            let aid = opt_str(args, "automationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'automationId'.")
            })?;
            let target_node_patch = match opt_str(args, "targetNodeId") {
                Some(raw) if raw.eq_ignore_ascii_case("local") => Some(None),
                Some(raw) => Some(crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw).await),
                None => None,
            };
            let permission_policy = match opt_str(args, "permissionPolicy") {
                Some(raw) => {
                    let trimmed = raw.trim();
                    match trimmed {
                        "allow-all" | "read-only" | "deny-all" => Some(trimmed.to_string()),
                        other => {
                            return Err(AppControlError::invalid_params(format!(
                                "Invalid permissionPolicy '{}'. Expected one of: allow-all, read-only, deny-all.",
                                other
                            )));
                        }
                    }
                }
                None => None,
            };
            let prompt_patch = opt_str(args, "prompt").map(String::from);
            let prompt_render_markdown = if prompt_patch.is_some() {
                Some(true)
            } else {
                None
            };
            let config_options_json = automation_config_options_json(args)?;
            let patch = crate::automations::UpdateAutomationInput {
                name: opt_str(args, "name").map(String::from),
                description: opt_str(args, "description").map(String::from),
                execution_mode: opt_str(args, "executionMode").map(String::from),
                prompt_template: prompt_patch,
                render_markdown: prompt_render_markdown,
                config_options_json,
                cron_expression: opt_str(args, "cronExpression").map(String::from),
                timezone: opt_str(args, "timezone").map(String::from),
                enabled: opt_bool_val(args, "enabled"),
                target_node_id: target_node_patch,
                use_worktree: opt_bool_val(args, "useWorktree"),
                permission_policy,
                ..Default::default()
            };
            let updated = crate::automations::update_automation(ctx.db, aid, patch)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "automations");
            Ok(json!({ "ok": true, "automation": updated }))
        }
        "toggle" => {
            let aid = opt_str(args, "automationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'automationId'.")
            })?;
            let enabled = opt_bool_val(args, "enabled").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'enabled' boolean.")
            })?;
            let updated = crate::automations::toggle_automation_enabled(ctx.db, aid, enabled)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "automations");
            Ok(json!({ "ok": true, "automation": updated }))
        }
        "delete" => {
            let aid = opt_str(args, "automationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'automationId'.")
            })?;
            crate::automations::delete_automation(ctx.db, aid)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "automations");
            Ok(json!({ "ok": true, "deletedId": aid }))
        }
        "trigger_now" => {
            let aid = opt_str(args, "automationId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'automationId'.")
            })?;
            let run = crate::automations::trigger_automation_now(
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                ctx.sink.cloned(),
                aid,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "run": run }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported automation action '{}'.",
            other
        ))),
    }
}

pub async fn handle_get_session_git(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let sid = opt_str(args, "sessionId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
    let include_diff = opt_bool_val(args, "includeDiff").unwrap_or(true);
    let include_branches = opt_bool_val(args, "includeBranches").unwrap_or(false);

    let session = service::get_session(ctx.db, sid.to_string())
        .await
        .map_err(|e| AppControlError::not_found(format!("Session not found: {}", e)))?;
    let branch = service::get_session_git_branch_with_manager(
        ctx.db,
        &ctx.acp_manager,
        sid.to_string(),
    )
    .await
    .ok()
    .flatten();
    let diff = if include_diff {
        Some(
            service::get_session_git_diff(ctx.db, &ctx.acp_manager, sid.to_string())
                .await
                .map_err(AppControlError::action_failed)?,
        )
    } else {
        None
    };
    let branches = if include_branches {
        if let Some(ref pid) = session.project_id {
            service::get_project_git_branches(ctx.db, pid.clone()).await.ok()
        } else {
            None
        }
    } else {
        None
    };

    Ok(json!({
        "sessionId": session.id,
        "branch": branch,
        "worktreePath": session.worktree_path,
        "worktreeBranch": session.worktree_branch,
        "diff": diff,
        "projectBranches": branches,
    }))
}

pub async fn handle_manage_session_git(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    match action {
        "commit" => {
            let sid = opt_str(args, "sessionId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'sessionId' for commit.")
            })?;
            let message = opt_str(args, "message").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'message' for commit.")
            })?;
            let out = service::commit_session_changes_with_manager(
                ctx.db,
                &ctx.acp_manager,
                sid.to_string(),
                message.to_string(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "output": out }))
        }
        "push" => {
            let sid = opt_str(args, "sessionId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'sessionId' for push.")
            })?;
            let branch = opt_str(args, "branch").map(String::from);
            let out = service::push_session_git_branch(ctx.db, sid.to_string(), branch)
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "output": out }))
        }
        "remove_worktree" => {
            let sid = opt_str(args, "sessionId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'sessionId' for remove_worktree.")
            })?;
            let sess = service::remove_session_worktree(
                ctx.sink,
                ctx.db,
                &ctx.acp_manager,
                sid.to_string(),
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({ "ok": true, "sessionId": sess.id }))
        }
        "merge_teamwork_worktree" => {
            let tid = opt_str(args, "taskId").ok_or_else(|| {
                AppControlError::invalid_params(
                    "Missing required 'taskId' for merge_teamwork_worktree.",
                )
            })?;
            let task = crate::teamwork::engine::merge_teamwork_task_worktree_with_acp(
                ctx.sink,
                ctx.db,
                &ctx.acp_manager,
                tid.to_string(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "ok": true,
                "taskId": task.id,
                "taskKey": task.task_key,
                "worktreeMerged": task.worktree_merged,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported git action '{}'.",
            other
        ))),
    }
}

pub async fn handle_manage_task_queue(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    match action {
        "approve" => {
            let tid = opt_str(args, "taskId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'taskId' for approve.")
            })?;
            let merge = opt_bool_val(args, "mergeWorktree").unwrap_or(true);
            let task = crate::task_queue::approve_queued_task(ctx.db, ctx.sink, tid, merge)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "task_queue");
            Ok(json!({ "ok": true, "task": task }))
        }
        "retry" => {
            let tid = opt_str(args, "taskId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'taskId' for retry.")
            })?;
            let task = crate::task_queue::retry_queued_task(ctx.db, ctx.sink, tid)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "task_queue");
            Ok(json!({ "ok": true, "task": task }))
        }
        "pause_all" => {
            let paused = crate::task_queue::set_global_task_queue_paused(ctx.db, true)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "task_queue");
            Ok(json!({ "ok": true, "paused": paused }))
        }
        "resume_all" => {
            let paused = crate::task_queue::set_global_task_queue_paused(ctx.db, false)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "task_queue");
            Ok(json!({ "ok": true, "paused": paused }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported task queue action '{}'.",
            other
        ))),
    }
}

pub async fn handle_search_sessions(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let query_text = opt_str(args, "query")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'query'."))?
        .to_string();
    let limit = args.get("limit").and_then(|v| v.as_u64()).map(|n| n as u32);
    let include_tags = opt_bool_val(args, "includeTags").unwrap_or(true);

    let hits = service::search_sessions(ctx.db, query_text, limit)
        .await
        .map_err(AppControlError::action_failed)?;
    let tags = if include_tags {
        Some(
            service::list_tags(ctx.db)
                .await
                .map_err(AppControlError::action_failed)?,
        )
    } else {
        None
    };

    Ok(json!({
        "hits": hits,
        "tags": tags,
    }))
}

pub async fn handle_manage_session(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    let sid = opt_str(args, "sessionId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;

    match action {
        "fork" => {
            let up_to = opt_str(args, "upToMessageId").map(String::from);
            let res = service::fork_session(ctx.db, &ctx.acp_manager, sid.to_string(), up_to, None)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({ "ok": true, "forkedSession": res.session }))
        }
        "pin" | "unpin" => {
            let pinned = crate::ui_preferences::get_pinned_sessions(ctx.db).await;
            let already_pinned = pinned.iter().any(|id| id == sid);
            let want_pinned = action == "pin";
            let next_pinned = if already_pinned != want_pinned {
                service::toggle_pin_session(ctx.db, sid.to_string(), ctx.sink)
                    .await
                    .map_err(AppControlError::action_failed)?
            } else {
                pinned
            };
            Ok(json!({ "ok": true, "sessionId": sid, "pinned": want_pinned, "pinnedCount": next_pinned.len() }))
        }
        "add_tag" => {
            let tag_name = opt_str(args, "tagName").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'tagName' for add_tag.")
            })?;
            let existing_tags = service::list_tags(ctx.db)
                .await
                .map_err(AppControlError::action_failed)?;
            let tag = match existing_tags
                .into_iter()
                .find(|t| t.name.eq_ignore_ascii_case(tag_name))
            {
                Some(t) => t,
                None => {
                    let color = opt_str(args, "tagColor").unwrap_or("#6366f1").to_string();
                    service::create_tag(ctx.db, tag_name.to_string(), color)
                        .await
                        .map_err(AppControlError::action_failed)?
                }
            };
            let tags = service::add_tag_to_session(ctx.db, sid.to_string(), tag.id)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({ "ok": true, "sessionId": sid, "tags": tags }))
        }
        "remove_tag" => {
            let tag_name = opt_str(args, "tagName").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'tagName' for remove_tag.")
            })?;
            let existing_tags = service::list_tags(ctx.db)
                .await
                .map_err(AppControlError::action_failed)?;
            let tag = existing_tags
                .into_iter()
                .find(|t| t.name.eq_ignore_ascii_case(tag_name) || t.id == tag_name)
                .ok_or_else(|| {
                    AppControlError::not_found(format!("Tag '{}' not found.", tag_name))
                })?;
            let tags = service::remove_tag_from_session(ctx.db, sid.to_string(), tag.id)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({ "ok": true, "sessionId": sid, "tags": tags }))
        }
        "handoff_worker" => {
            let raw_node = opt_str(args, "workerNodeId")
                .or_else(|| opt_str(args, "workerNodeName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Missing required 'workerNodeId' (or 'local') for handoff_worker.",
                    )
                })?;
            let target_node_id = if raw_node.eq_ignore_ascii_case("local") {
                None
            } else {
                Some(
                    crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node)
                        .await
                        .ok_or_else(|| {
                            AppControlError::not_found(format!(
                                "Remote worker node '{}' not found or disabled.",
                                raw_node
                            ))
                        })?,
                )
            };
            let updated = service::handoff_session_worker(
                ctx.db,
                &ctx.acp_manager,
                crate::worker::HandoffSessionWorkerInput {
                    session_id: sid.to_string(),
                    target_worker_node_id: target_node_id,
                    remote_working_dir: None,
                    remote_sync_mode: None,
                    agent_connection_id: None,
                    context_mode: None,
                    save_project_mapping: Some(false),
                },
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({
                "ok": true,
                "sessionId": updated.id,
                "workerNodeId": updated.worker_node_id,
            }))
        }
        "compact" => {
            let session = resolve_session(ctx.db, sid, opt_str(args, "projectName")).await?;
            ensure_captain_child_target(ctx, &session, "app_manage_session").await?;
            if let Some(worker_info) = describe_worker_node(ctx, &session).await {
                return Err(AppControlError::action_failed(format!(
                    "Action 'compact' is only supported for local sessions. Session '{}' is bound to remote worker {}.",
                    session.title, worker_info
                )));
            }
            if session
                .agent_connection_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            {
                return Err(AppControlError::action_failed(
                    "Session has no local agent connection to compact through.",
                ));
            }
            let mut commands = session_commands_for_compact(ctx, &session).await;
            if commands.is_empty() {
                service::connect_acp_session(
                    ctx.sink.cloned(),
                    ctx.db,
                    &ctx.acp_manager,
                    session.id.clone(),
                )
                .await
                .map_err(|e| {
                    AppControlError::action_failed(format!(
                        "Failed to inspect agent /compact support: {}",
                        e
                    ))
                })?;
                commands = session_commands_for_compact(ctx, &session).await;
            }
            let supports_compact = commands
                .iter()
                .any(|c| c.name.trim_start_matches('/').eq_ignore_ascii_case("compact"));
            if !supports_compact {
                return Err(AppControlError::action_failed(
                    "Agent connection does not advertise /compact support.",
                ));
            }
            service::send_prompt(
                ctx.sink.cloned(),
                ctx.db,
                &ctx.acp_manager,
                session.id.clone(),
                "/compact".to_string(),
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "sessions");
            let updated_session = service::get_session(ctx.db, session.id.clone())
                .await
                .unwrap_or(session);
            let project_names = project_name_map(ctx.db).await?;
            let context_percent = session_context_percent(ctx.db, &updated_session.id).await;
            Ok(json!({
                "ok": true,
                "action": "compact",
                "sessionId": updated_session.id,
                "compacted": true,
                "awaited": true,
                "session": serialize_session_summary(&updated_session, &project_names, false, 0),
                "contextPercent": context_percent,
            }))
        }
        "switch_agent" => {
            let raw_agent = opt_str(args, "agentConnectionId")
                .or_else(|| opt_str(args, "agentName"))
                .ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Action 'switch_agent' requires 'agentConnectionId' or 'agentName'.",
                    )
                })?;
            let session = resolve_session(ctx.db, sid, opt_str(args, "projectName")).await?;
            ensure_captain_child_target(ctx, &session, "app_manage_session").await?;
            if let Some(worker_info) = describe_worker_node(ctx, &session).await {
                return Err(AppControlError::invalid_params(format!(
                    "Action 'switch_agent' is only supported for local sessions. Session '{}' is bound to remote worker {}.",
                    session.title, worker_info
                )));
            }
            let target_agent = resolve_agent_connection(ctx.db, raw_agent).await?;
            if session.agent_connection_id.as_deref() == Some(target_agent.id.as_str()) {
                return Err(AppControlError::invalid_params(format!(
                    "Session '{}' is already using agent '{}'.",
                    session.id, target_agent.name
                )));
            }
            let transfer_mode = match opt_str(args, "contextMode") {
                Some(raw) => ContextTransferMode::from_str_opt(raw).ok_or_else(|| {
                    AppControlError::invalid_params(format!(
                        "Invalid 'contextMode' '{}'. Expected recent, full, compacted, or fresh.",
                        raw
                    ))
                })?,
                None => ContextTransferMode::Recent,
            };
            let res = service::switch_session_context(
                ctx.sink.cloned(),
                ctx.db,
                &ctx.acp_manager,
                session.id.clone(),
                Some(target_agent.id.clone()),
                None,
                None,
                transfer_mode,
                None,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let project_names = project_name_map(ctx.db).await?;
            let is_running = ctx
                .acp_manager
                .active_turns
                .lock()
                .ok()
                .map(|m| m.contains_key(&res.session.id))
                .unwrap_or(false);
            emit_app_control_changed(ctx.sink, "sessions");
            Ok(json!({
                "ok": true,
                "action": "switch_agent",
                "session": serialize_session_summary(&res.session, &project_names, is_running, 0),
                "agentConnectionId": target_agent.id,
                "agentName": target_agent.name,
                "configOptions": res.config_options,
                "resolvedModel": res.session.resolved_model,
                "resolvedMode": res.session.resolved_mode,
                "contextMode": res.session.pending_context_mode,
                "worktreeBranch": res.session.worktree_branch,
                "worktreePath": res.session.worktree_path,
                "handoffMessageId": res.handoff_message.id,
                "usedNativeCompact": res.used_native_compact,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported session action '{}'.",
            other
        ))),
    }
}

pub async fn handle_get_usage_and_quotas(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let timeframe = opt_str(args, "timeframe").unwrap_or("7d").to_string();
    let include_quotas = opt_bool_val(args, "includeQuotas").unwrap_or(true);
    let force_refresh = opt_bool_val(args, "forceRefreshQuotas").unwrap_or(false);

    let usage = service::get_usage_report(ctx.db, timeframe)
        .await
        .map_err(AppControlError::action_failed)?;
    let quotas = if include_quotas {
        service::get_provider_quotas(&ctx.acp_manager, force_refresh, None)
            .await
            .ok()
    } else {
        None
    };

    Ok(json!({
        "usage": usage,
        "quotas": quotas,
    }))
}

async fn resolve_optional_workflow_project_id(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Option<String>, AppControlError> {
    if let Some(pid) = opt_str(args, "projectId") {
        Ok(Some(resolve_project(ctx.db, pid).await?.id))
    } else if let Some(pname) = opt_str(args, "projectName") {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Project(p) => Ok(Some(p.id)),
            ProjectTarget::Standalone => Ok(None),
        }
    } else {
        Ok(None)
    }
}

fn parse_optional_workflow_format(
    args: &Map<String, Value>,
) -> Result<Option<crate::workflows::WorkflowFormat>, AppControlError> {
    let Some(raw) = opt_str(args, "format") else {
        return Ok(None);
    };
    let parsed: crate::workflows::WorkflowFormat =
        serde_json::from_value(Value::String(raw.to_string())).map_err(|e| {
            AppControlError::invalid_params(format!("Invalid workflow format '{}': {}", raw, e))
        })?;
    Ok(Some(parsed))
}

fn parse_optional_workflow_target_scope(
    args: &Map<String, Value>,
) -> Result<Option<crate::workflows::WorkflowTargetScope>, AppControlError> {
    let Some(raw) = opt_str(args, "targetScope") else {
        return Ok(None);
    };
    serde_json::from_value(Value::String(raw.to_string()))
        .map(Some)
        .map_err(|e| {
            AppControlError::invalid_params(format!("Invalid targetScope '{}': {}", raw, e))
        })
}

fn parse_required_workflow_target_scope(
    args: &Map<String, Value>,
) -> Result<crate::workflows::WorkflowTargetScope, AppControlError> {
    let raw = opt_str(args, "targetScope")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'targetScope'."))?;
    serde_json::from_value(Value::String(raw.to_string())).map_err(|e| {
        AppControlError::invalid_params(format!("Invalid targetScope '{}': {}", raw, e))
    })
}

pub async fn handle_list_workflows(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let all_projects = args
        .get("allProjects")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let project_id = if all_projects {
        if opt_str(args, "projectId").is_some() || opt_str(args, "projectName").is_some() {
            return Err(AppControlError::invalid_params(
                "projectId cannot be combined with allProjects",
            ));
        }
        None
    } else {
        resolve_optional_workflow_project_id(ctx, args).await?
    };
    let mut workflows = if all_projects {
        crate::workflows::list_all_workflows(ctx.db)
            .await
            .map_err(AppControlError::action_failed)?
    } else {
        crate::workflows::list_workflows(ctx.db, project_id.as_deref())
            .await
            .map_err(AppControlError::action_failed)?
    };

    if let Some(sk) = opt_str(args, "sourceKind") {
        workflows.retain(|w| w.source_kind.as_str() == sk);
    }
    if let Some(cat) = opt_str(args, "category") {
        let cat_lower = cat.to_ascii_lowercase();
        workflows.retain(|w| w.category.to_ascii_lowercase() == cat_lower);
    }
    if let Some(q) = opt_str(args, "query") {
        let ql = q.to_ascii_lowercase();
        workflows.retain(|w| {
            w.slug.to_ascii_lowercase().contains(&ql)
                || w.name.to_ascii_lowercase().contains(&ql)
                || w.description.to_ascii_lowercase().contains(&ql)
                || w.workflow_id.to_ascii_lowercase().contains(&ql)
        });
    }
    if args.get("includeShadowed").and_then(|v| v.as_bool()) == Some(false) {
        workflows.retain(|w| w.shadowed_by.is_none());
    }

    let count = workflows.len();
    Ok(json!({
        "workflows": workflows,
        "count": count,
    }))
}

pub async fn handle_get_workflow(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let workflow_id = opt_str(args, "workflowId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?;
    let project_id = resolve_optional_workflow_project_id(ctx, args).await?;
    let workflow = crate::workflows::get_workflow(ctx.db, workflow_id, project_id.as_deref())
        .await
        .map_err(AppControlError::action_failed)?;
    Ok(json!({ "workflow": workflow }))
}

pub async fn handle_validate_workflow(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let raw_content = args
        .get("rawContent")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'rawContent'."))?;
    let format = parse_optional_workflow_format(args)?;
    let project_id = resolve_optional_workflow_project_id(ctx, args).await?;
    let target_scope = parse_optional_workflow_target_scope(args)?;
    let result = crate::workflows::validate_workflow_with_db_scoped(
        ctx.db,
        raw_content,
        format,
        project_id.as_deref(),
        target_scope,
        None,
    )
    .await;
    serde_json::to_value(result).map_err(|e| AppControlError::internal(e.to_string()))
}

pub async fn handle_manage_workflow(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    let project_id = resolve_optional_workflow_project_id(ctx, args).await?;

    match action {
        "save" => {
            let target_scope = parse_required_workflow_target_scope(args)?;
            let raw_content = args
                .get("rawContent")
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'rawContent'."))?
                .to_string();
            let format = parse_optional_workflow_format(args)?;
            let input = crate::workflows::SaveWorkflowInput {
                target_scope,
                project_id,
                slug: opt_str(args, "slug").map(str::to_string),
                workflow_id: opt_str(args, "workflowId").map(str::to_string),
                format,
                raw_content,
            };
            let saved = crate::workflows::save_workflow(ctx.db, input)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "save",
                "workflow": saved,
            }))
        }
        "delete" => {
            let workflow_id = opt_str(args, "workflowId")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?;
            crate::workflows::delete_workflow(ctx.db, workflow_id, project_id.as_deref())
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "delete",
                "workflowId": workflow_id,
                "deleted": true,
            }))
        }
        "fork" => {
            let source_workflow_id = opt_str(args, "sourceWorkflowId")
                .ok_or_else(|| {
                    AppControlError::invalid_params("Missing required 'sourceWorkflowId'.")
                })?
                .to_string();
            let target_scope = parse_required_workflow_target_scope(args)?;
            let input = crate::workflows::ForkWorkflowInput {
                source_workflow_id,
                target_scope,
                slug: opt_str(args, "slug").map(str::to_string),
                project_id,
            };
            let forked = crate::workflows::fork_workflow(ctx.db, input)
                .await
                .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "fork",
                "workflow": forked,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported action '{}'. Expected 'save', 'delete', or 'fork'.",
            other
        ))),
    }
}

fn raw_explicit_run_config_options(
    model_arg: Option<&str>,
    mode_arg: Option<&str>,
    reasoning_arg: Option<&str>,
    extra: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut opts: BTreeMap<String, String> = extra
        .iter()
        .filter_map(|(k, v)| {
            let key = k.trim();
            let value = v.trim();
            (!key.is_empty() && !value.is_empty()).then(|| (key.to_string(), value.to_string()))
        })
        .collect();
    if let Some(model) = model_arg.map(str::trim).filter(|s| !s.is_empty()) {
        opts.insert("model".to_string(), model.to_string());
    }
    if let Some(mode) = mode_arg.map(str::trim).filter(|s| !s.is_empty()) {
        opts.insert("mode".to_string(), mode.to_string());
    }
    if let Some(reasoning) = reasoning_arg.map(str::trim).filter(|s| !s.is_empty()) {
        opts.insert("thought_level".to_string(), reasoning.to_string());
    }
    opts
}

/// Resolves an explicit launch-time agent ref through the shared workflow binding
/// resolver so the session agent and the workflow RunDefaults layer agree. Returns
/// `None` when the ref does not resolve (the workflow compile then reports the
/// structured `BINDING_UNRESOLVED` failure, or fallback skips the layer).
async fn resolve_explicit_workflow_agent_local(
    db: &Db,
    project_id: Option<&str>,
    raw_ref: &str,
) -> Option<String> {
    let project_default = match project_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => service::get_project(db, pid.to_string())
            .await
            .ok()
            .and_then(|project| project.default_agent_connection_id),
        None => None,
    };
    let agent_ctx = crate::workflows::AgentResolutionContext::load(
        db,
        project_default.as_deref(),
        None,
    )
    .await
    .ok()?;
    match crate::workflows::resolve_agent_ref_fields(Some(raw_ref), None, None, &agent_ctx) {
        Ok(Some(resolved)) => Some(resolved.agent.id),
        _ => None,
    }
}

fn workflow_launch_error_to_app_control(
    err: crate::workflows::WorkflowLaunchError,
) -> AppControlError {
    if err.is_binding_unresolved() {
        let mut app_err = AppControlError::from_code(err.code, err.message);
        if let Ok(details) = serde_json::to_value(&err.details) {
            app_err = app_err.with_details(details);
        }
        app_err
    } else {
        AppControlError::action_failed(err.message)
    }
}

/// Best-effort, idempotent rollback for a session auto-created by
/// `handle_start_workflow` when the workflow launch fails before returning.
/// Only ever called with the fresh session id created by this invocation;
/// caller-supplied sessions are never rolled back here.
async fn rollback_created_workflow_session(
    ctx: &WorkspaceContext<'_>,
    created_session_id: &str,
) {
    if let Err(err) = service::delete_session(
        ctx.db,
        &ctx.acp_manager,
        created_session_id.to_string(),
    )
    .await
    {
        eprintln!(
            "[helix] Warning: failed to roll back workflow session '{}' after launch failure: {}",
            created_session_id, err
        );
    }
}

/// Deferred AI refinement for an auto-created workflow session whose
/// deterministic title fell back to `Workflow: {name}`.
struct PendingWorkflowTitleRefinement {
    session_id: String,
    fallback_title: String,
    workflow_name: String,
    workflow_description: Option<String>,
    project_name: Option<String>,
    inputs: BTreeMap<String, crate::workflows::WorkflowInputSpec>,
    values: BTreeMap<String, Value>,
    agent_connection_id: Option<String>,
    working_dir: Option<String>,
}

pub async fn handle_start_workflow(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let workflow_id = opt_str(args, "workflowId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?
        .to_string();

    let mut inputs: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(raw_inputs) = args.get("inputs").and_then(|v| v.as_object()) {
        for (k, v) in raw_inputs {
            inputs.insert(k.clone(), v.clone());
        }
    }

    let existing_session_id = opt_str(args, "sessionId");
    let project_id_arg = opt_str(args, "projectId");
    let project_name_arg = opt_str(args, "projectName");
    let preset_id = opt_str(args, "presetId").map(String::from);
    let worker_node_ref = opt_str(args, "workerNodeId").or_else(|| opt_str(args, "workerNodeName"));
    let goal_override = opt_str(args, "goalOverride").map(String::from);
    let agent_id_arg = opt_str(args, "agentConnectionId").or_else(|| opt_str(args, "agentId"));
    let agent_name_arg = opt_str(args, "agentName");
    let explicit_agent_ref: Option<String> = agent_id_arg
        .or(agent_name_arg)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let model_arg = opt_str(args, "model");
    let mode_arg = opt_str(args, "mode");
    let thought_level_arg = opt_str(args, "thoughtLevel");
    let effort_level_arg = opt_str(args, "effortLevel");
    if let (Some(thought), Some(effort)) = (thought_level_arg, effort_level_arg) {
        if !thought.eq_ignore_ascii_case(effort) {
            return Err(AppControlError::invalid_params(
                "'thoughtLevel' and 'effortLevel' cannot be set to different values.",
            ));
        }
    }
    let reasoning_arg = thought_level_arg.or(effort_level_arg);
    let title_arg = opt_str(args, "title");
    let parent_session_id_arg = opt_str(args, "parentSessionId");
    let focus = opt_bool_val(args, "focus").unwrap_or(false);

    let mut extra_config_options: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw_opts) = args.get("configOptions").and_then(|v| v.as_object()) {
        for (k, v) in raw_opts {
            if let Some(s) = v.as_str() {
                let ck = k.trim();
                let cv = s.trim();
                if !ck.is_empty() && !cv.is_empty() {
                    extra_config_options.insert(ck.to_string(), cv.to_string());
                }
            }
        }
    }

    let calling_session: Option<Session> = match ctx
        .calling_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(cid) => service::get_session(ctx.db, cid.to_string()).await.ok(),
        None => None,
    };
    let caller_is_captain = calling_session
        .as_ref()
        .map(|s| {
            s.session_kind
                .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN)
        })
        .unwrap_or(false);

    let (worker_node_override, create_worker_opts) = if let Some(raw_node) = worker_node_ref {
        if raw_node.eq_ignore_ascii_case("local") {
            (Some("local".to_string()), None)
        } else {
            let resolved_node_id =
                crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw_node)
                    .await
                    .ok_or_else(|| {
                        AppControlError::not_found(format!(
                            "Remote worker node '{}' not found or disabled.",
                            raw_node
                        ))
                    })?;
            let opts = crate::worker::CreateSessionWorkerOptions {
                worker_node_id: Some(resolved_node_id.clone()),
                remote_working_dir: None,
                remote_sync_mode: None,
                save_project_mapping: Some(false),
            };
            (Some(resolved_node_id), Some(opts))
        }
    } else {
        (None, None)
    };

    let mut created_session_id: Option<String> = None;
    let mut pending_title_refinement: Option<PendingWorkflowTitleRefinement> = None;
    let mut pending_captain_child_announcement: Option<(String, Option<String>)> = None;
    let (
        session,
        effective_project_id,
        run_agent_connection_id,
        explicit_run_config_options,
    ) = if let Some(sid) = existing_session_id {
        let existing = service::get_session(ctx.db, sid.to_string())
            .await
            .map_err(|e| AppControlError::not_found(format!("Session not found: {}", e)))?;

        let explicit_project_id = if project_id_arg.is_some() || project_name_arg.is_some() {
            resolve_optional_workflow_project_id(ctx, args).await?
        } else {
            existing.project_id.clone()
        };

        let is_remote = worker_node_override
            .as_deref()
            .map(|w| !w.eq_ignore_ascii_case("local"))
            .unwrap_or_else(|| {
                existing
                    .worker_node_id
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|w| !w.is_empty())
            });

        // Only explicit tool args form RunDefaults. The declared agent ref is passed
        // through raw so the shared workflow resolver handles it (exact id -> normalized
        // name -> structured BINDING_UNRESOLVED); the local lookup below only picks the
        // catalog used to canonicalize explicit model/mode/reasoning values.
        let explicit_agent_resolved_local = match explicit_agent_ref.as_deref() {
            Some(raw) if !is_remote => {
                resolve_explicit_workflow_agent_local(
                    ctx.db,
                    explicit_project_id.as_deref(),
                    raw,
                )
                .await
            }
            _ => None,
        };

        let has_explicit_config = model_arg.is_some()
            || mode_arg.is_some()
            || reasoning_arg.is_some()
            || !extra_config_options.is_empty();
        let opts: BTreeMap<String, String> = if !has_explicit_config {
            BTreeMap::new()
        } else if is_remote {
            raw_explicit_run_config_options(
                model_arg,
                mode_arg,
                reasoning_arg,
                &extra_config_options,
            )
        } else {
            let existing_project = match explicit_project_id.as_deref() {
                Some(pid) => resolve_project(ctx.db, pid).await.ok(),
                None => None,
            };
            let target_agent_for_cfg = explicit_agent_resolved_local
                .as_deref()
                .or(existing.agent_connection_id.as_deref());
            let has_target_agent = target_agent_for_cfg.is_some()
                || existing_project
                    .as_ref()
                    .and_then(|p| p.default_agent_connection_id.as_ref())
                    .is_some();
            if has_target_agent {
                match resolve_child_spawn_agent_and_config(
                    ctx,
                    false,
                    None,
                    existing_project.as_ref(),
                    None,
                    target_agent_for_cfg,
                    None,
                    model_arg,
                    mode_arg,
                    reasoning_arg,
                    &extra_config_options,
                )
                .await
                {
                    Ok(resolved_cfg) => resolved_cfg.config_overrides.into_iter().collect(),
                    Err(_) => raw_explicit_run_config_options(
                        model_arg,
                        mode_arg,
                        reasoning_arg,
                        &extra_config_options,
                    ),
                }
            } else {
                raw_explicit_run_config_options(
                    model_arg,
                    mode_arg,
                    reasoning_arg,
                    &extra_config_options,
                )
            }
        };

        (
            existing,
            explicit_project_id,
            explicit_agent_ref.clone(),
            opts,
        )
    } else {
            let resolved_project: Option<Project> = if let Some(pid) = project_id_arg {
                Some(resolve_project(ctx.db, pid).await?)
            } else if let Some(pname) = project_name_arg {
                match resolve_project_or_standalone(ctx.db, pname).await? {
                    ProjectTarget::Standalone => None,
                    ProjectTarget::Project(p) => Some(p),
                }
            } else if caller_is_captain {
                if let Some(ref captain_pid) =
                    calling_session.as_ref().and_then(|s| s.project_id.clone())
                {
                    resolve_project(ctx.db, captain_pid).await.ok()
                } else {
                    None
                }
            } else {
                None
            };

            // Verify workflow exists before auto-creating a child session so invalid IDs do not
            // leave orphan sessions behind, and reuse its name for the default session title.
            let workflow_record = crate::workflows::get_workflow(
                ctx.db,
                &workflow_id,
                resolved_project.as_ref().map(|p| p.id.as_str()),
            )
            .await
            .map_err(AppControlError::action_failed)?;

            let is_remote_session = create_worker_opts.is_some();
            let explicit_agent_resolved_local = match explicit_agent_ref.as_deref() {
                Some(raw) if !is_remote_session => {
                    resolve_explicit_workflow_agent_local(
                        ctx.db,
                        resolved_project.as_ref().map(|p| p.id.as_str()),
                        raw,
                    )
                    .await
                }
                _ => None,
            };
            let spawn_agent_arg: Option<&str> = if is_remote_session {
                explicit_agent_ref.as_deref()
            } else {
                explicit_agent_resolved_local.as_deref()
            };
            // Ambient session state only: explicit launch selections are resolved
            // separately below and must not be injected into RunDefaults as ambient config.
            let resolved_spawn = resolve_child_spawn_agent_and_config(
                ctx,
                caller_is_captain,
                calling_session.as_ref(),
                resolved_project.as_ref(),
                create_worker_opts
                    .as_ref()
                    .and_then(|o| o.worker_node_id.as_deref()),
                spawn_agent_arg,
                None,
                None,
                None,
                None,
                &BTreeMap::new(),
            )
            .await?;

            let has_explicit_config = model_arg.is_some()
                || mode_arg.is_some()
                || reasoning_arg.is_some()
                || !extra_config_options.is_empty();
            let mut explicit_resolved_options: Option<Vec<SessionConfigOption>> = None;
            let explicit_run_config_options: BTreeMap<String, String> = if !has_explicit_config {
                BTreeMap::new()
            } else if is_remote_session {
                raw_explicit_run_config_options(
                    model_arg,
                    mode_arg,
                    reasoning_arg,
                    &extra_config_options,
                )
            } else {
                let target_agent_for_cfg = explicit_agent_resolved_local
                    .as_deref()
                    .or(resolved_spawn.agent_id.as_deref());
                match resolve_child_spawn_agent_and_config(
                    ctx,
                    false,
                    None,
                    resolved_project.as_ref(),
                    None,
                    target_agent_for_cfg,
                    None,
                    model_arg,
                    mode_arg,
                    reasoning_arg,
                    &extra_config_options,
                )
                .await
                {
                    Ok(resolved_cfg) => {
                        explicit_resolved_options = resolved_cfg.resolved_options;
                        resolved_cfg.config_overrides.into_iter().collect()
                    }
                    Err(_) => raw_explicit_run_config_options(
                        model_arg,
                        mode_arg,
                        reasoning_arg,
                        &extra_config_options,
                    ),
                }
            };

            let title_result = crate::workflows::derive_workflow_run_title_detailed(
                &workflow_record.summary.name,
                Some(workflow_record.summary.workflow_id.as_str()),
                &workflow_record.summary.inputs,
                &inputs,
                goal_override.as_deref(),
            );
            let derived_title = title_result.title.clone();
            let title = title_arg
                .map(str::to_string)
                .unwrap_or_else(|| derived_title.clone());

            let mut created = service::create_session_with_worker(
                ctx.db,
                resolved_project.as_ref().map(|p| p.id.clone()),
                title,
                resolved_spawn.agent_id.clone(),
                create_worker_opts,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            created_session_id = Some(created.id.clone());

            let refinement_agent_id = created
                .agent_connection_id
                .clone()
                .or_else(|| resolved_spawn.agent_id.clone());
            if crate::workflows::should_refine_workflow_run_title(
                title_arg.is_some(),
                title_result.has_fragment,
                is_remote_session,
                refinement_agent_id.is_some(),
            ) {
                let working_dir = resolved_project
                    .as_ref()
                    .map(|p| p.working_dir.trim().to_string())
                    .filter(|d| !d.is_empty());
                let project_name = resolved_project
                    .as_ref()
                    .map(|p| p.name.trim().to_string())
                    .filter(|n| !n.is_empty());
                pending_title_refinement = Some(PendingWorkflowTitleRefinement {
                    session_id: created.id.clone(),
                    fallback_title: derived_title.clone(),
                    workflow_name: workflow_record.summary.name.clone(),
                    workflow_description: Some(workflow_record.summary.description.clone())
                        .filter(|d| !d.trim().is_empty()),
                    project_name,
                    inputs: workflow_record.summary.inputs.clone(),
                    values: inputs.clone(),
                    agent_connection_id: refinement_agent_id,
                    working_dir,
                });
            }

            if !resolved_spawn.config_overrides.is_empty() {
                service::merge_session_config_overrides(
                    ctx.db,
                    &ctx.acp_manager,
                    &created.id,
                    &resolved_spawn.config_overrides,
                )
                .await;
            }
            if !explicit_run_config_options.is_empty() {
                let explicit_pairs: Vec<(String, String)> = explicit_run_config_options
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                service::merge_session_config_overrides(
                    ctx.db,
                    &ctx.acp_manager,
                    &created.id,
                    &explicit_pairs,
                )
                .await;
            }
            if let Some(options) = explicit_resolved_options
                .as_ref()
                .or(resolved_spawn.resolved_options.as_ref())
            {
                let resolved = service::resolved_config_from_options(options);
                service::persist_session_resolved_config(ctx.db, &created.id, &resolved).await;
                created.resolved_model = resolved.model;
                created.resolved_mode = resolved.mode;
                created.resolved_thought_level = resolved.thought_level;
                created.resolved_effort_level = resolved.effort_level;
            }

            let effective_parent = if let Some(pid) = parent_session_id_arg {
                Some(pid.to_string())
            } else if caller_is_captain {
                calling_session.as_ref().map(|s| s.id.clone())
            } else {
                None
            };
            if let Some(parent_id) = &effective_parent {
                if let Err(err) =
                    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
                        .bind(parent_id)
                        .bind(&created.id)
                        .execute(ctx.db)
                        .await
                {
                    rollback_created_workflow_session(ctx, &created.id).await;
                    return Err(AppControlError::internal(err.to_string()));
                }
                created.parent_session_id = Some(parent_id.clone());
                if crate::captain::is_captain_session(ctx.db, parent_id).await {
                    pending_captain_child_announcement = Some((
                        parent_id.clone(),
                        resolved_project.as_ref().map(|p| p.name.clone()),
                    ));
                }
            }

            let effective_pid = resolved_project.map(|p| p.id);
            (
                created,
                effective_pid,
                explicit_agent_ref.clone(),
                explicit_run_config_options,
            )
        };

    let input = crate::workflows::StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: workflow_id.clone(),
        inputs,
        project_id: effective_project_id,
        preset_id,
        worker_node_id: worker_node_override,
        goal_override,
        agent_connection_id: run_agent_connection_id,
        config_options: if explicit_run_config_options.is_empty() {
            None
        } else {
            Some(explicit_run_config_options)
        },
        binding_policy_override: None,
        working_dir: None,
    };

    let started = match crate::workflows::start_workflow_run_detailed(
        ctx.sink.cloned(),
        ctx.db.clone(),
        Arc::clone(&ctx.acp_manager),
        input,
    )
    .await
    {
        Ok(started) => started,
        Err(err) => {
            if let Some(created_id) = created_session_id.as_deref() {
                rollback_created_workflow_session(ctx, created_id).await;
            }
            return Err(workflow_launch_error_to_app_control(err));
        }
    };
    if let Some(refinement) = pending_title_refinement.take() {
        let db_bg = ctx.db.clone();
        let sink_bg = ctx.sink.cloned();
        let secret_store_bg = Arc::clone(&ctx.acp_manager.secret_store);
        tokio::spawn(async move {
            let prompt = crate::workflows::build_workflow_run_title_prompt(
                &refinement.workflow_name,
                refinement.workflow_description.as_deref(),
                refinement.project_name.as_deref(),
                &refinement.inputs,
                &refinement.values,
            );
            let Ok((raw, _)) = service::run_ephemeral_acp_prompt(
                &db_bg,
                secret_store_bg.as_ref(),
                refinement.agent_connection_id,
                refinement.working_dir,
                prompt,
                std::time::Duration::from_secs(20),
            )
            .await
            else {
                return;
            };
            let generated = service::sanitize_generated_title(&raw);
            if generated.is_empty() || service::is_default_session_title(&generated) {
                return;
            }
            let _ = service::apply_auto_generated_session_title(
                &db_bg,
                sink_bg.as_ref(),
                &refinement.session_id,
                &generated,
                Some(&refinement.fallback_title),
            )
            .await;
        });
    }
    // Defer the Captain child `created` announcement and session-list refresh
    // until the launch has succeeded, so a failed launch never tells Captain or
    // the UI that a child workstream was spawned.
    if let Some((parent_id, project_name)) = pending_captain_child_announcement {
        crate::captain::emit_captain_child_event(
            ctx.sink,
            crate::captain::CaptainChildEventPayload {
                captain_session_id: parent_id,
                child_session_id: session.id.clone(),
                child_title: session.title.clone(),
                project_id: session.project_id.clone(),
                project_name,
                worktree_branch: session.worktree_branch.clone(),
                event_kind: "created".to_string(),
                summary: None,
                timestamp: Utc::now().to_rfc3339(),
            },
        );
    }
    if created_session_id.is_some() {
        emit_app_control_changed(ctx.sink, "sessions");
    }
    let crate::workflows::StartedWorkflowRun {
        run,
        binding_report,
        binding_warnings,
        ..
    } = started;

    let task_count = crate::teamwork::list_teamwork_tasks(ctx.db, &run.id)
        .await
        .map(|tasks| tasks.len())
        .unwrap_or(0);

    if focus {
        if let Some(sink) = ctx.sink {
            let _ = ctx
                .app_control
                .dispatch(
                    sink,
                    ctx.calling_session_id.map(str::to_string),
                    "app_navigate",
                    json!({ "action": "focus_session", "sessionId": session.id }),
                )
                .await;
        }
    }

    Ok(json!({
        "ok": true,
        "runId": run.id,
        "sessionId": run.session_id,
        "title": session.title,
        "workflowId": run.workflow_id.as_deref().unwrap_or(&workflow_id),
        "workflowSlug": run.workflow_slug,
        "workflowVersion": run.workflow_version,
        "status": run.status,
        "executionMode": run.execution_mode,
        "taskCount": task_count,
        "workerNodeId": run.worker_node_id,
        "bindingReport": binding_report,
        "bindingWarnings": binding_warnings,
    }))
}

pub async fn handle_resolve_workflow_gate(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let run_id = opt_str(args, "runId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'runId'."))?
        .to_string();
    let task_id = opt_str(args, "taskId")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'taskId'."))?
        .to_string();
    let decision = opt_str(args, "decision")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'decision'."))?
        .to_string();
    let note = opt_str(args, "note").map(str::to_string);
    let route_to = opt_str(args, "routeTo").map(str::to_string);

    let res = crate::teamwork::engine::resolve_workflow_gate(
        ctx.sink.cloned(),
        ctx.db.clone(),
        Arc::clone(&ctx.acp_manager),
        crate::teamwork::ResolveWorkflowGateInput {
            run_id,
            task_id,
            decision,
            note,
            route_to,
        },
    )
    .await
    .map_err(AppControlError::action_failed)?;

    serde_json::to_value(&res).map_err(|e| AppControlError::action_failed(e.to_string()))
}

pub async fn handle_manage_workflow_webhooks(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    let project_id = resolve_optional_workflow_project_id(ctx, args).await?;

    let parse_input_mapping = |args: &Map<String, Value>| -> Result<Option<BTreeMap<String, String>>, AppControlError> {
        match args.get("inputMapping") {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|e| AppControlError::invalid_params(format!("Invalid inputMapping: {}", e))),
        }
    };
    let parse_filter_rules = |args: &Map<String, Value>| -> Result<Option<crate::webhooks::WebhookEventFilter>, AppControlError> {
        match args.get("filterRules") {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|e| AppControlError::invalid_params(format!("Invalid filterRules: {}", e))),
        }
    };
    let parse_events = |args: &Map<String, Value>| -> Result<Option<Vec<String>>, AppControlError> {
        match args.get("events") {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|e| AppControlError::invalid_params(format!("Invalid events: {}", e))),
        }
    };

    match action {
        "create_inbound" => {
            let workflow_id = opt_str(args, "workflowId")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?
                .to_string();
            let input = crate::workflows::CreateWorkflowWebhookEndpointInput {
                project_id,
                workflow_id,
                workflow_slug: opt_str(args, "workflowSlug").map(str::to_string),
                enabled: args.get("enabled").and_then(|v| v.as_bool()),
                auth_mode: opt_str(args, "authMode").map(str::to_string),
                secret_ref: opt_str(args, "secretRef").map(str::to_string),
                custom_secret: opt_str(args, "customSecret").map(str::to_string),
                replay_window_seconds: args.get("replayWindowSeconds").and_then(|v| v.as_i64()),
                input_mapping: parse_input_mapping(args)?,
                input_mapping_json: opt_str(args, "inputMappingJson").map(str::to_string),
                filter_rules: parse_filter_rules(args)?,
                filter_rules_json: opt_str(args, "filterRulesJson").map(str::to_string),
            };
            let created = crate::workflows::create_workflow_webhook_endpoint(
                ctx.db,
                &ctx.acp_manager.secret_store,
                input,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "create_inbound",
                "endpoint": created.endpoint,
                "signingSecret": created.signing_secret,
            }))
        }
        "list_inbound" => {
            let endpoints = crate::workflows::list_workflow_webhook_endpoints(
                ctx.db,
                project_id.as_deref(),
                opt_str(args, "workflowSlug"),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let count = endpoints.len();
            Ok(json!({
                "action": "list_inbound",
                "endpoints": endpoints,
                "count": count,
            }))
        }
        "update_inbound" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            let input = crate::workflows::UpdateWorkflowWebhookEndpointInput {
                enabled: args.get("enabled").and_then(|v| v.as_bool()),
                auth_mode: opt_str(args, "authMode").map(str::to_string),
                secret_ref: opt_str(args, "secretRef").map(str::to_string),
                replay_window_seconds: args.get("replayWindowSeconds").and_then(|v| v.as_i64()),
                input_mapping: parse_input_mapping(args)?,
                input_mapping_json: opt_str(args, "inputMappingJson").map(str::to_string),
                filter_rules: parse_filter_rules(args)?,
                filter_rules_json: opt_str(args, "filterRulesJson").map(str::to_string),
            };
            let updated = crate::workflows::update_workflow_webhook_endpoint(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
                input,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "update_inbound",
                "endpoint": updated,
            }))
        }
        "delete_inbound" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            crate::workflows::delete_workflow_webhook_endpoint(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "delete_inbound",
                "id": id,
                "deleted": true,
            }))
        }
        "rotate_inbound_secret" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            let rotated = crate::workflows::rotate_workflow_webhook_secret(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
                opt_str(args, "customSecret").map(str::to_string),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "rotate_inbound_secret",
                "endpoint": rotated.endpoint,
                "signingSecret": rotated.signing_secret,
            }))
        }
        "list_inbound_deliveries" => {
            let deliveries = crate::workflows::list_workflow_webhook_deliveries(
                ctx.db,
                opt_str(args, "endpointId"),
                opt_str(args, "workflowSlug"),
                args.get("limit").and_then(|v| v.as_i64()),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let count = deliveries.len();
            Ok(json!({
                "action": "list_inbound_deliveries",
                "deliveries": deliveries,
                "count": count,
            }))
        }
        "get_inbound_delivery" => {
            let delivery_id = opt_str(args, "deliveryId")
                .or_else(|| opt_str(args, "id"))
                .ok_or_else(|| {
                    AppControlError::invalid_params("Missing required 'deliveryId' (or 'id').")
                })?;
            let delivery = crate::workflows::get_workflow_webhook_delivery(ctx.db, delivery_id)
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({
                "action": "get_inbound_delivery",
                "delivery": delivery,
            }))
        }
        "replay_delivery" => {
            let delivery_id = opt_str(args, "deliveryId")
                .or_else(|| opt_str(args, "id"))
                .ok_or_else(|| {
                    AppControlError::invalid_params("Missing required 'deliveryId' (or 'id').")
                })?;
            let outcome = Box::pin(crate::workflows::replay_workflow_webhook_delivery(
                ctx.db.clone(),
                Arc::clone(&ctx.acp_manager),
                ctx.sink.cloned(),
                delivery_id,
            ))
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "replay_delivery",
                "outcome": outcome,
            }))
        }
        "create_outbound" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'name'."))?
                .to_string();
            let url = opt_str(args, "url")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'url'."))?
                .to_string();
            let input = crate::workflows::CreateWorkflowOutboundWebhookInput {
                project_id,
                name,
                url,
                secret_ref: opt_str(args, "secretRef").map(str::to_string),
                custom_secret: opt_str(args, "customSecret").map(str::to_string),
                events: parse_events(args)?.unwrap_or_default(),
                enabled: args.get("enabled").and_then(|v| v.as_bool()),
                max_retries: args.get("maxRetries").and_then(|v| v.as_i64()),
            };
            let created = crate::workflows::create_workflow_outbound_webhook(
                ctx.db,
                &ctx.acp_manager.secret_store,
                input,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "create_outbound",
                "webhook": created.webhook,
                "signingSecret": created.signing_secret,
            }))
        }
        "list_outbound" => {
            let webhooks = crate::workflows::list_workflow_outbound_webhooks(
                ctx.db,
                project_id.as_deref(),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let count = webhooks.len();
            Ok(json!({
                "action": "list_outbound",
                "webhooks": webhooks,
                "count": count,
            }))
        }
        "update_outbound" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            let input = crate::workflows::UpdateWorkflowOutboundWebhookInput {
                name: opt_str(args, "name").map(str::to_string),
                url: opt_str(args, "url").map(str::to_string),
                secret_ref: opt_str(args, "secretRef").map(str::to_string),
                events: parse_events(args)?,
                enabled: args.get("enabled").and_then(|v| v.as_bool()),
                max_retries: args.get("maxRetries").and_then(|v| v.as_i64()),
            };
            let updated = crate::workflows::update_workflow_outbound_webhook(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
                input,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "update_outbound",
                "webhook": updated,
            }))
        }
        "delete_outbound" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            crate::workflows::delete_workflow_outbound_webhook(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "delete_outbound",
                "id": id,
                "deleted": true,
            }))
        }
        "rotate_outbound_secret" => {
            let id = opt_str(args, "id")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'id'."))?;
            let rotated = crate::workflows::rotate_workflow_outbound_secret(
                ctx.db,
                &ctx.acp_manager.secret_store,
                id,
                opt_str(args, "customSecret").map(str::to_string),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            emit_app_control_changed(ctx.sink, "workflows");
            Ok(json!({
                "action": "rotate_outbound_secret",
                "webhook": rotated.webhook,
                "signingSecret": rotated.signing_secret,
            }))
        }
        "list_outbound_deliveries" => {
            let deliveries = crate::workflows::list_workflow_outbound_deliveries(
                ctx.db,
                opt_str(args, "webhookId"),
                opt_str(args, "runId"),
                args.get("limit").and_then(|v| v.as_i64()),
            )
            .await
            .map_err(AppControlError::action_failed)?;
            let count = deliveries.len();
            Ok(json!({
                "action": "list_outbound_deliveries",
                "deliveries": deliveries,
                "count": count,
            }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported action '{}' for app_manage_workflow_webhooks.",
            other
        ))),
    }
}

pub async fn handle_list_team_presets(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let project_id = if let Some(pid) = opt_str(args, "projectId") {
        Some(resolve_project(ctx.db, pid).await?.id)
    } else if let Some(pname) = opt_str(args, "projectName") {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Project(p) => Some(p.id),
            ProjectTarget::Standalone => None,
        }
    } else {
        None
    };
    let presets = crate::teamwork::list_team_presets(ctx.db, project_id)
        .await
        .map_err(AppControlError::action_failed)?;
    Ok(json!({ "presets": presets }))
}

pub async fn handle_manage_team_preset(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    match action {
        "create" => {
            let name = opt_str(args, "name")
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'name'."))?
                .to_string();
            let project_id = if let Some(pid) = opt_str(args, "projectId") {
                Some(resolve_project(ctx.db, pid).await?.id)
            } else if let Some(pname) = opt_str(args, "projectName") {
                match resolve_project_or_standalone(ctx.db, pname).await? {
                    ProjectTarget::Project(p) => Some(p.id),
                    ProjectTarget::Standalone => None,
                }
            } else {
                None
            };
            let mut roles = Vec::new();
            if let Some(arr) = args.get("roles").and_then(|v| v.as_array()) {
                for item in arr {
                    let role_key = item
                        .get("role")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("implementer")
                        .to_lowercase();
                    let label = item
                        .get("label")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&role_key)
                        .to_string();
                    let instructions = item
                        .get("instructions")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let role_agent_id = match item.get("agentId").and_then(|v| v.as_str()) {
                        Some(a) if !a.trim().is_empty() => {
                            Some(resolve_agent_connection(ctx.db, a).await?.id)
                        }
                        _ => None,
                    };
                    let mut config_options = HashMap::new();
                    if let Some(m) = item
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        config_options.insert("model".to_string(), m.to_string());
                    }
                    let target_node_id = match item
                        .get("targetNodeId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(raw) => {
                            crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw).await
                        }
                        None => None,
                    };
                    roles.push(crate::teamwork::TeamRoleConfig {
                        role: role_key,
                        label,
                        agent_connection_id: role_agent_id,
                        agent_kind: None,
                        agent_name: None,
                        config_options,
                        instructions,
                        enabled: true,
                        target_node_id,
                    });
                }
            }
            let input = crate::teamwork::TeamPresetInput {
                name,
                description: opt_str(args, "description").unwrap_or("").to_string(),
                project_id,
                roles,
                max_parallel_workers: args
                    .get("maxParallelWorkers")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(3),
                max_retries: args.get("maxRetries").and_then(|v| v.as_i64()).unwrap_or(10),
                auto_run_plan: opt_bool_val(args, "autoRunPlan").unwrap_or(false),
                auto_approve_workers: opt_bool_val(args, "autoApproveWorkers").unwrap_or(true),
                auto_merge_worktrees: opt_bool_val(args, "autoMergeWorktrees").unwrap_or(true),
                is_default: false,
            };
            let preset = crate::teamwork::create_team_preset(ctx.db, input)
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "preset": preset }))
        }
        "delete" => {
            let pid = opt_str(args, "presetId").ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'presetId' for delete.")
            })?;
            crate::teamwork::delete_team_preset(ctx.db, pid.to_string())
                .await
                .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "deletedId": pid }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported team preset action '{}'.",
            other
        ))),
    }
}

pub async fn handle_sync_project_worker(
    ctx: &WorkspaceContext<'_>,
    args: &Map<String, Value>,
) -> Result<Value, AppControlError> {
    let action = opt_str(args, "action")
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
    let project_id = if let Some(pid) = opt_str(args, "projectId") {
        Some(resolve_project(ctx.db, pid).await?.id)
    } else if let Some(pname) = opt_str(args, "projectName") {
        match resolve_project_or_standalone(ctx.db, pname).await? {
            ProjectTarget::Project(p) => Some(p.id),
            ProjectTarget::Standalone => None,
        }
    } else {
        None
    };
    let node_id = match opt_str(args, "workerNodeId").or_else(|| opt_str(args, "workerNodeName")) {
        Some(raw) => Some(
            crate::teamwork::resolve_worker_node_id_by_ref(ctx.db, raw)
                .await
                .ok_or_else(|| {
                    AppControlError::not_found(format!(
                        "Remote worker node '{}' not found or disabled.",
                        raw
                    ))
                })?,
        ),
        None => None,
    };

    if action == "list_mappings" {
        let mappings = crate::worker_nodes::list_project_node_mappings(
            ctx.db,
            project_id.as_deref(),
            node_id.as_deref(),
        )
        .await
        .map_err(AppControlError::action_failed)?;
        return Ok(json!({ "mappings": mappings }));
    }

    let pid = project_id.ok_or_else(|| {
        AppControlError::invalid_params("Missing required 'projectId' or 'projectName'.")
    })?;
    let nid = node_id.ok_or_else(|| {
        AppControlError::invalid_params("Missing required 'workerNodeId' or 'workerNodeName'.")
    })?;

    let dir = match action {
        "pull" => crate::worker::project_sync::ProjectSyncDirection::Pull,
        "push" => crate::worker::project_sync::ProjectSyncDirection::Push,
        _ => match opt_str(args, "direction") {
            Some("pull") => crate::worker::project_sync::ProjectSyncDirection::Pull,
            _ => crate::worker::project_sync::ProjectSyncDirection::Push,
        },
    };
    let req = crate::worker::project_sync::ProjectSyncRequest {
        project_id: pid,
        node_id: nid,
        direction: dir,
        remote_working_dir: opt_str(args, "remoteWorkingDir").map(String::from),
        local_working_dir: None,
        options: Default::default(),
    };

    match action {
        "preview" => {
            let preview = crate::worker::project_sync::preview_project_sync(
                ctx.db,
                &ctx.acp_manager.secret_store,
                &ctx.acp_manager.ssh_tunnels,
                req,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "preview": preview }))
        }
        "push" => {
            let res = crate::worker::project_sync::push_project_to_worker(
                ctx.db,
                &ctx.acp_manager.secret_store,
                &ctx.acp_manager.ssh_tunnels,
                &ctx.acp_manager.attachment_store,
                ctx.sink,
                req,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "result": res }))
        }
        "pull" => {
            let res = crate::worker::project_sync::pull_project_from_worker(
                ctx.db,
                &ctx.acp_manager.secret_store,
                &ctx.acp_manager.ssh_tunnels,
                &ctx.acp_manager.attachment_store,
                ctx.sink,
                req,
            )
            .await
            .map_err(AppControlError::action_failed)?;
            Ok(json!({ "ok": true, "result": res }))
        }
        other => Err(AppControlError::invalid_params(format!(
            "Unsupported project sync action '{}'.",
            other
        ))),
    }
}

// ---------------------------------------------------------------------------
// Workspace Tool Dispatcher
// ---------------------------------------------------------------------------

pub fn call_workspace_tool<'a>(
    ctx: &'a WorkspaceContext<'a>,
    name: &'a str,
    args: &'a Map<String, Value>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, AppControlError>> + Send + 'a>>
{
    Box::pin(async move {
        match name {
            "app_list_sessions" => handle_list_sessions(ctx, args).await,
            "app_get_session_status" => handle_get_session_status(ctx, args).await,
            "app_get_session_config_options" => {
                handle_get_session_config_options(ctx, args).await
            }
            "app_set_session_config_option" => handle_set_session_config_option(ctx, args).await,
            "app_create_session" => handle_create_session(ctx, args).await,
            "app_send_prompt" => handle_send_prompt(ctx, args).await,
            "app_answer_question" => handle_answer_question(ctx, args).await,
            "app_cancel_session" => handle_cancel_session(ctx, args).await,
            "app_delete_sessions" => handle_delete_sessions(ctx, args).await,
            "app_list_projects" => handle_list_projects(ctx, args).await,
            "app_manage_project" => handle_manage_project(ctx, args).await,
            "app_list_custom_themes" => handle_list_custom_themes(ctx, args).await,
            "app_manage_custom_theme" => handle_manage_custom_theme(ctx, args).await,
            "app_get_backend_settings" => handle_get_backend_settings(ctx, args).await,
            "app_update_backend_settings" => handle_update_backend_settings(ctx, args).await,
            "app_list_macros_and_skills" => handle_list_macros_and_skills(ctx, args).await,
            "app_manage_macro_or_skill" => handle_manage_macro_or_skill(ctx, args).await,
            "app_list_mcp_servers" => handle_list_mcp_servers(ctx, args).await,
            "app_manage_mcp_server" => handle_manage_mcp_server(ctx, args).await,
            "app_list_agents" => handle_list_agents(ctx, args).await,
            "app_manage_agent" => handle_manage_agent(ctx, args).await,
            "app_enqueue_task" => handle_enqueue_task(ctx, args).await,
            "app_list_tasks" => handle_list_tasks(ctx, args).await,
            "app_cancel_task" => handle_cancel_task(ctx, args).await,
            "app_start_teamwork" => handle_start_teamwork(ctx, args).await,
            "app_get_teamwork_status" => handle_get_teamwork_status(ctx, args).await,
            "app_manage_teamwork" => handle_manage_teamwork(ctx, args).await,
            "app_get_inbox" => handle_get_inbox(ctx, args).await,
            "app_manage_inbox" => handle_manage_inbox(ctx, args).await,
            "app_list_automations" => handle_list_automations(ctx, args).await,
            "app_manage_automation" => handle_manage_automation(ctx, args).await,
            "app_get_session_git" => handle_get_session_git(ctx, args).await,
            "app_manage_session_git" => handle_manage_session_git(ctx, args).await,
            "app_manage_task_queue" => handle_manage_task_queue(ctx, args).await,
            "app_search_sessions" => handle_search_sessions(ctx, args).await,
            "app_manage_session" => handle_manage_session(ctx, args).await,
            "app_get_usage_and_quotas" => handle_get_usage_and_quotas(ctx, args).await,
            "app_list_team_presets" => handle_list_team_presets(ctx, args).await,
            "app_manage_team_preset" => handle_manage_team_preset(ctx, args).await,
            "app_list_workflows" => handle_list_workflows(ctx, args).await,
            "app_get_workflow" => handle_get_workflow(ctx, args).await,
            "app_validate_workflow" => handle_validate_workflow(ctx, args).await,
            "app_manage_workflow" => handle_manage_workflow(ctx, args).await,
            "app_start_workflow" => handle_start_workflow(ctx, args).await,
            "app_resolve_workflow_gate" => handle_resolve_workflow_gate(ctx, args).await,
            "app_manage_workflow_webhooks" => handle_manage_workflow_webhooks(ctx, args).await,
            "app_sync_project_worker" => handle_sync_project_worker(ctx, args).await,
            "app_check_for_update" => super::update::handle_check_for_update(ctx, args).await,
            "app_install_update_and_restart" => {
                super::update::handle_install_update_and_restart(ctx, args).await
            }
            "app_get_update_job" => super::update::handle_get_update_job(ctx, args).await,
            "app_schedule_wakeup" => {
                let sid = ctx
                    .calling_session_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppControlError::permission_denied(
                            "app_schedule_wakeup requires an active session context.",
                        )
                    })?;
                let is_captain = crate::captain::is_captain_session(ctx.db, sid).await;
                crate::captain_wakeups::handle_session_schedule_wakeup(
                    ctx.db, ctx.sink, sid, is_captain, args,
                )
                .await
            }
            "app_list_wakeups" => {
                let sid = ctx
                    .calling_session_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppControlError::permission_denied(
                            "app_list_wakeups requires an active session context.",
                        )
                    })?;
                crate::captain_wakeups::handle_session_list_wakeups(ctx.db, sid, args, true).await
            }
            "app_cancel_wakeup" => {
                let sid = ctx
                    .calling_session_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppControlError::permission_denied(
                            "app_cancel_wakeup requires an active session context.",
                        )
                    })?;
                crate::captain_wakeups::handle_captain_cancel_wakeup(ctx.db, ctx.sink, sid, args)
                    .await
            }
            _ => Err(AppControlError::unknown_tool(name)),
        }
    })
}
