use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};

use serde_json::{json, Map, Value};
use sqlx::query_as;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex as TokioMutex};
use uuid::Uuid;

use crate::acp::protocol::PermissionOption;
use crate::db::Db;
use crate::events::EventSink;
use crate::secrets::{
    load_secrets_access_config, resolve_secrets_access_enabled, secret_permission_tool_key,
    SecretStore,
};
use crate::service::{
    cap_pending_permission_payload, emit_console, AcpConsoleEvent, PendingPermission,
};
use crate::teamwork::TeamworkSessionBinding;

#[derive(Clone)]
pub struct SecretsMcpContext {
    pub db: Db,
    pub secret_store: Arc<SecretStore>,
    pub pending_permissions: Arc<TokioMutex<HashMap<String, PendingPermission>>>,
    pub session_allowed_tools: Arc<TokioMutex<HashMap<String, HashSet<String>>>>,
    pub teamwork_session_bindings: Arc<TokioMutex<HashMap<String, TeamworkSessionBinding>>>,
    pub session_console_logs: Arc<StdMutex<HashMap<String, VecDeque<AcpConsoleEvent>>>>,
}

pub struct SecretsMcpServer {
    pub port: u16,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
}

impl SecretsMcpServer {
    pub async fn start(
        ctx: SecretsMcpContext,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind Secrets MCP server: {}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read Secrets MCP addr: {}", e))?
            .port();

        let event_sink = Arc::new(TokioMutex::new(sink));
        let sink_slot = Arc::clone(&event_sink);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let ctx_clone = ctx.clone();
                let sink_clone = Arc::clone(&sink_slot);
                tokio::spawn(async move {
                    let _ = handle_connection(stream, ctx_clone, sink_clone).await;
                });
            }
        });

        Ok(Arc::new(Self { port, event_sink }))
    }

    pub async fn set_event_sink(&self, sink: Option<Arc<dyn EventSink>>) {
        let mut guard = self.event_sink.lock().await;
        *guard = sink;
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }

    pub fn url_for_context(&self, project_id: Option<&str>, session_id: Option<&str>) -> String {
        let mut params = Vec::new();
        if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
            params.push(format!("project_id={}", pid));
        }
        if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
            params.push(format!("session_id={}", sid));
        }
        if params.is_empty() {
            self.url()
        } else {
            format!("http://127.0.0.1:{}/mcp?{}", self.port, params.join("&"))
        }
    }
}

fn extract_query_param(target: &str, key: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.trim() == key {
                let decoded = v.trim();
                if !decoded.is_empty() {
                    return Some(decoded.to_string());
                }
            }
        }
    }
    None
}

async fn handle_connection(
    mut stream: TcpStream,
    ctx: SecretsMcpContext,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
) -> Result<(), String> {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    reader
        .read_line(&mut request_line)
        .await
        .map_err(|e| e.to_string())?;
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];
    let default_project_id = extract_query_param(target, "project_id");
    let default_session_id = extract_query_param(target, "session_id");

    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.map_err(|e| e.to_string())?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    if method == "OPTIONS" {
        write_http_response(
            reader.into_inner(),
            204,
            "No Content",
            "application/json",
            "",
        )
        .await?;
        return Ok(());
    }

    if method != "POST" {
        write_http_response(
            reader.into_inner(),
            405,
            "Method Not Allowed",
            "application/json",
            r#"{"error":"Method not allowed"}"#,
        )
        .await?;
        return Ok(());
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .await
            .map_err(|e| e.to_string())?;
    }
    let stream = reader.into_inner();

    let req: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            let err_json = json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("Parse error: {}", e) }
            })
            .to_string();
            write_http_response(stream, 200, "OK", "application/json", &err_json).await?;
            return Ok(());
        }
    };

    let sink = event_sink.lock().await.clone();
    let response = dispatch_jsonrpc(
        &ctx,
        sink.as_ref(),
        req,
        default_project_id.as_deref(),
        default_session_id.as_deref(),
    )
    .await;

    if let Some(resp) = response {
        let resp_str = resp.to_string();
        write_http_response(stream, 200, "OK", "application/json", &resp_str).await?;
    } else {
        write_http_response(stream, 202, "Accepted", "application/json", "").await?;
    }
    Ok(())
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &str,
) -> Result<(), String> {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: content-type\r\nConnection: close\r\n\r\n",
        status,
        reason,
        content_type,
        body.len()
    );
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if !body.is_empty() {
        stream
            .write_all(body.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
    }
    stream.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

pub fn secrets_tool_definitions() -> Value {
    json!([
        {
            "name": "secrets_list",
            "description": "List available secrets in the Helix Secrets Vault (returns names and descriptions only, never secret values).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "secrets_get",
            "description": "Retrieve a secret's value by name from the Helix Secrets Vault. Requires explicit user permission approval on first access.",
            "inputSchema": {
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Name of the secret to retrieve."
                    },
                    "reason": {
                        "type": "string",
                        "description": "Optional short explanation of why this secret is needed, shown in the user approval prompt."
                    }
                }
            }
        }
    ])
}

