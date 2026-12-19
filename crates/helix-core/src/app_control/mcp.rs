use std::pin::Pin;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::{InternalMcpHandler, InternalMcpHttpServer};

use super::{load_app_control_config, AppControlError, AppControlManager};

pub fn extract_session_id_from_request_target(target: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.trim() == "session_id" {
                let decoded = v.trim();
                if !decoded.is_empty() {
                    return Some(decoded.to_string());
                }
            }
        }
    }
    None
}

pub struct AppControlMcpServer {
    pub port: u16,
    token: Arc<str>,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
}

impl AppControlMcpServer {
    pub async fn start(
        db: Db,
        manager: Arc<AppControlManager>,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        let event_sink = Arc::new(TokioMutex::new(sink));
        let sink_slot = Arc::clone(&event_sink);

        let handler: InternalMcpHandler = Arc::new(move |target: String, body: Vec<u8>| {
            let db = db.clone();
            let manager = Arc::clone(&manager);
            let sink_slot = Arc::clone(&sink_slot);
            Box::pin(async move {
                let session_id = extract_session_id_from_request_target(&target);
                let sink = sink_slot.lock().await.clone();
                handle_jsonrpc(&db, &manager, sink.as_ref(), session_id, &body).await
            }) as Pin<Box<dyn std::future::Future<Output = Option<String>> + Send>>
        });

        let srv = InternalMcpHttpServer::start(handler).await?;
        Ok(Arc::new(Self {
            port: srv.port,
            token: Arc::clone(&srv.token),
            event_sink,
        }))
    }

    pub fn bearer_token(&self) -> &str {
        &self.token
    }

    pub async fn set_event_sink(&self, sink: Option<Arc<dyn EventSink>>) {
        let mut guard = self.event_sink.lock().await;
        *guard = sink;
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }

    pub fn url_for_session(&self, session_id: &str) -> String {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            self.url()
        } else {
            format!("http://127.0.0.1:{}/mcp?session_id={}", self.port, trimmed)
        }
    }
}

