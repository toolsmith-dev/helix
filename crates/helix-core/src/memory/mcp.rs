use std::sync::Arc;

use serde_json::{json, Value};
use sqlx::query_scalar;

use crate::db::Db;
use crate::internal_mcp_http::{InternalMcpHandler, InternalMcpHttpServer};
use crate::secrets::SecretStore;

use super::{
    bump_memory_version_for, load_memory_config_with_secrets, resolve_memory_target, MemoryScope,
    MAX_RECALL_ITEMS_MAX,
};

const MAX_CONTENT_BYTES: usize = 8 * 1024;
const MAX_QUERY_BYTES: usize = 2 * 1024;
const MAX_TAGS_COUNT: usize = 16;
const MAX_TAG_LEN: usize = 64;

pub type SessionWriteCallback = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct MemoryMcpServer {
    pub port: u16,
    token: Arc<str>,
}

impl MemoryMcpServer {
    pub async fn start(db: Db) -> Result<Arc<Self>, String> {
        Self::start_with_secrets(db, Arc::new(SecretStore::default()), None).await
    }

    pub async fn start_with_secrets(
        db: Db,
        secret_store: Arc<SecretStore>,
        on_session_write: Option<SessionWriteCallback>,
    ) -> Result<Arc<Self>, String> {
        let handler: InternalMcpHandler = Arc::new(move |target: String, body: Vec<u8>| {
            let db_c = db.clone();
            let secrets_c = Arc::clone(&secret_store);
            let on_write_c = on_session_write.clone();
            Box::pin(async move {
                handle_request(&db_c, &secrets_c, &target, &body, on_write_c.as_ref()).await
            })
        });

        let srv = InternalMcpHttpServer::start(handler).await?;
        Ok(Arc::new(Self {
            port: srv.port,
            token: Arc::clone(&srv.token),
        }))
    }

    pub fn bearer_token(&self) -> &str {
        &self.token
    }

    pub fn url_for_session(&self, session_id: &str, read_only: bool) -> String {
        let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{}/mcp", self.port))
            .expect("valid localhost URL");
        {
            let mut pairs = url.query_pairs_mut();
            let trimmed = session_id.trim();
            if !trimmed.is_empty() {
                pairs.append_pair("session_id", trimmed);
            }
            if read_only {
                pairs.append_pair("ro", "1");
            }
        }
        url.to_string()
    }

    pub fn url_for_scope(&self, project_id: Option<&str>) -> String {
        match project_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(pid) => {
                let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{}", self.port))
                    .expect("valid localhost URL");
                if let Ok(mut segs) = url.path_segments_mut() {
                    segs.push("mcp").push("project").push(pid);
                }
                url.to_string()
            }
            None => format!("http://127.0.0.1:{}/mcp/global", self.port),
        }
    }
}

struct ParsedMcpTarget {
    session_id: Option<String>,
    project_id: Option<String>,
    read_only: bool,
}

fn parse_mcp_target(raw_target: &str) -> ParsedMcpTarget {
    let full = if raw_target.starts_with('/') {
        format!("http://127.0.0.1{}", raw_target)
    } else {
        format!("http://127.0.0.1/{}", raw_target)
    };
    let Ok(url) = reqwest::Url::parse(&full) else {
        return ParsedMcpTarget {
            session_id: None,
            project_id: None,
            read_only: false,
        };
    };

    let mut session_id: Option<String> = None;
    let mut read_only = false;
    for (k, v) in url.query_pairs() {
        if k == "session_id" {
            let t = v.trim();
            if !t.is_empty() {
                session_id = Some(t.to_string());
            }
        } else if k == "ro" {
            let t = v.trim();
            read_only = t == "1" || t.eq_ignore_ascii_case("true");
        }
    }

    let project_id = url.path_segments().and_then(|mut segs| {
        if segs.next() == Some("mcp") && segs.next() == Some("project") {
            segs.next()
                .map(|raw| percent_decode_segment(raw))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        }
    });

    ParsedMcpTarget {
        session_id,
        project_id,
        read_only,
    }
}

