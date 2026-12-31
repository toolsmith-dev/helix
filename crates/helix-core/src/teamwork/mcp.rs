use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};

use chrono::Utc;
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::{BoxedMcpFuture, InternalMcpHttpServer};
use crate::service::AcpSessionManager;
use crate::workflows::{parse_output_schema_json, validate_step_outputs};

use super::{
    add_teamwork_note, apply_auto_generated_roles, dependency_would_cycle, get_teamwork_run,
    get_teamwork_task, list_teamwork_notes, list_teamwork_tasks, upsert_teamwork_tasks,
    TeamworkTask, UpsertTeamworkTaskInput,
};

fn output_validation_errors_store() -> &'static StdMutex<HashMap<String, String>> {
    static STORE: OnceLock<StdMutex<HashMap<String, String>>> = OnceLock::new();
    STORE.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub fn record_output_validation_error(task_id: &str, message: String) {
    if let Ok(mut guard) = output_validation_errors_store().lock() {
        guard.insert(task_id.to_string(), message);
    }
}

pub fn peek_output_validation_error(task_id: &str) -> Option<String> {
    output_validation_errors_store()
        .lock()
        .ok()
        .and_then(|guard| guard.get(task_id).cloned())
}

pub fn take_output_validation_error(task_id: &str) -> Option<String> {
    output_validation_errors_store()
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(task_id))
}

pub fn clear_output_validation_error(task_id: &str) {
    if let Ok(mut guard) = output_validation_errors_store().lock() {
        guard.remove(task_id);
    }
}

fn parse_and_validate_artifacts_arg(raw: Option<&Value>) -> Result<Option<Vec<Value>>, String> {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(arr) = val.as_array() else {
        return Err(
            "Invalid 'artifacts': expected an array of objects with 'name', 'path', and optional 'kind'"
                .to_string(),
        );
    };
    let mut normalized = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(format!(
                "Invalid 'artifacts'[{}]: expected an object with 'name', 'path', and optional 'kind'",
                idx
            ));
        };
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Invalid 'artifacts'[{}]: missing non-empty string 'name'", idx))?;
        let path = obj
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Invalid 'artifacts'[{}]: missing non-empty string 'path'", idx))?;
        let kind = match obj.get("kind") {
            None | Some(Value::Null) => "file".to_string(),
            Some(v) => v
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!(
                        "Invalid 'artifacts'[{}]: 'kind' must be a non-empty string when provided",
                        idx
                    )
                })?
                .to_string(),
        };
        normalized.push(json!({
            "name": name,
            "path": path,
            "kind": kind,
        }));
    }
    Ok(Some(normalized))
}

