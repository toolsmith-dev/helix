use std::collections::HashMap;
use std::sync::{Arc, Weak};

use chrono::Utc;
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::{BoxedMcpFuture, InternalMcpHttpServer};
use crate::service::AcpSessionManager;

use super::{
    add_teamwork_note, apply_auto_generated_roles, dependency_would_cycle, get_teamwork_run,
    get_teamwork_task, list_teamwork_notes, list_teamwork_tasks, upsert_teamwork_tasks,
    TeamworkTask, UpsertTeamworkTaskInput,
};

#[derive(Debug, Clone)]
enum McpCaller {
    Planner { run_id: String },
    Worker { run_id: String, task_id: String },
}

pub struct TeamworkMcpServer {
    pub port: u16,
    http: InternalMcpHttpServer,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
    acp_manager: Arc<TokioMutex<Option<Weak<AcpSessionManager>>>>,
}

impl TeamworkMcpServer {
    pub async fn start(db: Db) -> Result<Arc<Self>, String> {
        let event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>> =
            Arc::new(TokioMutex::new(None));
        let acp_manager: Arc<TokioMutex<Option<Weak<AcpSessionManager>>>> =
            Arc::new(TokioMutex::new(None));
        let sink_clone = Arc::clone(&event_sink);
        let acp_clone = Arc::clone(&acp_manager);

        let http = InternalMcpHttpServer::start("Teamwork", move |path, body| {
            let db_clone = db.clone();
            let sink_ref = Arc::clone(&sink_clone);
            let acp_ref = Arc::clone(&acp_clone);
            handle_mcp_request_boxed(path, body, db_clone, sink_ref, acp_ref)
        })
        .await?;
        let port = http.port();

        Ok(Arc::new(Self {
            port,
            http,
            event_sink,
            acp_manager,
        }))
    }

    pub fn bearer_token(&self) -> &str {
        self.http.bearer_token()
    }

    pub async fn set_event_sink(&self, sink: Option<Arc<dyn EventSink>>) {
        *self.event_sink.lock().await = sink;
    }

    pub async fn set_acp_manager(&self, mgr: &Arc<AcpSessionManager>) {
        *self.acp_manager.lock().await = Some(Arc::downgrade(mgr));
    }

    pub fn url_for_planner(&self, run_id: &str) -> String {
        format!("http://127.0.0.1:{}/mcp/run/{}/planner", self.port, run_id)
    }

    pub fn url_for_worker(&self, run_id: &str, task_id: &str) -> String {
        format!(
            "http://127.0.0.1:{}/mcp/run/{}/task/{}",
            self.port, run_id, task_id
        )
    }
}

/// Handle a network-routed Teamwork MCP JSON-RPC request for a specific worker `(run_id, task_id)`.
/// Called by `helix-server`'s `POST /api/teamwork/mcp/run/{run_id}/task/{task_id}` after verifying
/// the task-scoped bearer token.
pub async fn handle_worker_mcp_jsonrpc(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<Arc<AcpSessionManager>>,
    run_id: &str,
    task_id: &str,
    body: &[u8],
) -> String {
    let caller = Some(McpCaller::Worker {
        run_id: run_id.to_string(),
        task_id: task_id.to_string(),
    });
    handle_jsonrpc(db, sink, acp_manager, caller, body).await
}

fn parse_caller_from_path(path: &str) -> Option<McpCaller> {
    let clean = path.split('?').next().unwrap_or(path);
    let rest = clean.strip_prefix("/mcp/run/")?;
    let mut parts = rest.split('/');
    let run_id = parts.next()?.trim();
    if run_id.is_empty() {
        return None;
    }
    match parts.next() {
        Some("planner") => Some(McpCaller::Planner {
            run_id: run_id.to_string(),
        }),
        Some("task") => {
            let task_id = parts.next()?.trim();
            if task_id.is_empty() {
                None
            } else {
                Some(McpCaller::Worker {
                    run_id: run_id.to_string(),
                    task_id: task_id.to_string(),
                })
            }
        }
        _ => None,
    }
}