pub fn app_control_tool_definitions() -> Value {
    json!([
        {
            "name": "app_get_state",
            "description": "Read the current Helix UI shell state (theme, sidebar, layout, open sessions, projects, active modal, and active side panel).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_set_theme",
            "description": "Set or toggle the application color theme.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "theme": {
                        "type": "string",
                        "enum": ["light", "dark", "system", "toggle"],
                        "description": "Target color theme. 'system' follows OS prefers-color-scheme."
                    }
                },
                "required": ["theme"]
            }
        },
        {
            "name": "app_set_sidebar",
            "description": "Open, close, toggle, or resize the left workspace sidebar.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "open": { "type": "boolean" },
                    "toggle": { "type": "boolean" },
                    "width": { "type": "integer", "minimum": 200, "maximum": 480 }
                }
            }
        },
        {
            "name": "app_set_layout",
            "description": "Change workspace pane layout mode and/or split ratios.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "layoutMode": { "type": "string", "enum": ["single", "split", "grid"] },
                    "splitColRatio": { "type": "number", "minimum": 20, "maximum": 80 },
                    "splitRowRatio": { "type": "number", "minimum": 20, "maximum": 80 }
                }
            }
        },
        {
            "name": "app_set_side_panel",
            "description": "Control the right-hand session side panel (open, close, toggle, switch/close tab, resize).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": {
                        "type": "string",
                        "description": "Target session ID (defaults to calling session, then focused session)."
                    },
                    "open": { "type": "boolean" },
                    "toggle": { "type": "boolean" },
                    "tab": {
                        "type": "string",
                        "enum": ["launcher", "files", "changes", "browser", "console", "log", "subagents"]
                    },
                    "closeTab": {
                        "type": "string",
                        "enum": ["files", "changes", "browser", "console", "log", "subagents"]
                    },
                    "width": { "type": "integer", "minimum": 300, "maximum": 960 }
                }
            }
        },
        {
            "name": "app_open_file",
            "description": "Open a workspace file in the session's Files side panel, optionally jumping to and highlighting a line range.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Relative or workspace file path to open."
                    },
                    "startLine": { "type": "integer", "minimum": 1 },
                    "endLine": { "type": "integer", "minimum": 1 },
                    "sessionId": { "type": "string" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "app_open_diff",
            "description": "Open the Changes (Diff Review) side panel and optionally scroll to/expand a specific file path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional file path to focus in the diff view."
                    },
                    "sessionId": { "type": "string" }
                }
            }
        },
        {
            "name": "app_set_teamwork_view",
            "description": "Control the teamwork drawer and chat/DAG canvas tab in a session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "drawerOpen": { "type": "boolean" },
                    "drawerTab": { "type": "string", "enum": ["board", "workers", "feed"] },
                    "canvasTab": { "type": "string", "enum": ["chat", "dag"] }
                }
            }
        },
        {
            "name": "app_navigate",
            "description": "Navigate between projects and sessions, open/tile/close session tabs, create a new chat, or rename a session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "focus_session",
                            "tile_session",
                            "close_session",
                            "select_project",
                            "new_quick_chat",
                            "new_project_session",
                            "rename_session"
                        ]
                    },
                    "sessionId": { "type": "string" },
                    "projectId": { "type": "string" },
                    "title": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_open_modal",
            "description": "Open or dismiss a safe top-level modal dialog.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "modal": {
                        "type": "string",
                        "enum": [
                            "settings",
                            "command_palette",
                            "memory",
                            "usage_report",
                            "mcp_servers",
                            "create_project",
                            "backends",
                            "none"
                        ]
                    },
                    "settingsTab": {
                        "type": "string",
                        "enum": [
                            "chat",
                            "agents",
                            "secrets",
                            "memory",
                            "browser",
                            "appearance",
                            "shortcuts",
                            "about"
                        ]
                    }
                },
                "required": ["modal"]
            }
        },
        {
            "name": "app_get_settings",
            "description": "Read current frontend AppSettings and safe read-only shell preferences.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_update_settings",
            "description": "Update one or more safe frontend AppSettings boolean flags, or reset them to defaults.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "showThinking": { "type": "boolean" },
                    "showToolCalls": { "type": "boolean" },
                    "showFileDiffs": { "type": "boolean" },
                    "expandFileDiffsByDefault": { "type": "boolean" },
                    "autoScrollChat": { "type": "boolean" },
                    "compactMessages": { "type": "boolean" },
                    "autoOpenBrowserPanel": { "type": "boolean" },
                    "rememberOpenSessions": { "type": "boolean" },
                    "resetToDefaults": { "type": "boolean" }
                }
            }
        }
    ])
}

async fn handle_jsonrpc(
    db: &Db,
    manager: &AppControlManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<String>,
    body: &[u8],
) -> Option<String> {
    let Ok(req) = serde_json::from_slice::<Value>(body) else {
        return Some(
            json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": "Parse error" }
            })
            .to_string(),
        );
    };

    let id_opt = req.get("id").cloned().filter(|v| !v.is_null());
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    if method.starts_with("notifications/") {
        return None;
    }
    let Some(id) = id_opt else {
        return None;
    };

    Some(match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "helix-app", "version": env!("CARGO_PKG_VERSION") }
            }
        })
        .to_string(),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": app_control_tool_definitions()
            }
        })
        .to_string(),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_tool(db, manager, sink, session_id, name, &args).await {
                Ok(data) => {
                    let payload = json!({ "ok": true, "data": data });
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }]
                        }
                    })
                    .to_string()
                }
                Err(err) => {
                    let payload = err.to_json_value();
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": text }]
                        }
                    })
                    .to_string()
                }
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {}", method) }
        })
        .to_string(),
    })
}

