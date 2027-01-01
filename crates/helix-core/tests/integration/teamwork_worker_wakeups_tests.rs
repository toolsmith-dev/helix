use std::collections::VecDeque;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{watch, Notify};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use helix_core::app_control::{save_app_control_config, AppControlConfig};
use helix_core::captain_wakeups::{has_pending_wakeup, process_due_captain_wakeups_tick};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    build_worker_prompt, build_worker_prompt_checked, cancel_teamwork_run,
};
use helix_core::teamwork::executor::{
    evaluate_worker_continuation_step, wait_for_wakeup_or_cancel, ContinuationStepDecision,
    LocalWorkerExecutor, WakeupWaitOutcome, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_task, upsert_teamwork_tasks, TeamworkRunConfig,
    TeamworkSessionBinding, UpsertTeamworkTaskInput,
};

struct RecordingSink {
    events: Arc<StdMutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<StdMutex<Vec<(String, Value)>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: Arc::clone(&events),
            }),
            events,
        )
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

async fn post_mcp_descriptor(desc: &Value, body: Value) -> Value {
    let url = desc["url"].as_str().expect("mcp descriptor url");
    let auth = desc["headers"]
        .as_array()
        .and_then(|arr| {
            arr.iter().find_map(|h| {
                if h["name"].as_str() == Some("Authorization") {
                    h["value"].as_str().map(str::to_string)
                } else {
                    None
                }
            })
        })
        .unwrap_or_default();

    let client = reqwest::Client::new();
    let mut req = client.post(url).json(&body);
    if !auth.is_empty() {
        req = req.header("Authorization", auth);
    }
    let resp = req.send().await.expect("send mcp request");
    assert!(
        resp.status().is_success(),
        "expected HTTP 2xx from MCP server {}, got {}",
        url,
        resp.status()
    );
    resp.json::<Value>().await.expect("json-rpc response")
}

#[derive(Clone)]
enum MockTurnAction {
    /// Call `app_schedule_wakeup` via the `helix-wakeups` MCP server passed in `session/new`.
    ScheduleWakeup {
        delay_seconds: i64,
        reason: String,
        dedupe_key: Option<String>,
        interval_seconds: Option<i64>,
        max_fires: Option<i64>,
    },
    /// End turn without scheduling a wakeup or calling `teamwork_report_task_result`.
    EndTurnOnly,
    /// Call `teamwork_report_task_result(outcome: "completed")` via `helix-teamwork` MCP.
    ReportCompleted { summary: String },
}

struct MockWorkerState {
    mcp_servers: StdMutex<Vec<Value>>,
    prompts: StdMutex<Vec<String>>,
    actions: StdMutex<VecDeque<MockTurnAction>>,
    turn_done_notify: Notify,
}

impl MockWorkerState {
    fn new(actions: Vec<MockTurnAction>) -> Arc<Self> {
        Arc::new(Self {
            mcp_servers: StdMutex::new(Vec::new()),
            prompts: StdMutex::new(Vec::new()),
            actions: StdMutex::new(VecDeque::from(actions)),
            turn_done_notify: Notify::new(),
        })
    }

    fn prompts(&self) -> Vec<String> {
        self.prompts.lock().unwrap().clone()
    }

    fn mcp_servers(&self) -> Vec<Value> {
        self.mcp_servers.lock().unwrap().clone()
    }

    async fn wait_for_prompt_count(&self, expected: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        loop {
            let notified = self.turn_done_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.prompts.lock().unwrap().len() >= expected {
                return;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for {} prompt(s); saw {}",
                expected,
                self.prompts.lock().unwrap().len()
            );
            let _ = tokio::time::timeout(remaining, notified).await;
        }
    }
}

