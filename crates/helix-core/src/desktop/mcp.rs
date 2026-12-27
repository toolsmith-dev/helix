use std::sync::Arc;

use serde_json::{json, Value};

use crate::internal_mcp_http::InternalMcpHttpServer;

use super::DesktopManager;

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

/// Internal HTTP JSON-RPC MCP server (`helix-desktop`) giving ACP sessions isolated
/// virtual X11 desktop control via `helix-space`.
pub struct DesktopMcpServer {
    pub port: u16,
    http: InternalMcpHttpServer,
}

impl DesktopMcpServer {
    pub async fn start(manager: Arc<DesktopManager>) -> Result<Arc<Self>, String> {
        let http = InternalMcpHttpServer::start("Desktop", move |target, body| {
            let mgr = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id_from_request_target(&target)
                    .unwrap_or_else(|| "default".to_string());
                Some(handle_jsonrpc(&mgr, &session_id, &body).await)
            }
        })
        .await?;
        let port = http.port();
        Ok(Arc::new(Self { port, http }))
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

pub fn desktop_tool_definitions() -> Value {
    json!([
        {
            "name": "desktop_status",
            "description": "Inspect this session's isolated virtual display (DISPLAY=:N, resolution, VNC/noVNC info, and running windows). Pass ensureActive=true to lazily start the virtual display if not yet running.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ensureActive": {
                        "type": "boolean",
                        "default": false,
                        "description": "When true, lazily allocates a virtual display for this session if one is not yet active."
                    }
                }
            }
        },
        {
            "name": "desktop_screenshot",
            "description": "Capture a screenshot (PNG or JPEG) of this session's isolated virtual display (DISPLAY=:N), returning both an inline image block and the saved artifact file path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "format": {
                        "type": "string",
                        "enum": ["png", "jpeg", "jpg"],
                        "default": "png",
                        "description": "Image format ('png' or 'jpeg')."
                    },
                    "quality": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "default": 85,
                        "description": "JPEG quality (1-100, ignored for PNG)."
                    }
                }
            }
        },
        {
            "name": "desktop_click",
            "description": "Move the pointer to (x, y) and click inside this session's isolated virtual display.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "x": { "type": "integer", "minimum": 0, "description": "Horizontal pixel coordinate." },
                    "y": { "type": "integer", "minimum": 0, "description": "Vertical pixel coordinate." },
                    "button": {
                        "type": "string",
                        "enum": ["left", "right", "middle"],
                        "default": "left",
                        "description": "Mouse button to click."
                    },
                    "double": {
                        "type": "boolean",
                        "default": false,
                        "description": "Whether to double-click."
                    }
                },
                "required": ["x", "y"]
            }
        },
        {
            "name": "desktop_move_mouse",
            "description": "Move the mouse cursor to (x, y) inside this session's isolated virtual display.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "x": { "type": "integer", "minimum": 0, "description": "Horizontal pixel coordinate." },
                    "y": { "type": "integer", "minimum": 0, "description": "Vertical pixel coordinate." }
                },
                "required": ["x", "y"]
            }
        },
        {
            "name": "desktop_type",
            "description": "Type literal text into the focused window inside this session's isolated virtual display.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "Text to type." },
                    "delayMs": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 500,
                        "default": 12,
                        "description": "Inter-keystroke delay in milliseconds."
                    }
                },
                "required": ["text"]
            }
        },
        {
            "name": "desktop_key",
            "description": "Send a key or key combination (e.g. 'Return', 'ctrl+c', 'Alt+Tab', 'Escape') inside this session's isolated virtual display.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "combo": {
                        "type": "string",
                        "description": "Key or modifier+key combination (e.g. 'Return', 'ctrl+c', 'Alt+Tab')."
                    }
                },
                "required": ["combo"]
            }
        },
        {
            "name": "desktop_scroll",
            "description": "Move to (x, y) and scroll vertically inside this session's isolated virtual display. Positive deltaY scrolls down; negative deltaY scrolls up.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "x": { "type": "integer", "minimum": 0, "description": "Horizontal pixel coordinate." },
                    "y": { "type": "integer", "minimum": 0, "description": "Vertical pixel coordinate." },
                    "deltaY": {
                        "type": "integer",
                        "description": "Vertical scroll amount (positive = down, negative = up)."
                    }
                },
                "required": ["x", "y", "deltaY"]
            }
        },
        {
            "name": "desktop_launch_app",
            "description": "Launch a GUI application detached inside this session's isolated virtual display (DISPLAY=:N).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Executable or command name to launch (e.g. 'chromium', 'firefox', 'xterm')."
                    },
                    "args": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional command-line arguments."
                    }
                },
                "required": ["command"]
            }
        }
    ])
}

