use std::sync::Arc;

use serde_json::{json, Map, Value};
use tokio::sync::Mutex as TokioMutex;

use crate::app_control::mcp::{
    extract_session_id_from_request_target, session_wakeup_tool_definitions, validate_tool_params,
    SESSION_WAKEUP_TOOL_NAMES,
};
use crate::app_control::AppControlError;
use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::InternalMcpHttpServer;

/// Lightweight built-in MCP server (`helix-wakeups`) that exposes the 0-token
/// conditional wakeup scheduler (`app_schedule_wakeup`, `app_list_wakeups`,
/// `app_cancel_wakeup`) to normal sessions and Captain child workstreams by
/// default without exposing workspace-admin `helix-app` tools.
pub struct WakeupsMcpServer {
    pub port: u16,
    http: InternalMcpHttpServer,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
}

impl WakeupsMcpServer {
    pub async fn start(
        db: Db,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        let event_sink = Arc::new(TokioMutex::new(sink));
        let sink_slot = Arc::clone(&event_sink);

        let http = InternalMcpHttpServer::start("Wakeups", move |target, body| {
            let db_clone = db.clone();
            let sink_ref = Arc::clone(&sink_slot);
            async move {
                let session_id = extract_session_id_from_request_target(&target);
                let current_sink = sink_ref.lock().await.clone();
                dispatch_jsonrpc(&db_clone, current_sink.as_ref(), session_id, &body).await
            }
        })
        .await?;
        let port = http.port();

        Ok(Arc::new(Self {
            port,
            http,
            event_sink,
        }))
    }

    pub async fn set_event_sink(&self, sink: Option<Arc<dyn EventSink>>) {
        let mut guard = self.event_sink.lock().await;
        *guard = sink;
    }

    pub fn bearer_token(&self) -> &str {
        self.http.bearer_token()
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

async fn dispatch_jsonrpc(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<String>,
    body: &[u8],
) -> Option<String> {
    let req: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            return Some(
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {}", e) }
                })
                .to_string(),
            );
        }
    };

    let id = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");

    // JSON-RPC notifications (no id or notifications/*) receive HTTP 202 Accepted.
    if method.starts_with("notifications/") || id.as_ref().map(Value::is_null).unwrap_or(true) {
        return None;
    }

    let req_id = id.unwrap_or(Value::Null);
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    let resp = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "helix-wakeups", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Helix-native 0-token conditional wakeup scheduler for the current session. Use app_schedule_wakeup (with optional checkCommand + wakeOn) to sleep cleanly until an external condition flips or a timer fires, app_list_wakeups to inspect pending wakeups, and app_cancel_wakeup to cancel them."
            }
        }),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "tools": session_wakeup_tool_definitions()
            }
        }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_wakeup_tool(db, sink, session_id.as_deref(), name, &args).await {
                Ok(data) => {
                    let payload = json!({ "ok": true, "data": data });
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{ "type": "text", "text": text }]
                        }
                    })
                }
                Err(err) => {
                    let payload = err.to_json_value();
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": text }]
                        }
                    })
                }
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32601, "message": format!("Method not found: {}", method) }
        }),
    };

    Some(resp.to_string())
}

async fn call_wakeup_tool(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<&str>,
    name: &str,
    args: &Value,
) -> Result<Value, AppControlError> {
    if !SESSION_WAKEUP_TOOL_NAMES.contains(&name) {
        return Err(AppControlError::unknown_tool(name));
    }

    let sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppControlError::permission_denied(format!(
                "{} requires an active session context.",
                name
            ))
        })?;

    let validated = validate_tool_params(name, args)?;
    let empty = Map::new();
    let obj = if validated.is_null() {
        &empty
    } else {
        validated.as_object().ok_or_else(|| {
            AppControlError::invalid_params("Tool arguments must be a JSON object.")
        })?
    };

    match name {
        "app_schedule_wakeup" => {
            let is_captain = crate::captain::is_captain_session(db, sid).await;
            crate::captain_wakeups::handle_session_schedule_wakeup(db, sink, sid, is_captain, obj)
                .await
        }
        "app_list_wakeups" => {
            crate::captain_wakeups::handle_session_list_wakeups(db, sid, obj, false).await
        }
        "app_cancel_wakeup" => {
            crate::captain_wakeups::handle_captain_cancel_wakeup(db, sink, sid, obj).await
        }
        _ => Err(AppControlError::unknown_tool(name)),
    }
}