async fn start_scripted_ws_acp_agent(state: Arc<MockWorkerState>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state_clone = Arc::clone(&state);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut session_mcps: Vec<Value> = Vec::new();
                while let Some(Ok(msg)) = ws.next().await {
                    let WsMessage::Text(text) = msg else {
                        continue;
                    };
                    let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let id = req.get("id").cloned();

                    match method {
                        "initialize" => {
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "protocolVersion": 1,
                                        "agentInfo": { "name": "mock-teamwork-wakeup-agent", "version": "1.0" },
                                        "agentCapabilities": {
                                            "mcpCapabilities": { "http": true }
                                        }
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/new" => {
                            if let Some(arr) = req
                                .get("params")
                                .and_then(|p| p.get("mcpServers"))
                                .and_then(|v| v.as_array())
                            {
                                session_mcps = arr.clone();
                                *state_clone.mcp_servers.lock().unwrap() = arr.clone();
                            }
                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": {
                                        "sessionId": format!("acp-tw-{}", Uuid::new_v4().simple()),
                                        "configOptions": []
                                    }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                        }
                        "session/prompt" => {
                            let session_id = req
                                .get("params")
                                .and_then(|p| p.get("sessionId"))
                                .and_then(|s| s.as_str())
                                .unwrap_or("acp-tw");
                            let prompt_text = req
                                .get("params")
                                .and_then(|p| p.get("prompt"))
                                .and_then(|arr| arr.as_array())
                                .and_then(|arr| arr.first())
                                .and_then(|b| b.get("text"))
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .to_string();

                            let action = state_clone
                                .actions
                                .lock()
                                .unwrap()
                                .pop_front()
                                .unwrap_or(MockTurnAction::EndTurnOnly);

                            match action {
                                MockTurnAction::ScheduleWakeup {
                                    delay_seconds,
                                    reason,
                                    dedupe_key,
                                    interval_seconds,
                                    max_fires,
                                } => {
                                    let wakeups_desc = session_mcps
                                        .iter()
                                        .find(|m| m["name"] == "helix-wakeups")
                                        .expect("helix-wakeups MCP descriptor attached to worker");
                                    let mut args = json!({
                                        "delaySeconds": delay_seconds,
                                        "reason": reason,
                                    });
                                    if let Some(k) = dedupe_key {
                                        args["dedupeKey"] = json!(k);
                                    }
                                    if let Some(interval) = interval_seconds {
                                        args["intervalSeconds"] = json!(interval);
                                    }
                                    if let Some(max) = max_fires {
                                        args["maxFires"] = json!(max);
                                    }
                                    let resp = post_mcp_descriptor(
                                        wakeups_desc,
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": 100,
                                            "method": "tools/call",
                                            "params": {
                                                "name": "app_schedule_wakeup",
                                                "arguments": args
                                            }
                                        }),
                                    )
                                    .await;
                                    assert!(
                                        resp["result"].get("isError").is_none(),
                                        "app_schedule_wakeup returned error: {}",
                                        resp
                                    );
                                }
                                MockTurnAction::ReportCompleted { summary } => {
                                    let tw_desc = session_mcps
                                        .iter()
                                        .find(|m| m["name"] == "helix-teamwork")
                                        .expect("helix-teamwork MCP descriptor attached to worker");
                                    let resp = post_mcp_descriptor(
                                        tw_desc,
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": 200,
                                            "method": "tools/call",
                                            "params": {
                                                "name": "teamwork_report_task_result",
                                                "arguments": {
                                                    "outcome": "completed",
                                                    "summary": summary
                                                }
                                            }
                                        }),
                                    )
                                    .await;
                                    assert!(
                                        resp["result"].get("isError").is_none(),
                                        "teamwork_report_task_result returned error: {}",
                                        resp
                                    );
                                }
                                MockTurnAction::EndTurnOnly => {}
                            }

                            state_clone.prompts.lock().unwrap().push(prompt_text);

                            let chunk = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": "Worker turn complete." }
                                    }
                                }
                            });
                            let _ = ws.send(WsMessage::Text(chunk.to_string().into())).await;

                            if let Some(id_val) = id {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id_val,
                                    "result": { "stopReason": "end_turn" }
                                });
                                let _ = ws.send(WsMessage::Text(resp.to_string().into())).await;
                            }
                            state_clone.turn_done_notify.notify_waiters();
                        }
                        _ => {}
                    }
                }
            });
        }
    });

    format!("ws://{}/acp", addr)
}

async fn setup_run_and_task(
    db: &helix_core::db::Db,
    agent_id: Option<String>,
    max_retries: i64,
) -> (
    helix_core::teamwork::TeamworkRun,
    TeamworkRunConfig,
    helix_core::teamwork::TeamworkTask,
) {
    let parent = service::create_session(db, None, "Parent Planner".into(), agent_id.clone())
        .await
        .expect("create parent session");

    let run_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg = TeamworkRunConfig {
        max_retries,
        ..TeamworkRunConfig::default()
    };
    let cfg_json = serde_json::to_string(&cfg).unwrap();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, 'Verify wakeup-aware workers', 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&parent.id)
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".into(),
            title: "Run long build".into(),
            description: "Start build and verify completion".into(),
            acceptance_criteria: "Build succeeds".into(),
            assigned_role: "implementer".into(),
            agent_connection_id: agent_id,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();
    let task_id = tasks[0].id.clone();

    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress', max_retries = ? WHERE id = ?")
        .bind(max_retries)
        .bind(&task_id)
        .execute(db)
        .await
        .unwrap();

    let run = get_teamwork_run(db, &run_id).await.unwrap();
    let task = get_teamwork_task(db, &task_id).await.unwrap();
    (run, cfg, task)
}