async fn handle_jsonrpc(manager: &DesktopManager, session_id: &str, body: &[u8]) -> String {
    let Ok(req) = serde_json::from_slice::<Value>(body) else {
        return json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32700, "message": "Parse error" }
        })
        .to_string();
    };

    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "helix-desktop", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Helix isolated virtual desktop MCP server (helix-space). Each session has its own dedicated DISPLAY=:N that is lazily allocated on first desktop action so parallel sessions never interfere with each other's pointer, keyboard, or window focus. Use desktop_status, desktop_launch_app, desktop_screenshot, desktop_click, desktop_move_mouse, desktop_type, desktop_key, and desktop_scroll."
            }
        })
        .to_string(),
        "notifications/initialized" => {
            json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string()
        }
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": desktop_tool_definitions()
            }
        })
        .to_string(),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_tool(manager, session_id, name, &args).await {
                Ok(content_blocks) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": content_blocks
                    }
                })
                .to_string(),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": err }]
                    }
                })
                .to_string(),
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {}", method) }
        })
        .to_string(),
    }
}

fn require_i32(args: &Value, field: &str) -> Result<i32, String> {
    let raw = args
        .get(field)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| format!("Missing or invalid integer '{}'", field))?;
    i32::try_from(raw).map_err(|_| format!("Integer '{}' out of range", field))
}

async fn call_tool(
    manager: &DesktopManager,
    session_id: &str,
    name: &str,
    args: &Value,
) -> Result<Vec<Value>, String> {
    match name {
        "desktop_status" => {
            let ensure_active = args
                .get("ensureActive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let report = manager.status(session_id, ensure_active).await?;
            let text =
                serde_json::to_string_pretty(&report).unwrap_or_else(|_| json!(report).to_string());
            Ok(vec![json!({ "type": "text", "text": text })])
        }
        "desktop_screenshot" => {
            let format = args.get("format").and_then(|v| v.as_str());
            let quality = args
                .get("quality")
                .and_then(|v| v.as_u64())
                .map(|q| q.min(100) as u8);
            let shot = manager.screenshot(session_id, format, quality).await?;
            let meta = json!({
                "sessionId": shot.session_id,
                "display": shot.display,
                "resolution": shot.resolution,
                "format": shot.format,
                "mimeType": shot.mime_type,
                "bytes": shot.bytes,
                "path": shot.path,
                "base64Length": shot.base64.len(),
            });
            Ok(vec![
                json!({
                    "type": "image",
                    "data": shot.base64,
                    "mimeType": shot.mime_type,
                }),
                json!({
                    "type": "text",
                    "text": serde_json::to_string_pretty(&meta).unwrap_or_else(|_| meta.to_string()),
                }),
            ])
        }
        "desktop_click" => {
            let x = require_i32(args, "x")?;
            let y = require_i32(args, "y")?;
            let button = args.get("button").and_then(|v| v.as_str());
            let double = args.get("double").and_then(|v| v.as_bool()).unwrap_or(false);
            let res = manager.click(session_id, x, y, button, double).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        "desktop_move_mouse" => {
            let x = require_i32(args, "x")?;
            let y = require_i32(args, "y")?;
            let res = manager.move_mouse(session_id, x, y).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        "desktop_type" => {
            let text = args
                .get("text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing 'text'".to_string())?;
            let delay_ms = args.get("delayMs").and_then(|v| v.as_u64());
            let res = manager.type_text(session_id, text, delay_ms).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        "desktop_key" => {
            let combo = args
                .get("combo")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing 'combo'".to_string())?;
            let res = manager.press_key(session_id, combo).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        "desktop_scroll" => {
            let x = require_i32(args, "x")?;
            let y = require_i32(args, "y")?;
            let delta_y = require_i32(args, "deltaY")?;
            let res = manager.scroll(session_id, x, y, delta_y).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        "desktop_launch_app" => {
            let command = args
                .get("command")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing 'command'".to_string())?;
            let cmd_args: Vec<String> = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let res = manager.launch_app(session_id, command, &cmd_args).await?;
            Ok(vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
            })])
        }
        _ => Err(format!("Unknown helix-desktop tool: {}", name)),
    }
}
