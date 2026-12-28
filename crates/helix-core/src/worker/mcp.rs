use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::InternalMcpHttpServer;
use crate::worker_nodes;

use super::container::CliContainerRuntime;
use super::delegate::{
    delegate_remote_task_with_context, DelegateRemoteTaskInput, WorkerDelegationContext,
};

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

/// Built-in HTTP JSON-RPC MCP server (`helix-workers`) that lets any chat agent
/// discover enabled remote worker nodes, dispatch tasks to them in parallel,
/// and check their live status and output.
pub struct WorkerMcpServer {
    pub port: u16,
    http: InternalMcpHttpServer,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
}

impl WorkerMcpServer {
    pub async fn start(
        db: Db,
        ctx: WorkerDelegationContext,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        let event_sink = Arc::new(TokioMutex::new(sink));
        let sink_slot = Arc::clone(&event_sink);

        let http = InternalMcpHttpServer::start("Worker", move |target, body| {
            let db_clone = db.clone();
            let ctx_clone = ctx.clone();
            let sink_clone = Arc::clone(&sink_slot);
            async move {
                let session_id = extract_session_id_from_request_target(&target);
                let req: Value = match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(e) => {
                        return Some(
                            json!({
                                "jsonrpc": "2.0",
                                "id": Value::Null,
                                "error": { "code": -32700, "message": format!("Invalid JSON: {}", e) }
                            })
                            .to_string(),
                        );
                    }
                };
                let sink = sink_clone.lock().await.clone();
                handle_rpc_request(&db_clone, &ctx_clone, sink, session_id.as_deref(), &req)
                    .await
                    .map(|val| serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_string()))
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

    pub fn bearer_token(&self) -> &str {
        self.http.bearer_token()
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

pub fn worker_mcp_tools_schema() -> Value {
    json!([
        {
            "name": "worker_list_nodes",
            "description": "List all enabled remote worker nodes configured in Helix (including OS, arch, kind, labels, and live CPU/RAM/disk/workstream telemetry when available). Call this first when the user asks to test or run tasks on remote machines such as Linux, macOS, SSH hosts, or containers.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "worker_dispatch",
            "description": "Dispatch a coding or test task to a remote worker node. Automatically snapshots the current local git branch (including uncommitted edits) and syncs it to the remote worker via git bundle. By default runs in parallel (wait=false) and returns immediately with remoteTaskId and sessionId so you can dispatch to multiple machines at once and check progress with worker_get_status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetNodeId": {
                        "type": "string",
                        "description": "ID of the worker node from worker_list_nodes (optional if targetNodeName is provided)."
                    },
                    "targetNodeName": {
                        "type": "string",
                        "description": "Case-insensitive name of the worker node (e.g. 'Linux Box', 'Mac Mini') if targetNodeId is not provided."
                    },
                    "prompt": {
                        "type": "string",
                        "description": "Clear instructions for the remote worker agent (e.g. 'Run cargo test --workspace and npm test, and report any failures')."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional short title for the remote worker task."
                    },
                    "useWorktree": {
                        "type": "boolean",
                        "description": "Isolate the remote task in a detached git worktree (default: true)."
                    },
                    "keepAlive": {
                        "type": "boolean",
                        "description": "Keep the remote session and worktree alive after completion (default: false)."
                    },
                    "wait": {
                        "type": "boolean",
                        "description": "When false (default), returns immediately with status='running' so multiple remote workers can run in parallel. Set true to wait until completion."
                    }
                },
                "required": ["prompt"]
            }
        },
        {
            "name": "worker_get_status",
            "description": "Check the live status, error, and output of remote worker tasks dispatched from this session. Pass remoteTaskId for a specific task, or omit it to list all remote worker tasks for this session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "remoteTaskId": {
                        "type": "string",
                        "description": "Optional specific remoteTaskId returned by worker_dispatch."
                    }
                }
            }
        }
    ])
}

pub async fn handle_rpc_request(
    db: &Db,
    ctx: &WorkerDelegationContext,
    sink: Option<Arc<dyn EventSink>>,
    session_id: Option<&str>,
    req: &Value,
) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "helix-workers",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "instructions": "Helix remote workers MCP server. Call worker_list_nodes first to discover available remote machines, worker_dispatch to run tasks remotely, and worker_get_status to check progress."
            }
        })),
        "notifications/initialized" => None,
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "result": {}
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "result": {
                "tools": worker_mcp_tools_schema()
            }
        })),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let result = match tool_name {
                "worker_list_nodes" => handle_list_nodes(db, ctx).await,
                "worker_dispatch" => handle_dispatch(db, ctx, sink, session_id, &args).await,
                "worker_get_status" => handle_get_status(ctx, session_id, &args).await,
                other => Err(format!("Unknown helix-workers tool '{}'", other)),
            };

            let mcp_result = match result {
                Ok(data) => json!({
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string_pretty(&data).unwrap_or_else(|_| data.to_string())
                    }],
                    "isError": false
                }),
                Err(err) => json!({
                    "content": [{
                        "type": "text",
                        "text": err
                    }],
                    "isError": true
                }),
            };

            Some(json!({
                "jsonrpc": "2.0",
                "id": id.unwrap_or(Value::Null),
                "result": mcp_result
            }))
        }
        _ => {
            id.map(|req_id| {
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {
                        "code": -32601,
                        "message": format!("Method not found: {}", method)
                    }
                })
            })
        }
    }
}