fn handle_mcp_request_boxed(
    path: String,
    body: Vec<u8>,
    db: Db,
    sink_ref: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
    acp_ref: Arc<TokioMutex<Option<Weak<AcpSessionManager>>>>,
) -> BoxedMcpFuture {
    Box::pin(async move {
        let sink_opt = sink_ref.lock().await.clone();
        let acp_opt = acp_ref
            .lock()
            .await
            .as_ref()
            .and_then(|weak| weak.upgrade());
        let caller = parse_caller_from_path(&path);
        Some(handle_jsonrpc(&db, sink_opt.as_ref(), acp_opt, caller, &body).await)
    })
}

async fn handle_jsonrpc(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<Arc<AcpSessionManager>>,
    caller: Option<McpCaller>,
    body: &[u8],
) -> String {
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
                "serverInfo": { "name": "helix-teamwork", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Helix teamwork MCP server. Use these tools to read the shared task board, upsert or manage tasks, post handoff notes, and coordinate multi-agent runs."
            }
        })
        .to_string(),
        "notifications/initialized" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string(),
        "tools/list" => {
            let is_planner = matches!(caller, Some(McpCaller::Planner { .. }) | None);
            let mut tools = vec![
                json!({
                    "name": "teamwork_get_board",
                    "description": "Read the shared teamwork task board: goal, task statuses, dependencies, worktree branches, summaries, and recent handoff notes.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {}
                    }
                }),
                json!({
                    "name": "teamwork_post_note",
                    "description": "Post a shared handoff, finding, rework_request, or question note to the teamwork board for other agents and the user.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "kind": { "type": "string", "enum": ["handoff", "finding", "rework_request", "question", "status"] },
                            "content": { "type": "string" }
                        },
                        "required": ["content"]
                    }
                }),
            ];

            if is_planner {
                tools.push(json!({
                    "name": "teamwork_upsert_tasks",
                    "description": "Create or update tasks on the shared teamwork board (and optionally define tailored worker roles in Auto Team mode). Validates that dependencies form a valid DAG.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "roles": {
                                "type": "array",
                                "description": "Optional tailored worker roles to define for this run (used in Auto Team mode).",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "role": { "type": "string", "description": "Lowercase snake_case role key (e.g. backend_engineer, qa_tester)" },
                                        "label": { "type": "string", "description": "Short human-readable role title" },
                                        "instructions": { "type": "string", "description": "Actionable instructions for workers assigned this role" },
                                        "targetNodeId": { "type": "string", "description": "Optional remote worker node ID or name (from Available remote worker nodes) to run all tasks for this role remotely. Omit or null to run locally." }
                                    },
                                    "required": ["role", "label"]
                                }
                            },
                            "tasks": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "taskKey": { "type": "string", "description": "Short key like T1, T2" },
                                        "title": { "type": "string" },
                                        "description": { "type": "string" },
                                        "acceptanceCriteria": { "type": "string" },
                                        "assignedRole": { "type": "string", "description": "implementer, tester, reviewer, or custom role" },
                                        "dependsOn": { "type": "array", "items": { "type": "string" }, "description": "Upstream taskKeys that must complete before this task starts (use [] only for Stage 1 tasks)" },
                                        "useWorktree": { "type": "boolean", "description": "True if this task should run in an isolated git worktree" },
                                        "targetNodeId": { "type": "string", "description": "Optional remote worker node ID or name override for this specific task (overrides the role's targetNodeId)." }
                                    },
                                    "required": ["taskKey", "title", "assignedRole", "dependsOn"]
                                }
                            }
                        },
                        "required": ["tasks"]
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_retry_task",
                    "description": "Restart or re-run any task (including an in-progress, completed, failed, or blocked task) with optional new feedback/instructions, role/agent/model override, and optional downstream reset.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "taskKey": { "type": "string", "description": "Task key (e.g. T3) or task id" },
                            "feedback": { "type": "string", "description": "Optional instructions or steering feedback for the worker" },
                            "resetDownstream": { "type": "boolean", "description": "If true, also reset downstream dependent tasks back to pending" },
                            "assignedRole": { "type": "string" },
                            "agentConnectionId": { "type": "string" },
                            "model": { "type": "string", "description": "Optional model override (shorthand for configOptions.model)" },
                            "configOptions": { "type": "object", "additionalProperties": { "type": "string" } }
                        },
                        "required": ["taskKey"]
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_skip_task",
                    "description": "Mark a task as skipped (aborting its worker if currently in progress) and advance the DAG.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "taskKey": { "type": "string", "description": "Task key (e.g. T3) or task id" },
                            "reason": { "type": "string" }
                        },
                        "required": ["taskKey"]
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_cancel_run",
                    "description": "Cancel the active teamwork run and stop any in-progress workers.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "reason": { "type": "string" }
                        }
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_update_run_config",
                    "description": "Update live run configuration such as maxParallelWorkers, maxRetries, or autoMergeWorktrees.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "maxParallelWorkers": { "type": "integer" },
                            "maxRetries": { "type": "integer" },
                            "autoMergeWorktrees": { "type": "boolean" }
                        }
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_get_worker_messages",
                    "description": "Inspect the recent conversation messages of a task's worker session.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "taskKey": { "type": "string", "description": "Task key (e.g. T2) or task id" },
                            "limit": { "type": "integer", "description": "Number of recent messages to return (default 10, max 50)" }
                        },
                        "required": ["taskKey"]
                    }
                }));
            }

            if !is_planner {
                tools.push(json!({
                    "name": "teamwork_update_task_progress",
                    "description": "Post a concise progress update for your currently assigned task.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "message": { "type": "string" }
                        },
                        "required": ["message"]
                    }
                }));
                tools.push(json!({
                    "name": "teamwork_report_task_result",
                    "description": "Report the final outcome of your assigned task: completed, needs_rework (with targetTaskKey and feedback), or failed.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "outcome": { "type": "string", "enum": ["completed", "needs_rework", "failed"] },
                            "summary": { "type": "string" },
                            "targetTaskKey": { "type": "string", "description": "Upstream task key (e.g. T1) or this task's own key to send back for rework when outcome is needs_rework; must not be a downstream dependent" },
                            "feedback": { "type": "string", "description": "Actionable rework instructions or failure reason" }
                        },
                        "required": ["outcome", "summary"]
                    }
                }));
            }

            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": tools }
            })
            .to_string()
        }
        "tools/call" => {
            let Some(caller) = caller else {
                return json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": "Invalid teamwork MCP scope URL" }
                })
                .to_string();
            };

            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let res = handle_tool_call(db, sink, acp_manager, &caller, name, &args).await;
            match res {
                Ok(text) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": text }]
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

async fn resolve_task_by_key_or_id(
    db: &Db,
    run_id: &str,
    key_or_id: &str,
) -> Result<TeamworkTask, String> {
    let needle = key_or_id.trim();
    if needle.is_empty() {
        return Err("Missing 'taskKey'".to_string());
    }
    let tasks = list_teamwork_tasks(db, run_id).await?;
    tasks
        .into_iter()
        .find(|t| t.id == needle || t.task_key.eq_ignore_ascii_case(needle))
        .ok_or_else(|| format!("Task '{}' not found in run {}", needle, run_id))
}

async fn handle_tool_call(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: Option<Arc<AcpSessionManager>>,
    caller: &McpCaller,
    name: &str,
    args: &Value,
) -> Result<String, String> {
    let run_id = match caller {
        McpCaller::Planner { run_id } => run_id.as_str(),
        McpCaller::Worker { run_id, .. } => run_id.as_str(),
    };

    match name {
        "teamwork_get_board" => {
            let run = get_teamwork_run(db, run_id).await?;
            let mut tasks = list_teamwork_tasks(db, run_id).await?;
            let _ =
                super::engine::reconcile_run_worktree_merge_status(db, sink, &run, &mut tasks).await;
            let notes = list_teamwork_notes(db, run_id).await?;
            let recent_notes: Vec<_> = notes.into_iter().rev().take(20).collect();
            Ok(serde_json::to_string_pretty(&json!({
                "runId": run.id,
                "goal": run.goal_prompt,
                "status": run.status,
                "tasks": tasks,
                "recentNotes": recent_notes,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_upsert_tasks" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may upsert tasks".to_string());
            }
            let tasks_val = args
                .get("tasks")
                .cloned()
                .ok_or_else(|| "Missing 'tasks' array".to_string())?;
            let inputs: Vec<UpsertTeamworkTaskInput> =
                serde_json::from_value(tasks_val.clone())
                    .map_err(|e| format!("Invalid tasks: {}", e))?;
            let incoming_roles: Vec<Value> = args
                .get("roles")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let task_roles: Vec<String> = inputs.iter().map(|t| t.assigned_role.clone()).collect();
            let _ = apply_auto_generated_roles(db, sink, run_id, &incoming_roles, &task_roles).await;
            let _ = upsert_teamwork_tasks(db, sink, run_id.to_string(), inputs).await?;
            let _ = super::apply_task_target_nodes_from_json(db, sink, run_id, &tasks_val).await;
            let saved = list_teamwork_tasks(db, run_id).await?;
            if let Some(mgr) = acp_manager {
                if let Ok(run) = get_teamwork_run(db, run_id).await {
                    if run.status == "running" {
                        let notifier = mgr
                            .teamwork_run_notifiers
                            .lock()
                            .await
                            .get(run_id)
                            .cloned();
                        if let Some(notify) = notifier {
                            notify.notify_one();
                        } else {
                            let sink_bg = sink.cloned();
                            let db_bg = db.clone();
                            let run_id_bg = run_id.to_string();
                            tokio::spawn(async move {
                                super::engine::execute_teamwork_dag(
                                    sink_bg,
                                    db_bg,
                                    mgr,
                                    run_id_bg,
                                )
                                .await;
                            });
                        }
                    }
                }
            }
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "taskCount": saved.len(),
                "tasks": saved.iter().map(|t| json!({
                    "id": t.id,
                    "taskKey": t.task_key,
                    "title": t.title,
                    "assignedRole": t.assigned_role,
                    "useWorktree": t.use_worktree,
                    "targetNodeId": t.target_node_id,
                    "status": t.status,
                })).collect::<Vec<_>>(),
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_retry_task" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may retry tasks".to_string());
            }
            let mgr = acp_manager
                .ok_or_else(|| "Orchestrator manager is not attached to Teamwork MCP".to_string())?;
            let key_or_id = args
                .get("taskKey")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let task = resolve_task_by_key_or_id(db, run_id, key_or_id).await?;
            let feedback = args
                .get("feedback")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let reset_downstream = args
                .get("resetDownstream")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let assigned_role = args
                .get("assignedRole")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let agent_connection_id = args
                .get("agentConnectionId")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut config_options: Option<HashMap<String, String>> = args
                .get("configOptions")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid configOptions: {}", e))?;
            if let Some(model) = args
                .get("model")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                let mut opts = config_options.unwrap_or_else(|| {
                    serde_json::from_str::<HashMap<String, String>>(&task.config_options_json)
                        .unwrap_or_default()
                });
                opts.insert("model".to_string(), model);
                config_options = Some(opts);
            }

            let updated = super::engine::orchestrator_retry_teamwork_task(
                sink.cloned(),
                db.clone(),
                mgr,
                task.id,
                feedback,
                reset_downstream,
                assigned_role,
                agent_connection_id,
                config_options,
            )
            .await?;
            let run = get_teamwork_run(db, run_id).await?;
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "taskId": updated.id,
                "taskKey": updated.task_key,
                "status": updated.status,
                "runStatus": run.status,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_skip_task" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may skip tasks".to_string());
            }
            let mgr = acp_manager
                .ok_or_else(|| "Orchestrator manager is not attached to Teamwork MCP".to_string())?;
            let key_or_id = args
                .get("taskKey")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let task = resolve_task_by_key_or_id(db, run_id, key_or_id).await?;
            if let Some(reason) = args
                .get("reason")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run_id.to_string(),
                    Some(task.id.clone()),
                    "planner".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!("Skipped {}: {}", task.task_key, reason),
                )
                .await;
            }
            let updated = super::engine::skip_teamwork_task(
                sink.cloned(),
                db.clone(),
                mgr,
                task.id,
            )
            .await?;
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "taskId": updated.id,
                "taskKey": updated.task_key,
                "status": updated.status,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_cancel_run" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may cancel the run".to_string());
            }
            let mgr = acp_manager
                .ok_or_else(|| "Orchestrator manager is not attached to Teamwork MCP".to_string())?;
            if let Some(reason) = args
                .get("reason")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                let _ = add_teamwork_note(
                    db,
                    sink,
                    run_id.to_string(),
                    None,
                    "planner".to_string(),
                    "Orchestrator".to_string(),
                    "status".to_string(),
                    format!("Run cancelled: {}", reason),
                )
                .await;
            }
            let run = super::engine::cancel_teamwork_run(
                sink.cloned(),
                db.clone(),
                mgr,
                run_id.to_string(),
            )
            .await?;
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "runId": run.id,
                "status": run.status,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_update_run_config" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may update run config".to_string());
            }
            let mgr = acp_manager
                .ok_or_else(|| "Orchestrator manager is not attached to Teamwork MCP".to_string())?;
            let max_retries = args.get("maxRetries").and_then(|v| v.as_i64());
            let max_parallel_workers = args.get("maxParallelWorkers").and_then(|v| v.as_i64());
            let auto_merge_worktrees = args.get("autoMergeWorktrees").and_then(|v| v.as_bool());
            let updated = super::engine::update_teamwork_run_config(
                sink.cloned(),
                db.clone(),
                mgr,
                run_id.to_string(),
                max_retries,
                max_parallel_workers,
                None,
                auto_merge_worktrees,
            )
            .await?;
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "runId": updated.id,
                "configJson": updated.config_json,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_get_worker_messages" => {
            if !matches!(caller, McpCaller::Planner { .. }) {
                return Err("Only the Planner may inspect worker messages".to_string());
            }
            let key_or_id = args
                .get("taskKey")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let task = resolve_task_by_key_or_id(db, run_id, key_or_id).await?;
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(10)
                .clamp(1, 50) as usize;
            let Some(wsid) = task.worker_session_id else {
                return Ok(serde_json::to_string_pretty(&json!({
                    "taskKey": task.task_key,
                    "status": task.status,
                    "workerSessionId": Value::Null,
                    "messages": [],
                }))
                .map_err(|e| e.to_string())?);
            };
            let msgs = crate::service::list_messages_for_session(db, wsid.clone()).await?;
            let total = msgs.len();
            let start = total.saturating_sub(limit);
            let recent: Vec<Value> = msgs[start..]
                .iter()
                .map(|m| {
                    let truncated: String = m.content.chars().take(2000).collect();
                    json!({
                        "role": m.role,
                        "content": truncated,
                        "createdAt": m.created_at,
                    })
                })
                .collect();
            Ok(serde_json::to_string_pretty(&json!({
                "taskKey": task.task_key,
                "status": task.status,
                "workerSessionId": wsid,
                "messages": recent,
            }))
            .map_err(|e| e.to_string())?)
        }
        "teamwork_post_note" => {
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("handoff")
                .to_string();
            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let (task_id, author_role, author_label) = match caller {
                McpCaller::Planner { .. } => {
                    (None, "planner".to_string(), "Planner".to_string())
                }
                McpCaller::Worker { task_id, .. } => {
                    let task = get_teamwork_task(db, task_id).await?;
                    (
                        Some(task.id.clone()),
                        task.assigned_role.clone(),
                        format!("{} ({})", task.assigned_role, task.task_key),
                    )
                }
            };
            let note = add_teamwork_note(
                db,
                sink,
                run_id.to_string(),
                task_id,
                author_role,
                author_label,
                kind,
                content,
            )
            .await?;
            Ok(json!({ "ok": true, "noteId": note.id }).to_string())
        }
        "teamwork_update_task_progress" => {
            let McpCaller::Worker { task_id, .. } = caller else {
                return Err("Only workers can update task progress".to_string());
            };
            let msg = args
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if msg.is_empty() {
                return Err("Progress message cannot be empty".to_string());
            }
            let task = get_teamwork_task(db, task_id).await?;
            add_teamwork_note(
                db,
                sink,
                run_id.to_string(),
                Some(task.id.clone()),
                task.assigned_role.clone(),
                format!("{} ({})", task.assigned_role, task.task_key),
                "status".to_string(),
                msg,
            )
            .await?;
            Ok(json!({ "ok": true }).to_string())
        }
        "teamwork_report_task_result" => {
            let McpCaller::Worker { task_id, .. } = caller else {
                return Err("Only workers can report task results".to_string());
            };
            let outcome = args
                .get("outcome")
                .and_then(|v| v.as_str())
                .unwrap_or("completed")
                .trim()
                .to_lowercase();
            let summary = args
                .get("summary")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let target_key = args
                .get("targetTaskKey")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let feedback = args
                .get("feedback")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let status = match outcome.as_str() {
                "completed" => "completed",
                "needs_rework" => "needs_rework",
                "failed" => "failed",
                other => {
                    return Err(format!(
                        "Invalid outcome '{}'; expected completed, needs_rework, or failed",
                        other
                    ))
                }
            };

            if status == "needs_rework" {
                if let Some(target) = &target_key {
                    let task = get_teamwork_task(db, task_id).await?;
                    if target != &task.task_key {
                        let tasks = list_teamwork_tasks(db, run_id).await?;
                        if !tasks.iter().any(|t| t.task_key == *target) {
                            return Err(format!(
                                "targetTaskKey '{}' does not match any task in this run",
                                target
                            ));
                        }
                        if dependency_would_cycle(&task.task_key, target, &tasks) {
                            return Err(format!(
                                "targetTaskKey '{}' is downstream of '{}' and would create a dependency cycle; report needs_rework targeting '{}' itself or an upstream task",
                                target, task.task_key, task.task_key
                            ));
                        }
                    }
                }
            }

            let encoded_feedback = if status == "needs_rework" {
                Some(
                    json!({
                        "targetTaskKey": target_key,
                        "feedback": feedback.clone().unwrap_or_else(|| summary.clone()),
                    })
                    .to_string(),
                )
            } else {
                feedback.clone()
            };

            if status == "completed" {
                // Auto-commit any uncommitted worktree edits before flipping status to
                // `completed` so the task branch immediately contains the worker's deliverables
                // and cannot look ancestor-equal to HEAD during concurrent status polls.
                if let Err(err) =
                    super::engine::auto_commit_task_worktree(db, sink, task_id).await
                {
                    let task_label = get_teamwork_task(db, task_id)
                        .await
                        .map(|t| t.task_key)
                        .unwrap_or_else(|_| task_id.to_string());
                    let _ = add_teamwork_note(
                        db,
                        sink,
                        run_id.to_string(),
                        Some(task_id.to_string()),
                        "system".to_string(),
                        "Orchestrator".to_string(),
                        "status".to_string(),
                        format!(
                            "Warning: failed to auto-commit worktree changes for {}: {}",
                            task_label, err
                        ),
                    )
                    .await;
                }
            }

            let now = Utc::now();
            if matches!(status, "completed" | "failed") {
                query(
                    "UPDATE teamwork_tasks SET status = ?, result_summary = ?, rework_feedback = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
                )
                .bind(status)
                .bind(&summary)
                .bind(&encoded_feedback)
                .bind(&now)
                .bind(&now)
                .bind(&now)
                .bind(task_id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            } else {
                query(
                    "UPDATE teamwork_tasks SET status = ?, result_summary = ?, rework_feedback = ?, completed_at = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(status)
                .bind(&summary)
                .bind(&encoded_feedback)
                .bind(&now)
                .bind(task_id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            }

            Ok(json!({ "ok": true, "status": status }).to_string())
        }
        other => Err(format!("Unknown tool '{}'", other)),
    }
}