async fn call_tool(
    db: &Db,
    manager: &AppControlManager,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<String>,
    name: &str,
    args: &Value,
) -> Result<Value, AppControlError> {
    let cfg = load_app_control_config(db).await;
    if !cfg.enabled {
        return Err(AppControlError::disabled());
    }

    let validated = validate_tool_params(name, args)?;

    let Some(sink) = sink else {
        return Err(AppControlError::no_frontend());
    };

    let mut data = manager.dispatch(sink, session_id, name, validated).await?;

    if name == "app_get_settings" {
        if let Some(obj) = data.as_object_mut() {
            let term_cfg = crate::terminal::load_terminal_config(db).await;
            obj.insert("appControlEnabled".to_string(), json!(cfg.enabled));
            obj.insert(
                "preferredShell".to_string(),
                json!(term_cfg.preferred_shell),
            );
        }
    }

    Ok(data)
}

fn as_object(args: &Value) -> Result<&Map<String, Value>, AppControlError> {
    if args.is_null() {
        static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
        return Ok(EMPTY.get_or_init(Map::new));
    }
    args.as_object()
        .ok_or_else(|| AppControlError::invalid_params("Tool arguments must be a JSON object."))
}

fn reject_unknown_keys(
    obj: &Map<String, Value>,
    allowed: &[&str],
) -> Result<(), AppControlError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(AppControlError::invalid_params(format!(
                "Unknown or disallowed parameter '{}'.",
                key
            )));
        }
    }
    Ok(())
}

fn opt_bool(obj: &Map<String, Value>, key: &str) -> Result<Option<bool>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| AppControlError::invalid_params(format!("'{}' must be a boolean.", key))),
    }
}

fn opt_non_empty_str(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be a string.", key))
            })?;
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be a non-empty string.",
                    key
                )));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn opt_int_in_range(
    obj: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_i64().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be an integer.", key))
            })?;
            if n < min || n > max {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be between {} and {} (got {}).",
                    key, min, max, n
                )));
            }
            Ok(Some(n))
        }
    }
}

fn opt_number_in_range(
    obj: &Map<String, Value>,
    key: &str,
    min: f64,
    max: f64,
) -> Result<Option<f64>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_f64().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be a number.", key))
            })?;
            if !n.is_finite() || n < min || n > max {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be between {} and {} (got {}).",
                    key, min, max, n
                )));
            }
            Ok(Some(n))
        }
    }
}

fn validate_enum(
    value: &str,
    key: &str,
    allowed: &[&str],
) -> Result<(), AppControlError> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(AppControlError::invalid_params(format!(
            "Invalid '{}' value '{}'. Allowed values: {}.",
            key,
            value,
            allowed.join(", ")
        )))
    }
}