async fn collect_output_validation_search_roots(
    db: &Db,
    acp_manager: Option<&Arc<AcpSessionManager>>,
    run_id: &str,
    task: &TeamworkTask,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !roots.contains(&p) {
            roots.push(p);
        }
    };

    if let Some(ref wsid) = task.worker_session_id {
        if let Some(mgr) = acp_manager {
            if let Some(override_dir) = mgr
                .session_working_dir_overrides
                .lock()
                .await
                .get(wsid)
                .cloned()
            {
                let trimmed = override_dir.trim();
                if !trimmed.is_empty() {
                    push_unique(PathBuf::from(trimmed));
                }
            }
        }
        if let Ok(sess) = crate::service::get_session(db, wsid.clone()).await {
            if let Some(wt) = sess
                .worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                push_unique(PathBuf::from(wt));
            }
        }
    }

    if let Ok(run) = get_teamwork_run(db, run_id).await {
        if let Some(int_wt) = run
            .integration_worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            push_unique(PathBuf::from(int_wt));
        }
        if let Ok(wd) = super::engine::resolve_run_working_dir(db, &run).await {
            let trimmed = wd.trim();
            if !trimmed.is_empty() {
                push_unique(PathBuf::from(trimmed));
            }
        }
    }

    push_unique(super::engine::teamwork_run_artifacts_dir(run_id));
    roots
}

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
                    "description": "Report the final outcome of your assigned task: completed (with validated structured outputs when declared), needs_rework (with targetTaskKey and feedback), or failed.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "outcome": { "type": "string", "enum": ["completed", "needs_rework", "failed"] },
                            "summary": { "type": "string" },
                            "targetTaskKey": { "type": "string", "description": "Upstream task key (e.g. T1) or this task's own key to send back for rework when outcome is needs_rework; must not be a downstream dependent" },
                            "feedback": { "type": "string", "description": "Actionable rework instructions or failure reason" },
                            "outputs": { "type": "object", "description": "Structured key-value outputs matching this step's declared output schema (required when outcome is completed and an output contract is declared)" },
                            "artifacts": {
                                "type": "array",
                                "description": "Optional list of deliverable artifacts produced by this step",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "name": { "type": "string" },
                                        "path": { "type": "string" },
                                        "kind": { "type": "string" }
                                    },
                                    "required": ["name", "path"]
                                }
                            }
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
            let role_overrides: Option<super::UpdateTeamworkRoleOverrides> = args
                .get("roleOverrides")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid roleOverrides: {}", e))?;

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
                role_overrides,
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

            let task = get_teamwork_task(db, task_id).await?;
            let raw_outputs = args.get("outputs").filter(|v| !v.is_null());
            let artifacts = match parse_and_validate_artifacts_arg(args.get("artifacts")) {
                Ok(a) => a,
                Err(err) => {
                    record_output_validation_error(task_id, err.clone());
                    return Err(err);
                }
            };

            if status == "needs_rework" {
                if let Some(target) = &target_key {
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

            let mut persisted_outputs_json: Option<String> = None;
            if status == "completed" {
                let validated_outputs: Option<Value> = if let Some(schema_raw) = task
                    .output_schema_json
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let schema = parse_output_schema_json(schema_raw)?;
                    if schema.is_empty() {
                        raw_outputs.cloned()
                    } else {
                        let candidate = raw_outputs
                            .cloned()
                            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
                        let search_roots = collect_output_validation_search_roots(
                            db,
                            acp_manager.as_ref(),
                            run_id,
                            &task,
                        )
                        .await;
                        match validate_step_outputs(&candidate, &schema, &search_roots) {
                            Ok(valid) => Some(valid),
                            Err(violations) => {
                                let violation_lines = violations
                                    .iter()
                                    .map(|v| format!("- {}", v))
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                let err_msg = format!(
                                    "Structured output validation failed for step '{}'. Fix the following violation(s) and call `teamwork_report_task_result` again:\n{}",
                                    task.task_key, violation_lines
                                );
                                record_output_validation_error(task_id, err_msg.clone());
                                return Err(err_msg);
                            }
                        }
                    }
                } else if let Some(out) = raw_outputs {
                    if !out.is_object() {
                        let err_msg =
                            "Invalid 'outputs': expected a JSON object mapping output names to values"
                                .to_string();
                        record_output_validation_error(task_id, err_msg.clone());
                        return Err(err_msg);
                    }
                    Some(out.clone())
                } else {
                    None
                };

                let combined_outputs = match (validated_outputs, artifacts) {
                    (Some(Value::Object(mut map)), Some(arts)) if !arts.is_empty() => {
                        map.entry("artifacts".to_string())
                            .or_insert_with(|| Value::Array(arts));
                        Some(Value::Object(map))
                    }
                    (Some(val), _) => Some(val),
                    (None, Some(arts)) if !arts.is_empty() => {
                        Some(json!({ "artifacts": arts }))
                    }
                    (None, _) => None,
                };
                if let Some(val) = combined_outputs {
                    persisted_outputs_json = Some(
                        serde_json::to_string(&val)
                            .map_err(|e| format!("Failed to serialize outputs: {}", e))?,
                    );
                }
            } else if raw_outputs.is_some() || artifacts.is_some() {
                // Preserve any partial structured outputs/artifacts reported on rework or failure.
                let mut map = raw_outputs
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default();
                if let Some(arts) = artifacts {
                    if !arts.is_empty() {
                        map.entry("artifacts".to_string())
                            .or_insert_with(|| Value::Array(arts));
                    }
                }
                if !map.is_empty() {
                    persisted_outputs_json = Some(
                        serde_json::to_string(&Value::Object(map))
                            .map_err(|e| format!("Failed to serialize outputs: {}", e))?,
                    );
                }
            }

            clear_output_validation_error(task_id);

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
                            task.task_key, err
                        ),
                    )
                    .await;
                }
            }

            let now = Utc::now();
            if matches!(status, "completed" | "failed") {
                query(
                    "UPDATE teamwork_tasks SET status = ?, result_summary = ?, rework_feedback = ?, outputs_json = COALESCE(?, outputs_json), started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ? WHERE id = ?",
                )
                .bind(status)
                .bind(&summary)
                .bind(&encoded_feedback)
                .bind(&persisted_outputs_json)
                .bind(&now)
                .bind(&now)
                .bind(&now)
                .bind(task_id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            } else {
                query(
                    "UPDATE teamwork_tasks SET status = ?, result_summary = ?, rework_feedback = ?, outputs_json = COALESCE(?, outputs_json), completed_at = NULL, updated_at = ? WHERE id = ?",
                )
                .bind(status)
                .bind(&summary)
                .bind(&encoded_feedback)
                .bind(&persisted_outputs_json)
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