fn percent_decode_segment(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn resolve_scope_for_target(db: &Db, parsed: &ParsedMcpTarget) -> Result<MemoryScope, String> {
    if let Some(ref sid) = parsed.session_id {
        let project_id: Option<Option<String>> =
            query_scalar("SELECT project_id FROM sessions WHERE id = ?")
                .bind(sid)
                .fetch_optional(db)
                .await
                .map_err(|e| e.to_string())?;
        return match project_id.flatten().filter(|s| !s.trim().is_empty()) {
            Some(pid) => Ok(MemoryScope::project(pid, None)),
            None => Ok(MemoryScope::global()),
        };
    }

    if let Some(ref pid) = parsed.project_id {
        return Ok(MemoryScope::project(pid.clone(), None));
    }

    Ok(MemoryScope::global())
}

fn tool_definitions(read_only: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "memory_recall",
            "description": "Search live-shared long-term memory across open chats for facts, preferences, or past decisions. Always re-query when asked about personal details or past context.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query" },
                    "limit": { "type": "integer", "description": "Max items to return (1-50)" }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "memory_reflect",
            "description": "Synthesize a reasoned answer from stored long-term memories.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Question to reflect on" }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "memory_list",
            "description": "List recent long-term memories.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }
        }),
    ];

    if !read_only {
        tools.insert(
            1,
            json!({
                "name": "memory_retain",
                "description": "Store durable long-term knowledge: architectural decisions, working or failed settings, user preferences, gotchas, and where things live. Do not store progress updates, timestamps, or one-off task chatter.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "content": { "type": "string", "description": "Durable memory content to store" },
                        "tags": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["content"]
                }
            }),
        );
        tools.push(json!({
            "name": "memory_forget",
            "description": "Delete a specific memory item by id (or Helix documentId).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" }
                },
                "required": ["id"]
            }
        }));
    }

    tools
}