async fn wait_for_worker_session_id(db: &helix_core::db::Db, task_id: &str) -> String {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(t) = get_teamwork_task(db, task_id).await {
            if let Some(wsid) = t.worker_session_id {
                return wsid;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for worker_session_id"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn teamwork_worker_session_receives_wakeups_mcp_without_captain_tools() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // Parent is a Captain session; child is a Teamwork worker session.
    let captain_parent = service::create_session(&db, None, "Workspace Captain".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain_parent.id)
        .execute(&db)
        .await
        .unwrap();

    let worker_session = service::create_session(&db, None, "[T1] Worker".into(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_parent.id)
        .bind(&worker_session.id)
        .execute(&db)
        .await
        .unwrap();
    acp.teamwork_session_bindings.lock().await.insert(
        worker_session.id.clone(),
        TeamworkSessionBinding::Worker {
            run_id: "run-1".into(),
            task_id: "task-1".into(),
            task_key: "T1".into(),
            role: "implementer".into(),
            parent_session_id: captain_parent.id.clone(),
        },
    );

    // 1. Default App Control disabled: worker receives `helix-wakeups` ONLY, zero `helix-app`, zero `captain_*`.
    assert!(
        service::resolve_app_control_mcp_descriptor(
            &db,
            &acp,
            &worker_session.id,
            Some(&sink_dyn),
            true
        )
        .await
        .is_none()
    );
    let wakeups_desc = service::resolve_wakeups_mcp_descriptor(
        &db,
        &acp,
        &worker_session.id,
        Some(&sink_dyn),
        true,
    )
    .await
    .expect("Teamwork worker session must receive helix-wakeups descriptor");
    assert_eq!(wakeups_desc["name"], "helix-wakeups");

    let listed = post_mcp_descriptor(
        &wakeups_desc,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let tool_names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        tool_names,
        vec![
            "app_schedule_wakeup",
            "app_list_wakeups",
            "app_cancel_wakeup"
        ]
    );
    assert!(
        !tool_names.iter().any(|name| name.starts_with("captain_")),
        "helix-wakeups must never expose captain_* tools: {:?}",
        tool_names
    );

    // 2. App Control enabled with workspace actions enabled: worker gets wakeups via `helix-app`, still zero `captain_*`.
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();
    let app_desc = service::resolve_app_control_mcp_descriptor(
        &db,
        &acp,
        &worker_session.id,
        Some(&sink_dyn),
        true,
    )
    .await
    .expect("helix-app descriptor when App Control is enabled");
    let app_listed = post_mcp_descriptor(
        &app_desc,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let app_tool_names: Vec<&str> = app_listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(app_tool_names.contains(&"app_schedule_wakeup"));
    assert!(app_tool_names.contains(&"app_list_wakeups"));
    assert!(app_tool_names.contains(&"app_cancel_wakeup"));
    assert!(
        !app_tool_names.iter().any(|name| name.starts_with("captain_")),
        "Teamwork worker must never receive captain_* tools on helix-app: {:?}",
        app_tool_names
    );
}

#[tokio::test]
async fn local_worker_executor_pauses_continuation_for_wakeup_and_resumes_to_completion() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let state = MockWorkerState::new(vec![
        MockTurnAction::ScheduleWakeup {
            delay_seconds: 60,
            reason: "Wait for cargo build to finish".into(),
            dedupe_key: Some("build-check".into()),
            interval_seconds: None,
            max_fires: None,
        },
        MockTurnAction::ReportCompleted {
            summary: "Build verified after wakeup".into(),
        },
    ]);
    let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
    let agent = service::create_agent_connection(
        &db,
        "Mock Wakeup Agent".into(),
        "websocket".into(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 2).await;
    let task_id = task.id.clone();

    let exec_handle = tokio::spawn({
        let db = db.clone();
        let acp = Arc::clone(&acp);
        let sink_dyn = Arc::clone(&sink_dyn);
        async move {
            LocalWorkerExecutor
                .execute(WorkerExecContext {
                    sink: Some(sink_dyn),
                    db,
                    acp_manager: acp,
                    run,
                    cfg,
                    task,
                })
                .await
        }
    });

    // Wait for Turn 1 to finish scheduling the wakeup.
    state.wait_for_prompt_count(1).await;
    let child_session_id = wait_for_worker_session_id(&db, &task_id).await;

    // Verify `session/new` attached both `helix-wakeups` and `helix-teamwork`.
    let attached_names: Vec<String> = state
        .mcp_servers()
        .iter()
        .filter_map(|m| m["name"].as_str().map(str::to_string))
        .collect();
    assert!(
        attached_names.contains(&"helix-wakeups".to_string()),
        "worker must receive helix-wakeups in session/new: {:?}",
        attached_names
    );
    assert!(
        attached_names.contains(&"helix-teamwork".to_string()),
        "worker must receive helix-teamwork in session/new: {:?}",
        attached_names
    );

    // Wait across multiple poll intervals: continuation loop MUST stay paused.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        state.prompts().len(),
        1,
        "continuation loop must not send premature nudges while wakeup is pending"
    );
    assert!(
        has_pending_wakeup(&db, &child_session_id).await.unwrap(),
        "scheduled wakeup should still be pending"
    );
    assert!(
        acp.teamwork_session_bindings
            .lock()
            .await
            .contains_key(&child_session_id),
        "teamwork_session_bindings must stay alive while waiting on wakeup"
    );
    assert!(
        acp.sessions.lock().await.contains_key(&child_session_id),
        "ACP session must stay alive while waiting on wakeup"
    );
    assert_eq!(
        get_teamwork_task(&db, &task_id).await.unwrap().status,
        "in_progress"
    );

    // Fire the due wakeup via the scheduler tick.
    let future_now = Utc::now() + ChronoDuration::seconds(120);
    let claimed = process_due_captain_wakeups_tick(&db, &acp, Some(&sink_dyn), future_now)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);

    let outcome = tokio::time::timeout(Duration::from_secs(60), exec_handle)
        .await
        .expect("worker execution should complete after wakeup fires")
        .unwrap();
    assert_eq!(outcome.status, "completed");
    assert_eq!(outcome.error, None);

    let prompts = state.prompts();
    assert_eq!(prompts.len(), 2, "expected initial prompt + wakeup prompt");
    assert!(
        prompts[1].contains("[Scheduled Wakeup (build-check)]"),
        "second turn should be the scheduled wakeup prompt, got: {}",
        prompts[1]
    );
    assert!(
        !prompts
            .iter()
            .any(|p| p.contains("[Helix Orchestrator] You ended your turn")),
        "no continuation nudge should be sent when wakeup resolves the task"
    );
    assert!(
        !acp.teamwork_session_bindings
            .lock()
            .await
            .contains_key(&child_session_id),
        "teamwork_session_bindings should be cleaned up on task completion"
    );
    assert!(
        !acp.sessions.lock().await.contains_key(&child_session_id),
        "ACP session should be closed on task completion"
    );
}

#[tokio::test]
async fn local_worker_executor_preserves_continuation_budget_across_wakeup_cycles() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // Task has `max_retries = 1` (so `max_continuations = 1`).
    // Turn 1: schedule wakeup #1
    // Turn 2 (wakeup #1): schedule wakeup #2
    // Turn 3 (wakeup #2): end turn WITHOUT wakeup and WITHOUT reporting result
    // Turn 4 (continuation nudge #1 — proves budget of 1 was NOT consumed by wakeups!): report completed
    let state = MockWorkerState::new(vec![
        MockTurnAction::ScheduleWakeup {
            delay_seconds: 30,
            reason: "Check step 1".into(),
            dedupe_key: Some("step-1".into()),
            interval_seconds: None,
            max_fires: None,
        },
        MockTurnAction::ScheduleWakeup {
            delay_seconds: 30,
            reason: "Check step 2".into(),
            dedupe_key: Some("step-2".into()),
            interval_seconds: None,
            max_fires: None,
        },
        MockTurnAction::EndTurnOnly,
        MockTurnAction::ReportCompleted {
            summary: "Completed on preserved continuation nudge".into(),
        },
    ]);
    let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
    let agent = service::create_agent_connection(
        &db,
        "Mock Budget Agent".into(),
        "websocket".into(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 1).await;

    let exec_handle = tokio::spawn({
        let db = db.clone();
        let acp = Arc::clone(&acp);
        let sink_dyn = Arc::clone(&sink_dyn);
        async move {
            LocalWorkerExecutor
                .execute(WorkerExecContext {
                    sink: Some(sink_dyn),
                    db,
                    acp_manager: acp,
                    run,
                    cfg,
                    task,
                })
                .await
        }
    });

    // Turn 1 -> wakeup #1
    state.wait_for_prompt_count(1).await;
    let claimed_1 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        Utc::now() + ChronoDuration::seconds(60),
    )
    .await
    .unwrap();
    assert_eq!(claimed_1.len(), 1);

    // Turn 2 -> wakeup #2
    state.wait_for_prompt_count(2).await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(
        state.prompts().len(),
        2,
        "no nudge should be sent while wakeup #2 is pending"
    );

    let claimed_2 = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        Utc::now() + ChronoDuration::seconds(120),
    )
    .await
    .unwrap();
    assert_eq!(claimed_2.len(), 1);

    // Turn 3 ends without wakeup -> executor uses its preserved 1 continuation nudge -> Turn 4 completes.
    let outcome = tokio::time::timeout(Duration::from_secs(60), exec_handle)
        .await
        .expect("worker should finish after preserved continuation nudge")
        .unwrap();
    assert_eq!(outcome.status, "completed");

    let prompts = state.prompts();
    assert_eq!(prompts.len(), 4);
    assert!(prompts[1].contains("[Scheduled Wakeup (step-1)]"));
    assert!(prompts[2].contains("[Scheduled Wakeup (step-2)]"));
    assert!(
        prompts[3].contains("[Helix Orchestrator] You ended your turn without calling `teamwork_report_task_result`"),
        "expected preserved continuation nudge on Turn 4, got: {}",
        prompts[3]
    );
}