async fn dispatch_jsonrpc(
    ctx: &SecretsMcpContext,
    sink: Option<&Arc<dyn EventSink>>,
    req: Value,
    default_project_id: Option<&str>,
    default_session_id: Option<&str>,
) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "helix-secrets",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        })),
        "notifications/initialized" => None,
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": secrets_tool_definitions() }
        })),
        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            let result = execute_tool(
                ctx,
                sink,
                tool_name,
                &args,
                default_project_id,
                default_session_id,
            )
            .await;

            match result {
                Ok(val) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                        }]
                    }
                })),
                Err(msg) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": msg }]
                    }
                })),
            }
        }
        _ => id.map(|req_id| {
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": format!("Method not found: {}", method) }
            })
        }),
    }
}

async fn resolve_effective_project_id(
    db: &Db,
    default_project_id: Option<&str>,
    default_session_id: Option<&str>,
) -> Option<String> {
    if let Some(pid) = default_project_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(pid.to_string());
    }
    if let Some(sid) = default_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let row: Option<(Option<String>,)> =
            query_as("SELECT project_id FROM sessions WHERE id = ?")
                .bind(sid)
                .fetch_optional(db)
                .await
                .ok()
                .flatten();
        if let Some((pid,)) = row {
            return pid.filter(|s| !s.trim().is_empty());
        }
    }
    None
}

async fn check_secrets_access_enabled(
    db: &Db,
    project_id: Option<&str>,
) -> Result<(), String> {
    let global_cfg = load_secrets_access_config(db).await;
    let project_mode: Option<String> = match project_id {
        Some(pid) => {
            let row: Option<(Option<String>,)> =
                query_as("SELECT secrets_access_mode FROM projects WHERE id = ?")
                    .bind(pid)
                    .fetch_optional(db)
                    .await
                    .ok()
                    .flatten();
            row.and_then(|(m,)| m)
        }
        None => None,
    };

    if resolve_secrets_access_enabled(&global_cfg, project_mode.as_deref()) {
        Ok(())
    } else {
        Err("SECRETS_ACCESS_DISABLED: Agent secret access is disabled for this session/project."
            .to_string())
    }
}

/// Checks ONLY exact `secret:<canonical_name>` (case-insensitive) grants in:
/// 1. `session_allowed_tools` for `session_id`
/// 2. project `permission_rules` for `project_id`
/// 3. global `permission_rules`
///
/// Strictly ignores `projects.permission_policy == 'allow_all'`, `session_allow_all`, and `*`.
async fn check_exact_secret_preapproval(
    ctx: &SecretsMcpContext,
    session_id: Option<&str>,
    project_id: Option<&str>,
    tool_key: &str,
) -> Option<&'static str> {
    if let Some(sid) = session_id {
        let allowed = ctx.session_allowed_tools.lock().await;
        if let Some(tools) = allowed.get(sid) {
            if tools.iter().any(|t| t.eq_ignore_ascii_case(tool_key)) {
                return Some("session");
            }
        }
    }

    if let Some(pid) = project_id {
        let row: Option<(String,)> = query_as(
            "SELECT id FROM permission_rules WHERE scope = 'project' AND project_id = ? AND tool_name = ? COLLATE NOCASE LIMIT 1",
        )
        .bind(pid)
        .bind(tool_key)
        .fetch_optional(&ctx.db)
        .await
        .ok()
        .flatten();
        if row.is_some() {
            return Some("project");
        }
    }

    let global_row: Option<(String,)> = query_as(
        "SELECT id FROM permission_rules WHERE scope = 'global' AND tool_name = ? COLLATE NOCASE LIMIT 1",
    )
    .bind(tool_key)
    .fetch_optional(&ctx.db)
    .await
    .ok()
    .flatten();
    if global_row.is_some() {
        return Some("global");
    }

    None
}