fn validate_safe_path(path: &str) -> Result<String, AppControlError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "'path' must be a non-empty string.",
        ));
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(AppControlError::invalid_params(
            "'path' must not contain null bytes or control characters.",
        ));
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err(AppControlError::invalid_params(
            "'path' must not be a UNC or network path.",
        ));
    }
    if trimmed.contains("://") {
        return Err(AppControlError::invalid_params(
            "'path' must not contain a URI scheme.",
        ));
    }
    if trimmed.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(AppControlError::invalid_params(
            "'path' must not contain parent directory traversal ('..').",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_tool_params(name: &str, args: &Value) -> Result<Value, AppControlError> {
    let obj = as_object(args)?;

    match name {
        "app_get_state" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_set_theme" => {
            reject_unknown_keys(obj, &["theme"])?;
            let theme = opt_non_empty_str(obj, "theme")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'theme'."))?;
            validate_enum(&theme, "theme", &["light", "dark", "system", "toggle"])?;
            Ok(json!({ "theme": theme }))
        }
        "app_set_sidebar" => {
            reject_unknown_keys(obj, &["open", "toggle", "width"])?;
            let open = opt_bool(obj, "open")?;
            let toggle = opt_bool(obj, "toggle")?;
            let width = opt_int_in_range(obj, "width", 200, 480)?;
            if open.is_none() && toggle.is_none() && width.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'open', 'toggle', or 'width' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = open {
                out.insert("open".to_string(), json!(v));
            }
            if let Some(v) = toggle {
                out.insert("toggle".to_string(), json!(v));
            }
            if let Some(v) = width {
                out.insert("width".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_layout" => {
            reject_unknown_keys(obj, &["layoutMode", "splitColRatio", "splitRowRatio"])?;
            let layout_mode = opt_non_empty_str(obj, "layoutMode")?;
            if let Some(ref mode) = layout_mode {
                validate_enum(mode, "layoutMode", &["single", "split", "grid"])?;
            }
            let split_col = opt_number_in_range(obj, "splitColRatio", 20.0, 80.0)?;
            let split_row = opt_number_in_range(obj, "splitRowRatio", 20.0, 80.0)?;
            if layout_mode.is_none() && split_col.is_none() && split_row.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'layoutMode', 'splitColRatio', or 'splitRowRatio' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = layout_mode {
                out.insert("layoutMode".to_string(), json!(v));
            }
            if let Some(v) = split_col {
                out.insert("splitColRatio".to_string(), json!(v));
            }
            if let Some(v) = split_row {
                out.insert("splitRowRatio".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_side_panel" => {
            reject_unknown_keys(
                obj,
                &["sessionId", "open", "toggle", "tab", "closeTab", "width"],
            )?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let open = opt_bool(obj, "open")?;
            let toggle = opt_bool(obj, "toggle")?;
            let tab = opt_non_empty_str(obj, "tab")?;
            if let Some(ref t) = tab {
                validate_enum(
                    t,
                    "tab",
                    &[
                        "launcher",
                        "files",
                        "changes",
                        "browser",
                        "console",
                        "log",
                        "subagents",
                    ],
                )?;
            }
            let close_tab = opt_non_empty_str(obj, "closeTab")?;
            if let Some(ref t) = close_tab {
                validate_enum(
                    t,
                    "closeTab",
                    &["files", "changes", "browser", "console", "log", "subagents"],
                )?;
            }
            let width = opt_int_in_range(obj, "width", 300, 960)?;
            if open.is_none()
                && toggle.is_none()
                && tab.is_none()
                && close_tab.is_none()
                && width.is_none()
            {
                return Err(AppControlError::invalid_params(
                    "At least one of 'open', 'toggle', 'tab', 'closeTab', or 'width' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = open {
                out.insert("open".to_string(), json!(v));
            }
            if let Some(v) = toggle {
                out.insert("toggle".to_string(), json!(v));
            }
            if let Some(v) = tab {
                out.insert("tab".to_string(), json!(v));
            }
            if let Some(v) = close_tab {
                out.insert("closeTab".to_string(), json!(v));
            }
            if let Some(v) = width {
                out.insert("width".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_file" => {
            reject_unknown_keys(obj, &["path", "startLine", "endLine", "sessionId"])?;
            let raw_path = opt_non_empty_str(obj, "path")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'path'."))?;
            let path = validate_safe_path(&raw_path)?;
            let start_line = opt_int_in_range(obj, "startLine", 1, i64::MAX)?;
            let end_line = opt_int_in_range(obj, "endLine", 1, i64::MAX)?;
            if let (Some(s), Some(e)) = (start_line, end_line) {
                if e < s {
                    return Err(AppControlError::invalid_params(
                        "'endLine' must be greater than or equal to 'startLine'.",
                    ));
                }
            }
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let mut out = Map::new();
            out.insert("path".to_string(), json!(path));
            if let Some(v) = start_line {
                out.insert("startLine".to_string(), json!(v));
            }
            if let Some(v) = end_line {
                out.insert("endLine".to_string(), json!(v));
            }
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_diff" => {
            reject_unknown_keys(obj, &["path", "sessionId"])?;
            let path = match opt_non_empty_str(obj, "path")? {
                Some(raw) => Some(validate_safe_path(&raw)?),
                None => None,
            };
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let mut out = Map::new();
            if let Some(v) = path {
                out.insert("path".to_string(), json!(v));
            }
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_teamwork_view" => {
            reject_unknown_keys(obj, &["sessionId", "drawerOpen", "drawerTab", "canvasTab"])?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let drawer_open = opt_bool(obj, "drawerOpen")?;
            let drawer_tab = opt_non_empty_str(obj, "drawerTab")?;
            if let Some(ref t) = drawer_tab {
                validate_enum(t, "drawerTab", &["board", "workers", "feed"])?;
            }
            let canvas_tab = opt_non_empty_str(obj, "canvasTab")?;
            if let Some(ref t) = canvas_tab {
                validate_enum(t, "canvasTab", &["chat", "dag"])?;
            }
            if drawer_open.is_none() && drawer_tab.is_none() && canvas_tab.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'drawerOpen', 'drawerTab', or 'canvasTab' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = drawer_open {
                out.insert("drawerOpen".to_string(), json!(v));
            }
            if let Some(v) = drawer_tab {
                out.insert("drawerTab".to_string(), json!(v));
            }
            if let Some(v) = canvas_tab {
                out.insert("canvasTab".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_navigate" => {
            reject_unknown_keys(obj, &["action", "sessionId", "projectId", "title"])?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "focus_session",
                    "tile_session",
                    "close_session",
                    "select_project",
                    "new_quick_chat",
                    "new_project_session",
                    "rename_session",
                ],
            )?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let project_id = opt_non_empty_str(obj, "projectId")?;
            let title = opt_non_empty_str(obj, "title")?;
            if let Some(ref t) = title {
                if t.chars().count() > 200 {
                    return Err(AppControlError::invalid_params(
                        "'title' must be at most 200 characters.",
                    ));
                }
            }

            match action.as_str() {
                "focus_session" | "tile_session" | "close_session" => {
                    if session_id.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'sessionId'.",
                            action
                        )));
                    }
                }
                "select_project" | "new_project_session" => {
                    if project_id.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'projectId'.",
                            action
                        )));
                    }
                }
                "rename_session" => {
                    if title.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'rename_session' requires non-empty 'title'.",
                        ));
                    }
                }
                _ => {}
            }

            let mut out = Map::new();
            out.insert("action".to_string(), json!(action));
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = project_id {
                out.insert("projectId".to_string(), json!(v));
            }
            if let Some(v) = title {
                out.insert("title".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_modal" => {
            reject_unknown_keys(obj, &["modal", "settingsTab"])?;
            let modal = opt_non_empty_str(obj, "modal")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'modal'."))?;
            validate_enum(
                &modal,
                "modal",
                &[
                    "settings",
                    "command_palette",
                    "memory",
                    "usage_report",
                    "mcp_servers",
                    "create_project",
                    "backends",
                    "none",
                ],
            )?;
            let settings_tab = opt_non_empty_str(obj, "settingsTab")?;
            if let Some(ref tab) = settings_tab {
                if modal != "settings" {
                    return Err(AppControlError::invalid_params(
                        "'settingsTab' is only valid when 'modal' is 'settings'.",
                    ));
                }
                validate_enum(
                    tab,
                    "settingsTab",
                    &[
                        "chat",
                        "agents",
                        "secrets",
                        "memory",
                        "browser",
                        "appearance",
                        "shortcuts",
                        "about",
                    ],
                )?;
            }
            let mut out = Map::new();
            out.insert("modal".to_string(), json!(modal));
            if let Some(v) = settings_tab {
                out.insert("settingsTab".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_get_settings" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_update_settings" => {
            const ALLOWED_SETTINGS: &[&str] = &[
                "showThinking",
                "showToolCalls",
                "showFileDiffs",
                "expandFileDiffsByDefault",
                "autoScrollChat",
                "compactMessages",
                "autoOpenBrowserPanel",
                "rememberOpenSessions",
                "resetToDefaults",
            ];
            reject_unknown_keys(obj, ALLOWED_SETTINGS)?;
            let mut out = Map::new();
            for key in ALLOWED_SETTINGS {
                if let Some(val) = opt_bool(obj, key)? {
                    out.insert((*key).to_string(), json!(val));
                }
            }
            if out.is_empty() {
                return Err(AppControlError::invalid_params(
                    "At least one setting flag or 'resetToDefaults' must be provided.",
                ));
            }
            Ok(Value::Object(out))
        }
        _ => Err(AppControlError::unknown_tool(name)),
    }
}