#[tokio::test]
async fn local_worker_executor_no_wakeup_regression_still_sends_continuation_nudge() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let state = MockWorkerState::new(vec![
        MockTurnAction::EndTurnOnly,
        MockTurnAction::ReportCompleted {
            summary: "Completed after normal continuation nudge".into(),
        },
    ]);
    let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
    let agent = service::create_agent_connection(
        &db,
        "Mock No-Wakeup Agent".into(),
        "websocket".into(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 2).await;

    let outcome = tokio::time::timeout(
        Duration::from_secs(60),
        LocalWorkerExecutor.execute(WorkerExecContext {
            sink: Some(sink_dyn),
            db,
            acp_manager: acp,
            run,
            cfg,
            task,
        }),
    )
    .await
    .expect("worker should complete immediately after continuation nudge");

    assert_eq!(outcome.status, "completed");
    let prompts = state.prompts();
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].contains("[Helix Orchestrator] You ended your turn without calling `teamwork_report_task_result`"));
    assert!(!prompts[1].to_ascii_lowercase().contains("0-token"));
}

#[tokio::test]
async fn local_worker_executor_cancels_lingering_wakeups_on_completion_and_cancellation() {
    // Subcase A: Recurring wakeup still pending when worker completes -> cancelled on exit.
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (sink, _events) = RecordingSink::new();
        let sink_dyn: Arc<dyn EventSink> = sink;

        let state = MockWorkerState::new(vec![
            MockTurnAction::ScheduleWakeup {
                delay_seconds: 30,
                reason: "Recurring build check".into(),
                dedupe_key: Some("recurring-build".into()),
                interval_seconds: Some(30),
                max_fires: Some(5),
            },
            MockTurnAction::ReportCompleted {
                summary: "Done on first wakeup fire".into(),
            },
        ]);
        let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
        let agent = service::create_agent_connection(
            &db,
            "Mock Recurring Agent".into(),
            "websocket".into(),
            json!({ "url": ws_url }).to_string(),
            None,
        )
        .await
        .unwrap();

        let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 0).await;
        let task_id = task.id.clone();

        let exec_handle = tokio::spawn({
            let db = db.clone();
            let acp = Arc::clone(&acp);
            let sink_dyn = Arc::clone(&sink_dyn);
            async move {
                LocalWorkerExecutor
                    .execute(WorkerExecContext {
                        sink: Some(sink_dyn),
                        db,
                        acp_manager: acp,
                        run,
                        cfg,
                        task,
                    })
                    .await
            }
        });

        state.wait_for_prompt_count(1).await;
        let child_session_id = wait_for_worker_session_id(&db, &task_id).await;

        let claimed = process_due_captain_wakeups_tick(
            &db,
            &acp,
            Some(&sink_dyn),
            Utc::now() + ChronoDuration::seconds(60),
        )
        .await
        .unwrap();
        assert_eq!(claimed.len(), 1);
        assert!(
            claimed[0].rescheduled,
            "recurring wakeup should remain pending for subsequent fires"
        );

        let outcome = tokio::time::timeout(Duration::from_secs(60), exec_handle)
            .await
            .expect("worker should finish cleanly even with max_retries = 0")
            .unwrap();
        assert_eq!(outcome.status, "completed");
        assert!(
            !has_pending_wakeup(&db, &child_session_id).await.unwrap(),
            "lingering recurring wakeups must be cancelled when worker exits"
        );
    }

    // Subcase B: Run cancelled while worker is paused waiting on a wakeup -> exits promptly & cancels wakeup.
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (sink, _events) = RecordingSink::new();
        let sink_dyn: Arc<dyn EventSink> = sink;

        let state = MockWorkerState::new(vec![MockTurnAction::ScheduleWakeup {
            delay_seconds: 300,
            reason: "Long external deploy".into(),
            dedupe_key: Some("deploy-wait".into()),
            interval_seconds: None,
            max_fires: None,
        }]);
        let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
        let agent = service::create_agent_connection(
            &db,
            "Mock Cancel Agent".into(),
            "websocket".into(),
            json!({ "url": ws_url }).to_string(),
            None,
        )
        .await
        .unwrap();

        let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 2).await;
        let run_id = run.id.clone();
        let task_id = task.id.clone();

        let (cancel_tx, _cancel_rx) = watch::channel(false);
        acp.teamwork_cancel_tokens
            .lock()
            .await
            .insert(run_id.clone(), cancel_tx);

        let exec_handle = tokio::spawn({
            let db = db.clone();
            let acp = Arc::clone(&acp);
            let sink_dyn = Arc::clone(&sink_dyn);
            async move {
                LocalWorkerExecutor
                    .execute(WorkerExecContext {
                        sink: Some(sink_dyn),
                        db,
                        acp_manager: acp,
                        run,
                        cfg,
                        task,
                    })
                    .await
            }
        });

        state.wait_for_prompt_count(1).await;
        let child_session_id = wait_for_worker_session_id(&db, &task_id).await;
        assert!(has_pending_wakeup(&db, &child_session_id).await.unwrap());

        cancel_teamwork_run(Some(sink_dyn), db.clone(), Arc::clone(&acp), run_id)
            .await
            .unwrap();

        let outcome = tokio::time::timeout(Duration::from_secs(30), exec_handle)
            .await
            .expect("worker waiting on wakeup must terminate promptly on run cancel")
            .unwrap();
        assert_eq!(outcome.status, "failed");
        assert!(
            !has_pending_wakeup(&db, &child_session_id).await.unwrap(),
            "pending wakeups must be cancelled when teamwork run is cancelled"
        );
        assert!(
            !acp.teamwork_session_bindings
                .lock()
                .await
                .contains_key(&child_session_id),
            "teamwork_session_bindings must be removed on cancellation"
        );
    }
}