async fn handle_list_nodes(db: &Db, ctx: &WorkerDelegationContext) -> Result<Value, String> {
    let nodes = worker_nodes::list_worker_nodes(db).await?;
    let global_settings = crate::ui_preferences::get_ui_settings(db).await;
    let queued_by_node = ctx.workstream_governor.queued_counts_by_node();

    let mut enabled: Vec<Value> = Vec::new();
    for n in nodes.into_iter().filter(|n| n.enabled) {
        let telemetry = if n.kind == worker_nodes::WORKER_KIND_REMOTE_HELIX {
            worker_nodes::get_or_refresh_remote_worker_telemetry(
                db,
                &ctx.secret_store,
                &n,
                &ctx.worker_telemetry,
                std::time::Duration::from_secs(15),
                std::time::Duration::from_secs(2),
            )
            .await
        } else {
            ctx.worker_telemetry.get(&n.id)
        };
        let guards = n.effective_resource_guards(&global_settings);
        let queued_count = queued_by_node.get(&n.id).copied().unwrap_or(0);
        let telemetry_val = telemetry.map(|t| {
            json!({
                "cpuUsagePercent": t.cpu_usage_percent,
                "cpuCores": t.cpu_cores,
                "ramUsedBytes": t.ram_used_bytes,
                "ramTotalBytes": t.ram_total_bytes,
                "ramUsedGb": t.ram_used_gb,
                "ramTotalGb": t.ram_total_gb,
                "ramUsedPercent": t.ram_used_percent,
                "diskFreeGb": t.disk_free_gb,
                "diskTotalGb": t.disk_total_gb,
                "diskMount": t.disk_mount,
                "activeSessions": t.active_sessions,
                "activeWorkstreams": t.active_workstreams,
                "queuedWorkstreams": queued_count.max(t.queued_workstreams),
                "collectedAt": t.collected_at,
            })
        });
        enabled.push(json!({
            "id": n.id,
            "name": n.name,
            "kind": n.kind,
            "os": n.os,
            "arch": n.arch,
            "version": n.version,
            "labels": n.labels,
            "defaultAgentConnectionId": n.default_agent_connection_id,
            "lastSeenAt": n.last_seen_at,
            "maxConcurrentWorkstreams": guards.max_concurrent_workstreams,
            "queuedWorkstreams": queued_count,
            "telemetry": telemetry_val,
        }));
    }
    Ok(json!({
        "count": enabled.len(),
        "nodes": enabled
    }))
}

async fn handle_dispatch(
    db: &Db,
    ctx: &WorkerDelegationContext,
    sink: Option<Arc<dyn EventSink>>,
    session_id: Option<&str>,
    args: &Value,
) -> Result<Value, String> {
    let parent_session_id = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Cannot dispatch remote worker without an active session context.".to_string())?;

    let prompt = args
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "prompt is required".to_string())?
        .to_string();

    let requested_id = args
        .get("targetNodeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let requested_name = args
        .get("targetNodeName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let nodes = worker_nodes::list_worker_nodes(db).await?;
    let enabled_nodes: Vec<_> = nodes.into_iter().filter(|n| n.enabled).collect();

    let target_node = if let Some(id) = requested_id {
        enabled_nodes.iter().find(|n| n.id == id)
    } else if let Some(name) = requested_name {
        let lower = name.to_lowercase();
        enabled_nodes
            .iter()
            .find(|n| n.name.to_lowercase() == lower)
            .or_else(|| {
                enabled_nodes
                    .iter()
                    .find(|n| n.name.to_lowercase().contains(&lower))
            })
            .or_else(|| {
                enabled_nodes.iter().find(|n| {
                    n.os.as_deref()
                        .map(|o| o.to_lowercase().contains(&lower))
                        .unwrap_or(false)
                        || n.labels.iter().any(|l| l.to_lowercase() == lower)
                })
            })
    } else {
        return Err("Either targetNodeId or targetNodeName is required.".to_string());
    };

    let Some(node) = target_node else {
        let available: Vec<String> = enabled_nodes
            .iter()
            .map(|n| format!("{} (id={}, os={:?}, labels={:?})", n.name, n.id, n.os, n.labels))
            .collect();
        return Err(format!(
            "No matching enabled worker node found. Available nodes: [{}]",
            available.join(", ")
        ));
    };

    let title = args
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let use_worktree = args
        .get("useWorktree")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let keep_alive = args
        .get("keepAlive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let wait = args.get("wait").and_then(|v| v.as_bool()).unwrap_or(false);
    let propagate_skills = args.get("propagateSkills").and_then(|v| v.as_bool());

    let res = delegate_remote_task_with_context(
        sink,
        db,
        ctx,
        DelegateRemoteTaskInput {
            parent_session_id: parent_session_id.to_string(),
            target_node_id: node.id.clone(),
            prompt,
            title,
            agent_connection_id: None,
            use_worktree,
            keep_alive,
            auto_approve: true,
            config_options: HashMap::new(),
            detach: !wait,
            propagate_skills,
            render_markdown: true,
        },
        None,
        Arc::new(CliContainerRuntime),
    )
    .await?;

    Ok(json!(res))
}

async fn handle_get_status(
    ctx: &WorkerDelegationContext,
    session_id: Option<&str>,
    args: &Value,
) -> Result<Value, String> {
    if let Some(task_id) = args
        .get("remoteTaskId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let Some(entry) = ctx.remote_delegations.get(task_id).await else {
            return Err(format!("Remote worker task '{}' not found.", task_id));
        };
        return Ok(json!(entry));
    }

    let parent_session_id = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "No active session context for worker_get_status.".to_string())?;
    let tasks = ctx
        .remote_delegations
        .list_for_parent(parent_session_id)
        .await;
    Ok(json!({
        "count": tasks.len(),
        "tasks": tasks
    }))
}