async fn execute_tool(
    ctx: &SecretsMcpContext,
    sink: Option<&Arc<dyn EventSink>>,
    tool_name: &str,
    args: &Map<String, Value>,
    default_project_id: Option<&str>,
    default_session_id: Option<&str>,
) -> Result<Value, String> {
    let project_id =
        resolve_effective_project_id(&ctx.db, default_project_id, default_session_id).await;
    let session_id = default_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match tool_name {
        "secrets_list" => {
            check_secrets_access_enabled(&ctx.db, project_id.as_deref()).await?;
            let secrets = ctx.secret_store.list_secrets(&ctx.db).await?;
            let items: Vec<Value> = secrets
                .into_iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "description": s.description,
                    })
                })
                .collect();
            Ok(Value::Array(items))
        }
        "secrets_get" => {
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "INVALID_PARAMS: Missing required parameter 'name'".to_string())?;
            let reason = args
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            check_secrets_access_enabled(&ctx.db, project_id.as_deref()).await?;

            let meta = ctx
                .secret_store
                .get_secret_metadata_by_name(&ctx.db, name)
                .await?
                .ok_or_else(|| {
                    format!("SECRET_NOT_FOUND: Secret '{}' was not found in the vault.", name)
                })?;

            let tool_key = secret_permission_tool_key(&meta.name);

            if let Some(grant_scope) = check_exact_secret_preapproval(
                ctx,
                session_id,
                project_id.as_deref(),
                &tool_key,
            )
            .await
            {
                if let Some(sid) = session_id {
                    emit_console(
                        sink,
                        Some(&ctx.session_console_logs),
                        sid,
                        "info",
                        Some(tool_key.clone()),
                        format!("Auto-approved {} ({})", tool_key, grant_scope),
                    );
                }
            } else {
                let request_id = Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel();
                let effective_session_id = session_id.unwrap_or_default().to_string();

                let title = match reason {
                    Some(r) => format!("Access secret \"{}\" — {}", meta.name, r),
                    None => format!("Access secret \"{}\"", meta.name),
                };

                let mut raw_input_map = Map::new();
                raw_input_map.insert("secretName".to_string(), json!(meta.name));
                raw_input_map.insert("description".to_string(), json!(meta.description));
                if let Some(r) = reason {
                    raw_input_map.insert("reason".to_string(), json!(r));
                }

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
                    "sessionId": effective_session_id,
                    "title": title,
                    "toolName": tool_key,
                    "kind": "secret",
                    "rawInput": Value::Object(raw_input_map),
                    "options": options,
                });

                if let Some(sid) = session_id {
                    if let Some(TeamworkSessionBinding::Worker {
                        run_id,
                        task_key,
                        role,
                        parent_session_id,
                        ..
                    }) = ctx.teamwork_session_bindings.lock().await.get(sid).cloned()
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
                    }
                }

                cap_pending_permission_payload(&mut event_payload);
                ctx.pending_permissions.lock().await.insert(
                    request_id.clone(),
                    PendingPermission {
                        session_id: effective_session_id.clone(),
                        project_id: project_id.clone(),
                        tool_name: tool_key.clone(),
                        event_payload: event_payload.clone(),
                        created_at: chrono::Utc::now(),
                        tx,
                    },
                );

                let parent_sid_for_wake = event_payload
                    .get("parentSessionId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                let _ = crate::notifications::auto_wake_snoozed_session_on_permission(
                    &ctx.db,
                    sink,
                    &effective_session_id,
                    parent_sid_for_wake.as_deref(),
                )
                .await;
                crate::notifications::emit_inbox_updated(
                    sink,
                    "permission_requested",
                    project_id.as_deref(),
                    Some(&effective_session_id),
                );

                if let Some(sid) = session_id {
                    emit_console(
                        sink,
                        Some(&ctx.session_console_logs),
                        sid,
                        "info",
                        Some(tool_key.clone()),
                        format!("Permission requested: {}", title),
                    );
                }

                if let Some(s) = sink {
                    s.emit("acp-permission-request", event_payload);
                }

                let approved = matches!(rx.await, Ok(Some(ref opt)) if opt == "allow");
                if !approved {
                    if let Some(sid) = session_id {
                        emit_console(
                            sink,
                            Some(&ctx.session_console_logs),
                            sid,
                            "info",
                            Some(tool_key.clone()),
                            format!("Denied access to secret '{}'", meta.name),
                        );
                    }
                    return Err(format!(
                        "SECRET_ACCESS_DENIED: User denied access to secret '{}'.",
                        meta.name
                    ));
                }

                if let Some(sid) = session_id {
                    emit_console(
                        sink,
                        Some(&ctx.session_console_logs),
                        sid,
                        "info",
                        Some(tool_key.clone()),
                        format!("Approved access to secret '{}'", meta.name),
                    );
                }
            }

            let secret_value = ctx
                .secret_store
                .get_secret_value_by_name(&ctx.db, &meta.name)
                .await?
                .ok_or_else(|| {
                    format!(
                        "SECRET_NOT_FOUND: Secret '{}' was not found in the vault.",
                        meta.name
                    )
                })?;

            Ok(json!({
                "name": meta.name,
                "value": secret_value.as_str(),
            }))
        }
        other => Err(format!("UNKNOWN_TOOL: Unknown secrets tool '{}'", other)),
    }
}