#[tokio::test]
async fn build_worker_prompt_includes_os_agnostic_wakeup_guidance_without_internal_jargon() {
    let db = init_memory_db().await.unwrap();
    let (run, _cfg, task) = setup_run_and_task(&db, None, 2).await;

    let checked = build_worker_prompt_checked(&db, &run, &task, None)
        .await
        .expect("build_worker_prompt_checked");
    let rendered = build_worker_prompt(&db, &run, &task, None).await;
    assert_eq!(checked, rendered);

    // Must contain clear wakeup tool guidance
    assert!(rendered.contains("app_schedule_wakeup"));
    assert!(rendered.contains("app_list_wakeups"));
    assert!(rendered.contains("app_cancel_wakeup"));
    assert!(rendered.contains("checkCommand"));
    assert!(rendered.contains("wakeOn"));
    assert!(rendered.contains("intervalSeconds"));
    assert!(rendered.contains("teamwork_report_task_result"));

    // Must remove outdated busy-polling instructions
    assert!(
        !rendered.contains("do NOT receive automatic wakeups"),
        "outdated no-wakeup instruction must be removed"
    );
    assert!(
        !rendered.contains("poll until they finish"),
        "outdated busy-polling instruction must be removed"
    );

    // Must be free of internal jargon and OS-specific shell syntax
    assert!(
        !rendered.to_ascii_lowercase().contains("0-token"),
        "worker prompt must not contain internal '0-token' jargon"
    );
    assert!(
        !rendered.contains("PowerShell")
            && !rendered.contains("$LASTEXITCODE")
            && !rendered.contains("/bin/sh"),
        "worker prompt wakeup guidance must remain OS-agnostic"
    );
}