async fn handle_request(
    db: &Db,
    secret_store: &SecretStore,
    raw_target: &str,
    body: &[u8],
    on_session_write: Option<&SessionWriteCallback>,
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

    // JSON-RPC notifications (including `notifications/initialized`) must not receive a response body.
    if method.starts_with("notifications/") || (id_opt.is_none() && method == "notifications/initialized") {
        return None;
    }

    let id = match id_opt {
        Some(v) => v,
        None => return None,
    };

    let parsed = parse_mcp_target(raw_target);

    match method {
        "initialize" => Some(
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "helix-memory", "version": env!("CARGO_PKG_VERSION") }
                }
            })
            .to_string(),
        ),
        "tools/list" => Some(
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": tool_definitions(parsed.read_only) }
            })
            .to_string(),
        ),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            let cfg = load_memory_config_with_secrets(db, secret_store).await;
            if !cfg.retrieval_mode.has_mcp() {
                return Some(mcp_tool_error(
                    id,
                    "Memory MCP tools are disabled in current retrieval mode.",
                ));
            }

            let raw_scope = match resolve_scope_for_target(db, &parsed).await {
                Ok(s) => s,
                Err(e) => return Some(mcp_tool_error(id, &e)),
            };

            let target = match resolve_memory_target(db, secret_store, &raw_scope).await {
                Ok(Some(t)) => t,
                Ok(None) => return Some(mcp_tool_error(id, "Memory provider is disabled.")),
                Err(e) => return Some(mcp_tool_error(id, &e)),
            };

            if parsed.read_only && matches!(tool_name, "memory_retain" | "memory_forget") {
                return Some(mcp_tool_error(
                    id,
                    "Memory write tools are disabled in read-only worker sessions.",
                ));
            }

            let result = match tool_name {
                "memory_recall" => {
                    let q = match args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(s) if s.len() <= MAX_QUERY_BYTES => s,
                        Some(_) => {
                            return Some(mcp_tool_error(
                                id,
                                "Query exceeds maximum length (2048 bytes).",
                            ));
                        }
                        None => {
                            return Some(mcp_tool_error(
                                id,
                                "Missing required non-empty 'query' argument.",
                            ));
                        }
                    };
                    let limit = args
                        .get("limit")
                        .and_then(|v| v.as_u64())
                        .map(|n| (n as usize).clamp(1, MAX_RECALL_ITEMS_MAX))
                        .unwrap_or(target.cfg.max_recall_items);
                    target
                        .provider
                        .recall(&target.scope, q, limit)
                        .await
                        .map(|items| serde_json::to_string_pretty(&items).unwrap_or_default())
                }
                "memory_retain" => {
                    let content = match args
                        .get("content")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(s) if s.len() <= MAX_CONTENT_BYTES => s.to_string(),
                        Some(_) => {
                            return Some(mcp_tool_error(
                                id,
                                "Memory content exceeds maximum length (8192 bytes).",
                            ));
                        }
                        None => {
                            return Some(mcp_tool_error(
                                id,
                                "Missing required non-empty 'content' argument.",
                            ));
                        }
                    };
                    let tags = match parse_and_validate_tags(args.get("tags")) {
                        Ok(t) => t,
                        Err(e) => return Some(mcp_tool_error(id, &e)),
                    };
                    let res = target
                        .provider
                        .retain(&target.scope, content, tags, "mcp".to_string(), false)
                        .await;
                    match res {
                        Ok(item) => {
                            notify_write(&target.key, parsed.session_id.as_deref(), on_session_write);
                            Ok(serde_json::to_string_pretty(&item).unwrap_or_default())
                        }
                        Err(e) => Err(e),
                    }
                }
                "memory_reflect" => {
                    let q = match args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(s) if s.len() <= MAX_QUERY_BYTES => s,
                        Some(_) => {
                            return Some(mcp_tool_error(
                                id,
                                "Query exceeds maximum length (2048 bytes).",
                            ));
                        }
                        None => {
                            return Some(mcp_tool_error(
                                id,
                                "Missing required non-empty 'query' argument.",
                            ));
                        }
                    };
                    target
                        .provider
                        .reflect(&target.scope, q)
                        .await
                        .map(|res| serde_json::to_string_pretty(&res).unwrap_or_default())
                }
                "memory_list" => {
                    let q = args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(qs) = q {
                        if qs.len() > MAX_QUERY_BYTES {
                            return Some(mcp_tool_error(
                                id,
                                "Query exceeds maximum length (2048 bytes).",
                            ));
                        }
                    }
                    let limit = args
                        .get("limit")
                        .and_then(|v| v.as_u64())
                        .map(|n| (n as usize).clamp(1, MAX_RECALL_ITEMS_MAX))
                        .unwrap_or(20);
                    target
                        .provider
                        .list(&target.scope, q, limit)
                        .await
                        .map(|items| serde_json::to_string_pretty(&items).unwrap_or_default())
                }
                "memory_forget" => {
                    let mem_id = match args
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(s) => s,
                        None => {
                            return Some(mcp_tool_error(
                                id,
                                "Missing required non-empty 'id' argument.",
                            ));
                        }
                    };
                    match target.provider.forget(&target.scope, mem_id).await {
                        Ok(_) => {
                            notify_write(&target.key, parsed.session_id.as_deref(), on_session_write);
                            Ok(format!("Forgot memory {}", mem_id))
                        }
                        Err(e) => Err(e),
                    }
                }
                _ => Err(format!("Unknown tool: {}", tool_name)),
            };

            Some(match result {
                Ok(text) => mcp_tool_text(id, &text),
                Err(err) => mcp_tool_error(id, &err),
            })
        }
        _ => Some(
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {}", method) }
            })
            .to_string(),
        ),
    }
}

fn notify_write(
    target_key: &str,
    session_id: Option<&str>,
    on_session_write: Option<&SessionWriteCallback>,
) {
    if let (Some(sid), Some(cb)) = (session_id, on_session_write) {
        cb(sid, target_key);
    } else {
        bump_memory_version_for(target_key);
    }
    super::bump_memory_version();
}

fn parse_and_validate_tags(val: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(v) = val else {
        return Ok(Vec::new());
    };
    if v.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = v.as_array() else {
        return Err("'tags' must be an array of strings".to_string());
    };
    if arr.len() > MAX_TAGS_COUNT {
        return Err(format!("Too many tags (maximum {})", MAX_TAGS_COUNT));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err("All tags must be strings".to_string());
        };
        let t = s.trim();
        if t.is_empty() {
            continue;
        }
        if t.len() > MAX_TAG_LEN {
            return Err(format!("Tag exceeds maximum length ({} chars)", MAX_TAG_LEN));
        }
        out.push(t.to_string());
    }
    Ok(out)
}

fn mcp_tool_text(id: Value, text: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{ "type": "text", "text": text }]
        }
    })
    .to_string()
}

fn mcp_tool_error(id: Value, text: &str) -> String {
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