#[tokio::test]
async fn wait_for_wakeup_or_cancel_clears_dropped_cancel_sender_without_spin_loop() {
    // Subcase A: Cancel sender dropped while value is `false` -> receiver is
    // cleared to `None` on the first wake and subsequent waits sleep the full
    // poll interval instead of tight-spinning on `Err(RecvError)`.
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let mut opt_rx = Some(cancel_rx);
    let notify = Notify::new();
    drop(cancel_tx);

    {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let outcome =
            wait_for_wakeup_or_cancel(notified, &mut opt_rx, Duration::from_millis(120)).await;
        assert_eq!(outcome, WakeupWaitOutcome::ReCheck);
        assert!(
            opt_rx.is_none(),
            "dropped run_cancel_rx sender must clear receiver to None to prevent spin-loop"
        );
    }

    // Subsequent call must wait for `poll_interval` instead of returning in 0ms.
    let start = tokio::time::Instant::now();
    {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let outcome =
            wait_for_wakeup_or_cancel(notified, &mut opt_rx, Duration::from_millis(120)).await;
        assert_eq!(outcome, WakeupWaitOutcome::ReCheck);
    }
    let elapsed = start.elapsed();
    assert!(
        elapsed >= Duration::from_millis(80),
        "expected poll_interval sleep without busy-spinning, elapsed={:?}",
        elapsed
    );

    // Subcase B: Sender sets `true` and then drops before wait -> still Cancelled.
    let (cancel_tx2, cancel_rx2) = watch::channel(false);
    let _ = cancel_tx2.send(true);
    drop(cancel_tx2);
    let mut opt_rx2 = Some(cancel_rx2);
    {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let outcome =
            wait_for_wakeup_or_cancel(notified, &mut opt_rx2, Duration::from_millis(120)).await;
        assert_eq!(outcome, WakeupWaitOutcome::Cancelled);
    }
}

#[tokio::test]
async fn local_worker_executor_handles_dropped_cancel_sender_without_spinning() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let state = MockWorkerState::new(vec![
        MockTurnAction::ScheduleWakeup {
            delay_seconds: 60,
            reason: "Wait with dropped cancel token".into(),
            dedupe_key: Some("dropped-cancel".into()),
            interval_seconds: None,
            max_fires: None,
        },
        MockTurnAction::ReportCompleted {
            summary: "Completed cleanly after cancel sender dropped".into(),
        },
    ]);
    let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
    let agent = service::create_agent_connection(
        &db,
        "Mock Dropped Cancel Agent".into(),
        "websocket".into(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let (run, cfg, task) = setup_run_and_task(&db, Some(agent.id.clone()), 2).await;
    let run_id = run.id.clone();

    let (cancel_tx, _cancel_rx) = watch::channel(false);
    acp.teamwork_cancel_tokens
        .lock()
        .await
        .insert(run_id.clone(), cancel_tx);

    let exec_handle = tokio::spawn({
        let db = db.clone();
        let acp = Arc::clone(&acp);
        let sink_dyn = Arc::clone(&sink_dyn);
        async move {
            LocalWorkerExecutor
                .execute(WorkerExecContext {
                    sink: Some(sink_dyn),
                    db,
                    acp_manager: acp,
                    run,
                    cfg,
                    task,
                })
                .await
        }
    });

    state.wait_for_prompt_count(1).await;
    // Remove and drop the cancel sender while the worker is paused on its wakeup.
    let dropped_tx = acp.teamwork_cancel_tokens.lock().await.remove(&run_id);
    drop(dropped_tx);

    // Worker must stay cleanly paused (no premature nudge, no cancel).
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(state.prompts().len(), 1);

    let claimed = process_due_captain_wakeups_tick(
        &db,
        &acp,
        Some(&sink_dyn),
        Utc::now() + ChronoDuration::seconds(120),
    )
    .await
    .unwrap();
    assert_eq!(claimed.len(), 1);

    let outcome = tokio::time::timeout(Duration::from_secs(60), exec_handle)
        .await
        .expect("worker should finish cleanly after wakeup fires")
        .unwrap();
    assert_eq!(outcome.status, "completed");
    assert_eq!(state.prompts().len(), 2);
}

#[tokio::test]
async fn continuation_step_rechecks_task_status_after_wakeup_guard_drop_preventing_spurious_nudge() {
    // Subcase A: Wakeup turn reports `completed` and drops `WakeupDispatchGuard`
    // between the initial `get_teamwork_task` read and the wakeup-guard checks.
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (run, _cfg, task) = setup_run_and_task(&db, None, 2).await;
        let child_session_id = format!("child-{}", Uuid::new_v4());

        // Hold a real WakeupDispatchGuard simulating an in-flight wakeup turn.
        let mut guard = Some(acp.begin_wakeup_dispatch(&child_session_id));
        assert!(acp.has_in_flight_wakeup_dispatch(&child_session_id));

        let db_for_race = db.clone();
        let task_id_for_race = task.id.clone();
        let decision = evaluate_worker_continuation_step(
            &db,
            &acp,
            &run.id,
            &task.id,
            &child_session_id,
            None,
            move || async move {
                // Exact TOCTOU race: task transitions to `completed` in DB and
                // WakeupDispatchGuard drops BEFORE the executor inspects guards.
                sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
                    .bind(&task_id_for_race)
                    .execute(&db_for_race)
                    .await
                    .unwrap();
                drop(guard.take());
            },
        )
        .await;

        assert_eq!(
            decision,
            ContinuationStepDecision::StopTaskFinished,
            "completed task during wakeup-guard transition must never trigger a spurious nudge"
        );
    }

    // Subcase B: Run is cancelled in that same transition window -> StopCancelled.
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (run, _cfg, task) = setup_run_and_task(&db, None, 2).await;
        let child_session_id = format!("child-{}", Uuid::new_v4());

        let mut guard = Some(acp.begin_wakeup_dispatch(&child_session_id));
        let db_for_race = db.clone();
        let run_id_for_race = run.id.clone();
        let decision = evaluate_worker_continuation_step(
            &db,
            &acp,
            &run.id,
            &task.id,
            &child_session_id,
            None,
            move || async move {
                sqlx::query("UPDATE teamwork_runs SET status = 'cancelled' WHERE id = ?")
                    .bind(&run_id_for_race)
                    .execute(&db_for_race)
                    .await
                    .unwrap();
                drop(guard.take());
            },
        )
        .await;

        assert_eq!(
            decision,
            ContinuationStepDecision::StopCancelled,
            "cancelled run during wakeup-guard transition must stop without nudging"
        );
    }
}

/// Inserts a far-future `pending` wakeup row for `session_id` (FK requires a real session).
async fn seed_pending_wakeup(db: &helix_core::db::Db, session_id: &str) {
    sqlx::query(
        "INSERT INTO captain_wakeups (id, session_id, reason, fire_at, status) VALUES (?, ?, 'loop child wakeup', ?, 'pending')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(session_id)
    .bind(Utc::now() + ChronoDuration::seconds(3600))
    .execute(db)
    .await
    .expect("seed pending wakeup");
}

#[tokio::test]
async fn continuation_step_loop_substep_ignores_pending_wakeup_guard() {
    // Loop substep + pending wakeup -> SendNudge: the loop advances on turn completion.
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (run, _cfg, task) = setup_run_and_task(&db, None, 2).await;
        // Production fidelity: a loop substep reuses the parent loop task row, whose
        // persisted `node_kind` stays `"loop"`.
        sqlx::query("UPDATE teamwork_tasks SET node_kind = 'loop' WHERE id = ?")
            .bind(&task.id)
            .execute(&db)
            .await
            .unwrap();
        let child = service::create_session(&db, None, "Loop Child".into(), None)
            .await
            .unwrap();
        seed_pending_wakeup(&db, &child.id).await;
        assert!(has_pending_wakeup(&db, &child.id).await.unwrap());

        let decision = evaluate_worker_continuation_step(
            &db,
            &acp,
            &run.id,
            &task.id,
            &child.id,
            None,
            || async {},
        )
        .await;
        assert_eq!(
            decision,
            ContinuationStepDecision::SendNudge,
            "loop substep with a pending wakeup must advance via nudge, not wait"
        );
    }

    // Non-loop task + pending wakeup -> WaitForWakeup (wakeup-aware pause preserved).
    {
        let db = init_memory_db().await.unwrap();
        let acp = Arc::new(AcpSessionManager::default());
        let (run, _cfg, task) = setup_run_and_task(&db, None, 2).await;
        let child = service::create_session(&db, None, "Worker Child".into(), None)
            .await
            .unwrap();
        seed_pending_wakeup(&db, &child.id).await;

        let decision = evaluate_worker_continuation_step(
            &db,
            &acp,
            &run.id,
            &task.id,
            &child.id,
            None,
            || async {},
        )
        .await;
        assert_eq!(
            decision,
            ContinuationStepDecision::WaitForWakeup,
            "non-loop worker must keep pausing for pending wakeups"
        );
    }
}

#[tokio::test]
async fn local_worker_executor_loop_substep_advances_on_turn_end_despite_pending_wakeup() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    // The child schedules a far-future wakeup and ends its turn. A loop substep
    // must NOT pause for it: the executor nudges, the child reports, the loop advances.
    let state = MockWorkerState::new(vec![
        MockTurnAction::ScheduleWakeup {
            delay_seconds: 300,
            reason: "Wait for the render exit file".into(),
            dedupe_key: Some("promo-render-iter2".into()),
            interval_seconds: None,
            max_fires: None,
        },
        MockTurnAction::ReportCompleted {
            summary: "Fix applied; the engine owns the render".into(),
        },
    ]);
    let ws_url = start_scripted_ws_acp_agent(Arc::clone(&state)).await;
    let agent = service::create_agent_connection(
        &db,
        "Mock Loop Child Agent".into(),
        "websocket".into(),
        json!({ "url": ws_url }).to_string(),
        None,
    )
    .await
    .unwrap();

    let (run, cfg, mut task) = setup_run_and_task(&db, Some(agent.id.clone()), 2).await;
    let task_id = task.id.clone();
    // Production fidelity: the in-memory substep struct carries `"loop_substep"` while
    // the reused parent loop task row keeps persisted `node_kind = 'loop'`.
    task.node_kind = "loop_substep".to_string();
    sqlx::query("UPDATE teamwork_tasks SET node_kind = 'loop' WHERE id = ?")
        .bind(&task_id)
        .execute(&db)
        .await
        .unwrap();

    let outcome = tokio::time::timeout(
        Duration::from_secs(60),
        LocalWorkerExecutor.execute(WorkerExecContext {
            sink: Some(sink_dyn),
            db: db.clone(),
            acp_manager: acp,
            run,
            cfg,
            task,
        }),
    )
    .await
    .expect("loop substep must not hang on its self-scheduled wakeup");
    assert_eq!(outcome.status, "completed");

    let prompts = state.prompts();
    assert!(
        prompts.len() >= 2,
        "expected initial prompt + loop continuation nudge, got {}",
        prompts.len()
    );
    assert!(
        prompts[1].contains("review/fix loop") && prompts[1].contains("postFixCheck"),
        "expected the loop-aware continuation nudge, got: {}",
        prompts[1]
    );
    assert!(
        !prompts
            .iter()
            .any(|p| p.contains("[Scheduled Wakeup")),
        "the far-future wakeup must never fire while the loop advances"
    );
    let child_session_id = wait_for_worker_session_id(&db, &task_id).await;
    assert!(
        !has_pending_wakeup(&db, &child_session_id).await.unwrap(),
        "loop child's pending wakeup must be cancelled when the loop advances"
    );
}
