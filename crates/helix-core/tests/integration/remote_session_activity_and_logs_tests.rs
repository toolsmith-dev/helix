use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::SinkExt;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::REMOTE_SYNC_MODE_EXISTING_PATH;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    self, AcpConsoleEvent, AcpLogEvent, AcpSessionManager, FileChangeEntry, SessionLiveState,
};
use helix_core::storage::{MAX_CHANGES_SNAPSHOT_BYTES, MAX_SINGLE_FILE_DIFF_BYTES};
use helix_core::worker::peer::RemoteWorkerEventSink;
use helix_core::worker::CreateSessionWorkerOptions;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message as WsMessage;

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingEventSink {
    fn snapshot(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

struct MockActivityPeerHandle {
    base_url: String,
    clear_calls: Arc<Mutex<Vec<Value>>>,
    live_state_response: Arc<Mutex<Option<SessionLiveState>>>,
    task_file_changes: Arc<Mutex<Option<Value>>>,
    rpc_prompt_file_changes: Arc<Mutex<Option<Value>>>,
}

async fn start_mock_activity_peer(remote_sid: &'static str) -> MockActivityPeerHandle {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let (ws_tx, _) = broadcast::channel::<String>(256);
    let clear_calls = Arc::new(Mutex::new(Vec::<Value>::new()));
    let live_state_response = Arc::new(Mutex::new(None::<SessionLiveState>));
    let task_file_changes = Arc::new(Mutex::new(None::<Value>));
    let rpc_prompt_file_changes = Arc::new(Mutex::new(None::<Value>));

    let clear_calls_srv = clear_calls.clone();
    let live_state_srv = live_state_response.clone();
    let task_file_changes_srv = task_file_changes.clone();
    let rpc_prompt_file_changes_srv = rpc_prompt_file_changes.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_tx = ws_tx.clone();
            let clear_calls = clear_calls_srv.clone();
            let live_state = live_state_srv.clone();
            let task_file_changes = task_file_changes_srv.clone();
            let rpc_prompt_file_changes = rpc_prompt_file_changes_srv.clone();

            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let Ok(n) = stream.peek(&mut buf).await else {
                    return;
                };
                let preview = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = preview.lines().next().unwrap_or("");

                if first_line.starts_with("GET /api/events") {
                    if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                        let mut rx = ws_tx.subscribe();
                        while let Ok(msg) = rx.recv().await {
                            if ws.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    return;
                }

                let mut raw = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_length: Option<usize> = None;
                let mut header_end: Option<usize> = None;
                loop {
                    let Ok(read_n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if read_n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&tmp[..read_n]);
                    if header_end.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            for line in hdr.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse::<usize>().ok();
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        let need = content_length.unwrap_or(0);
                        if raw.len() >= he + need {
                            break;
                        }
                    }
                }

                let req_str = String::from_utf8_lossy(&raw).to_string();
                let req_line = req_str.lines().next().unwrap_or("");
                let body_str = header_end
                    .map(|he| String::from_utf8_lossy(&raw[he..]).to_string())
                    .unwrap_or_default();

                let (status, resp_body) = if req_line.starts_with("GET /api/health") {
                    (
                        "200 OK",
                        json!({ "ok": true, "environmentId": "env-activity-test" }).to_string(),
                    )
                } else if req_line.starts_with("POST /api/auth/ws-ticket") {
                    ("404 Not Found", json!({ "error": "not found" }).to_string())
                } else if req_line.starts_with("POST /api/worker/tasks") {
                    let spec: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                    let remote_task_id = spec
                        .get("remoteTaskId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("rt-1")
                        .to_string();
                    let remote_task_id_bg = remote_task_id.clone();
                    let ws_tx_bg = ws_tx.clone();
                    let task_file_changes_bg = task_file_changes.clone();
                    tokio::spawn(async move {
                        let remote_task_id = remote_task_id_bg;
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let emit = |event: &str, payload: Value| {
                            let _ = ws_tx_bg.send(
                                json!({ "event": event, "payload": payload }).to_string(),
                            );
                        };
                        emit(
                            "worker:session_created",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "remoteSessionId": remote_sid,
                                "remoteWorkingDir": "/remote/repo",
                                "agentConnectionId": "remote-agent-resolved",
                            }),
                        );
                        emit(
                            "worker:status",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "status": "running",
                                "message": "Executing remote worker prompt",
                            }),
                        );
                        emit(
                            "worker:acp_log",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "timestamp": "2026-01-01T00:00:01Z",
                                "direction": "out",
                                "summary": "session/prompt",
                                "raw": "{\"method\":\"session/prompt\"}",
                            }),
                        );
                        emit(
                            "worker:acp_console",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "timestamp": "2026-01-01T00:00:02Z",
                                "source": "command",
                                "title": "run_tests",
                                "text": "$ cargo test",
                            }),
                        );
                        emit(
                            "worker:chunk",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "kind": "thought",
                                "delta": "Checking workspace state",
                            }),
                        );
                        emit(
                            "worker:tool_call",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "toolCallId": "tc-init-1",
                                "title": "Run cargo test",
                                "name": "bash",
                                "status": "in_progress",
                                "kind": "execute",
                                "command": "cargo test",
                            }),
                        );
                        emit(
                            "worker:tool_call",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "toolCallId": "tc-init-1",
                                "title": "Tool call",
                                "status": "completed",
                                "output": "ok. 42 passed",
                            }),
                        );
                        // Attempt terminal->non-terminal regression (must be ignored)
                        emit(
                            "worker:tool_call",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "toolCallId": "tc-init-1",
                                "status": "in_progress",
                            }),
                        );
                        emit(
                            "worker:plan",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "entries": [
                                    { "content": "Inspect logs", "priority": "high", "status": "completed" },
                                    { "content": "Fix forwarding", "priority": "high", "status": "in_progress" }
                                ],
                            }),
                        );
                        emit(
                            "worker:subagent",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "subagent": {
                                    "sessionId": "sub-1",
                                    "title": "Codebase Researcher",
                                    "status": "running",
                                    "output": "Scanning crates..."
                                }
                            }),
                        );
                        emit(
                            "worker:compaction",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "compaction": {
                                    "compactionId": "cmp-1",
                                    "status": "completed",
                                    "beforeTokens": 50000,
                                    "afterTokens": 12000,
                                }
                            }),
                        );
                        emit(
                            "worker:available_commands",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "commands": [
                                    { "name": "compact", "description": "Compact context" }
                                ],
                            }),
                        );
                        emit(
                            "worker:config_options",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "configOptions": [],
                            }),
                        );
                        emit(
                            "worker:stats",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "usage": { "inputTokens": 120, "outputTokens": 45 },
                            }),
                        );
                        let changes = task_file_changes_bg.lock().unwrap().clone().unwrap_or_else(|| {
                            json!([
                                {
                                    "path": "src/main.rs",
                                    "status": "modified",
                                    "added": 1,
                                    "removed": 0,
                                    "diff": "+println!(\"hi\");"
                                }
                            ])
                        });
                        emit(
                            "worker:file_changes",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "changes": changes
                            }),
                        );
                        emit(
                            "worker:chunk",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "kind": "text",
                                "delta": "Initial remote response",
                            }),
                        );
                        emit(
                            "worker:stats",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "stopReason": "end_turn",
                                "steps": 3,
                                "llmMs": 900,
                                "toolMs": 400,
                                "ttftMs": 150,
                            }),
                        );
                        emit(
                            "worker:finished",
                            json!({
                                "remoteTaskId": remote_task_id,
                                "status": "completed",
                                "remoteSessionId": remote_sid,
                                "remoteWorkingDir": "/remote/repo",
                            }),
                        );
                    });
                    (
                        "202 Accepted",
                        json!({ "remoteTaskId": remote_task_id, "status": "accepted" }).to_string(),
                    )
                } else if req_line.starts_with("POST /api/rpc/get_session_live_state") {
                    let body = serde_json::to_string(&*live_state.lock().unwrap()).unwrap();
                    ("200 OK", body)
                } else if req_line.starts_with("POST /api/rpc/clear_session_logs") {
                    let body: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                    clear_calls.lock().unwrap().push(body);
                    ("200 OK", "null".to_string())
                } else if req_line.starts_with("POST /api/rpc/get_session") {
                    ("200 OK", json!({ "id": remote_sid }).to_string())
                } else if req_line.starts_with("POST /api/rpc/send_prompt") {
                    let ws_tx_bg = ws_tx.clone();
                    let rpc_file_changes_bg = rpc_prompt_file_changes.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let emit = |event: &str, payload: Value| {
                            let _ = ws_tx_bg.send(
                                json!({ "event": event, "payload": payload }).to_string(),
                            );
                        };
                        // Noise from an unrelated remote session (must be ignored!)
                        emit(
                            "acp-log",
                            json!({
                                "sessionId": "other-remote-sess",
                                "timestamp": "2026-01-01T00:01:00Z",
                                "direction": "in",
                                "summary": "noise",
                                "raw": "noise",
                            }),
                        );
                        emit(
                            "acp-console",
                            json!({
                                "sessionId": "other-remote-sess",
                                "timestamp": "2026-01-01T00:01:00Z",
                                "source": "stdout",
                                "title": null,
                                "text": "noise",
                            }),
                        );

                        // Real follow-up session events with remote_sid
                        emit(
                            "acp-log",
                            json!({
                                "sessionId": remote_sid,
                                "timestamp": "2026-01-01T00:01:01Z",
                                "direction": "in",
                                "summary": "session/update (tool_call)",
                                "raw": "{\"method\":\"session/update\"}",
                            }),
                        );
                        emit(
                            "acp-console",
                            json!({
                                "sessionId": remote_sid,
                                "timestamp": "2026-01-01T00:01:02Z",
                                "source": "stdout",
                                "title": "git status",
                                "text": "clean tree\n",
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "thoughtDelta",
                                "delta": "Follow-up reasoning",
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "toolCall",
                                "toolCallId": "tc-follow-1",
                                "title": "Check git status",
                                "name": "bash",
                                "status": "in_progress",
                                "kind": "execute",
                                "command": "git status",
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "plan",
                                "entries": [
                                    { "content": "Verify status", "priority": "medium", "status": "completed" }
                                ],
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "compactionUpdate",
                                "compaction": {
                                    "compactionId": "cmp-follow-1",
                                    "status": "completed",
                                    "beforeTokens": 20000,
                                    "afterTokens": 8000,
                                }
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "usage",
                                "usage": { "inputTokens": 300, "outputTokens": 75 },
                            }),
                        );
                        if let Some(changes) = rpc_file_changes_bg.lock().unwrap().clone() {
                            emit(
                                "prompt-update",
                                json!({
                                    "session_id": remote_sid,
                                    "type": "fileChanges",
                                    "changes": changes,
                                }),
                            );
                        }
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "delta",
                                "delta": "Follow-up remote response",
                            }),
                        );
                        emit(
                            "prompt-update",
                            json!({
                                "session_id": remote_sid,
                                "type": "stop",
                                "stopReason": "end_turn",
                                "steps": 2,
                                "llmMs": 500,
                                "toolMs": 120,
                                "ttftMs": 80,
                            }),
                        );
                    });
                    tokio::time::sleep(Duration::from_millis(90)).await;
                    ("200 OK", "null".to_string())
                } else {
                    ("404 Not Found", json!({ "error": "unhandled" }).to_string())
                };

                let resp = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    MockActivityPeerHandle {
        base_url,
        clear_calls,
        live_state_response,
        task_file_changes,
        rpc_prompt_file_changes,
    }
}

#[test]
fn remote_worker_event_sink_wraps_acp_logs_console_and_activity_updates() {
    let inner = Arc::new(RecordingEventSink::default());
    let sink = RemoteWorkerEventSink::new(
        inner.clone() as Arc<dyn EventSink>,
        "rtask-49".to_string(),
        "remote-sess-49".to_string(),
    );

    // Matching acp-log & acp-console
    sink.emit(
        "acp-log",
        json!({
            "sessionId": "remote-sess-49",
            "timestamp": "2026-01-01T00:00:00Z",
            "direction": "out",
            "summary": "session/prompt",
            "raw": "{\"id\":1}"
        }),
    );
    sink.emit(
        "acp-console",
        json!({
            "sessionId": "remote-sess-49",
            "timestamp": "2026-01-01T00:00:01Z",
            "source": "command",
            "title": "bash",
            "text": "$ ls"
        }),
    );
    // Unrelated session log must NOT emit worker:acp_log
    sink.emit(
        "acp-log",
        json!({
            "sessionId": "other-session",
            "timestamp": "2026-01-01T00:00:02Z",
            "direction": "in",
            "summary": "other",
            "raw": "{}"
        }),
    );
    // Matching prompt-update variants: plan, compactionUpdate, availableCommands, configOptions
    sink.emit(
        "prompt-update",
        json!({
            "session_id": "remote-sess-49",
            "type": "plan",
            "entries": [{ "content": "Step 1", "priority": "high", "status": "pending" }]
        }),
    );
    sink.emit(
        "prompt-update",
        json!({
            "session_id": "remote-sess-49",
            "type": "compactionUpdate",
            "compaction": { "compactionId": "c1", "status": "completed" }
        }),
    );
    sink.emit(
        "prompt-update",
        json!({
            "session_id": "remote-sess-49",
            "type": "availableCommands",
            "commands": [{ "name": "help", "description": "Help" }]
        }),
    );
    sink.emit(
        "prompt-update",
        json!({
            "session_id": "remote-sess-49",
            "type": "configOptions",
            "configOptions": []
        }),
    );

    let events = inner.snapshot();
    let worker_logs: Vec<_> = events.iter().filter(|(e, _)| e == "worker:acp_log").collect();
    assert_eq!(worker_logs.len(), 1);
    assert_eq!(worker_logs[0].1["remoteTaskId"], "rtask-49");
    assert_eq!(worker_logs[0].1["summary"], "session/prompt");

    let worker_console: Vec<_> = events
        .iter()
        .filter(|(e, _)| e == "worker:acp_console")
        .collect();
    assert_eq!(worker_console.len(), 1);
    assert_eq!(worker_console[0].1["remoteTaskId"], "rtask-49");
    assert_eq!(worker_console[0].1["text"], "$ ls");

    assert!(events
        .iter()
        .any(|(e, p)| e == "worker:plan" && p["remoteTaskId"] == "rtask-49"));
    assert!(events
        .iter()
        .any(|(e, p)| e == "worker:compaction" && p["remoteTaskId"] == "rtask-49"));
    assert!(events
        .iter()
        .any(|(e, p)| e == "worker:available_commands" && p["remoteTaskId"] == "rtask-49"));
    assert!(events
        .iter()
        .any(|(e, p)| e == "worker:config_options" && p["remoteTaskId"] == "rtask-49"));
}

#[tokio::test]
async fn remote_bound_session_forwards_all_live_activity_and_logs_on_initial_and_followup_turns() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let peer = start_mock_activity_peer("remote-sid-49").await;

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer.base_url.clone(),
            auth_token: Some("tok-49".to_string()),
            device_id: Some("dev-49".to_string()),
            default_agent_connection_id: Some("remote-agent-1".to_string()),
            max_permission_mode: Some("allow_all".to_string()),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        None,
        "Remote Activity Test".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/remote/repo".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    // --- Turn 1: Initial remote-bound turn (/api/worker/tasks -> worker:* events) ---
    let sink1 = Arc::new(RecordingEventSink::default());
    service::send_prompt(
        Some(sink1.clone() as Arc<dyn EventSink>),
        &db,
        &acp,
        session.id.clone(),
        "Run tests on remote".to_string(),
        None,
    )
    .await
    .unwrap();

    let ev1 = sink1.snapshot();
    let session_updated = ev1
        .iter()
        .find(|(e, p)| e == "session-updated" && p["id"] == session.id)
        .map(|(_, p)| p.clone())
        .expect("expected session-updated after worker:session_created");
    assert_eq!(session_updated["remote_session_id"], "remote-sid-49");
    assert_eq!(session_updated["remote_working_dir"], "/remote/repo");
    assert_eq!(
        session_updated["remote_agent_connection_id"],
        "remote-agent-resolved"
    );
    let persisted_after_create =
        service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        persisted_after_create.remote_session_id.as_deref(),
        Some("remote-sid-49")
    );
    assert_eq!(
        persisted_after_create.remote_agent_connection_id.as_deref(),
        Some("remote-agent-resolved")
    );
    // Verify ACP log & console streamed live with rewritten local session ID
    assert!(
        ev1.iter().any(|(e, p)| {
            e == "acp-log"
                && p["sessionId"] == session.id
                && p["summary"] == "session/prompt"
        }),
        "Expected live acp-log rewritten to local session id; got {:?}",
        ev1
    );
    assert!(
        ev1.iter().any(|(e, p)| {
            e == "acp-console"
                && p["sessionId"] == session.id
                && p["source"] == "command"
                && p["text"] == "$ cargo test"
        }),
        "Expected live acp-console command entry; got {:?}",
        ev1
    );
    assert!(
        ev1.iter().any(|(e, p)| {
            e == "acp-console"
                && p["sessionId"] == session.id
                && p["text"] == "Executing remote worker prompt"
        }),
        "Expected worker:status forwarded to acp-console"
    );
    // Verify live toolCall, thoughtDelta, plan, subagentUpdate, compactionUpdate, usage, fileChanges, stop stats
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update"
            && p["session_id"] == session.id
            && p["type"] == "thoughtDelta"
            && p["delta"] == "Checking workspace state"
    }));
    let tc_events: Vec<_> = ev1
        .iter()
        .filter(|(e, p)| {
            e == "prompt-update"
                && p["session_id"] == session.id
                && p["type"] == "toolCall"
                && p["toolCallId"] == "tc-init-1"
        })
        .collect();
    assert_eq!(tc_events.len(), 3);
    assert_eq!(tc_events[0].1["status"], "in_progress");
    assert_eq!(tc_events[0].1["title"], "Run cargo test");
    assert_eq!(tc_events[1].1["status"], "completed");
    assert_eq!(tc_events[1].1["title"], "Run cargo test"); // Not overwritten by generic "Tool call"
    assert_eq!(tc_events[2].1["status"], "completed"); // Terminal status not regressed

    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "plan"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "subagentUpdate"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "compactionUpdate"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "availableCommands"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "configOptions"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "usage"
    }));
    assert!(ev1.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "fileChanges"
    }));
    let stop1 = ev1
        .iter()
        .find(|(e, p)| e == "prompt-update" && p["session_id"] == session.id && p["type"] == "stop")
        .expect("expected final stop event");
    assert_eq!(stop1.1["stopReason"], "end_turn");
    assert_eq!(stop1.1["steps"], 3);
    assert_eq!(stop1.1["llmMs"], 900);
    assert_eq!(stop1.1["toolMs"], 400);
    assert_eq!(stop1.1["ttftMs"], 150);

    // Verify hub in-memory buffers populated
    assert!(!acp.get_acp_logs(&session.id).is_empty());
    assert!(!acp.get_console_entries(&session.id).is_empty());

    // Verify persisted DB artifacts for turn 1
    let msgs1 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    assert!(msgs1.iter().any(|m| m.role == "tool" && m.content.contains("Run cargo test")));
    assert!(msgs1.iter().any(|m| m.role == "plan" && m.content.contains("Inspect logs")));
    assert!(msgs1.iter().any(|m| m.role == "subagent" && m.content.contains("completed")));
    assert!(msgs1.iter().any(|m| m.role == "compaction" && m.content.contains("cmp-1")));
    assert!(msgs1.iter().any(|m| m.role == "changes" && m.content.contains("src/main.rs")));

    // --- Turn 2: Follow-up remote-bound turn (Peer RPC send_prompt -> raw WS events) ---
    let sink2 = Arc::new(RecordingEventSink::default());
    service::send_prompt(
        Some(sink2.clone() as Arc<dyn EventSink>),
        &db,
        &acp,
        session.id.clone(),
        "Now check git status".to_string(),
        None,
    )
    .await
    .unwrap();

    let ev2 = sink2.snapshot();
    // Noise from unrelated session must never leak
    assert!(!ev2.iter().any(|(_, p)| p["summary"] == "noise" || p["text"] == "noise"));
    // Real follow-up ACP log & console forwarded with local session ID
    assert!(ev2.iter().any(|(e, p)| {
        e == "acp-log"
            && p["sessionId"] == session.id
            && p["summary"] == "session/update (tool_call)"
    }));
    assert!(ev2.iter().any(|(e, p)| {
        e == "acp-console"
            && p["sessionId"] == session.id
            && p["source"] == "stdout"
            && p["text"] == "clean tree\n"
    }));
    // Follow-up live activity events
    assert!(ev2.iter().any(|(e, p)| {
        e == "prompt-update"
            && p["session_id"] == session.id
            && p["type"] == "toolCall"
            && p["toolCallId"] == "tc-follow-1"
    }));
    assert!(ev2.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "plan"
    }));
    assert!(ev2.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "compactionUpdate"
    }));
    assert!(ev2.iter().any(|(e, p)| {
        e == "prompt-update" && p["session_id"] == session.id && p["type"] == "usage"
    }));
    let stop2 = ev2
        .iter()
        .find(|(e, p)| e == "prompt-update" && p["session_id"] == session.id && p["type"] == "stop")
        .expect("expected follow-up stop event");
    assert_eq!(stop2.1["stopReason"], "end_turn");
    assert_eq!(stop2.1["steps"], 2);
    assert_eq!(stop2.1["llmMs"], 500);

    // Follow-up tool call left in_progress at stop must be finalized to completed on persistence
    let msgs2 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let persisted_follow_tool = msgs2
        .iter()
        .find(|m| m.role == "tool" && m.content.contains("tc-follow-1"))
        .expect("expected persisted follow-up tool call");
    assert!(
        persisted_follow_tool.content.contains("\"status\":\"completed\""),
        "expected finalized completed status, got {}",
        persisted_follow_tool.content
    );
}

#[tokio::test]
async fn get_session_live_state_and_clear_logs_bridge_to_remote_worker() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let peer = start_mock_activity_peer("remote-sid-hydrate").await;

    *peer.live_state_response.lock().unwrap() = Some(SessionLiveState {
        session_id: "remote-sid-hydrate".to_string(),
        is_running: true,
        started_at_ms: 1700000000000,
        streaming_text: "Streaming from peer...".to_string(),
        streaming_thought: "Peer thinking...".to_string(),
        tool_calls: vec![],
        plan: vec![],
        subagents: vec![],
        compactions: vec![],
        pending_permissions: vec![json!({
            "requestId": "perm-1",
            "sessionId": "remote-sid-hydrate",
            "title": "Run shell"
        })],
        console_entries: vec![AcpConsoleEvent {
            session_id: "remote-sid-hydrate".to_string(),
            timestamp: "2026-01-01T00:05:00Z".to_string(),
            source: "command".to_string(),
            title: Some("bash".to_string()),
            text: "$ pytest".to_string(),
        }],
        acp_logs: vec![AcpLogEvent {
            session_id: "remote-sid-hydrate".to_string(),
            timestamp: "2026-01-01T00:05:01Z".to_string(),
            direction: "in".to_string(),
            summary: "session/update (agent_message_chunk)".to_string(),
            raw: "{\"jsonrpc\":\"2.0\"}".to_string(),
        }],
        completion_state: None,
        completion_error: None,
        failure_category: None,
    });

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Hydrate Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer.base_url.clone(),
            auth_token: Some("tok-h".to_string()),
            device_id: Some("dev-h".to_string()),
            max_permission_mode: Some("allow_all".to_string()),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        None,
        "Hydrate Test".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/remote/repo".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    query("UPDATE sessions SET remote_session_id = ? WHERE id = ?")
        .bind("remote-sid-hydrate")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // Hub local buffers are completely empty — get_session_live_state_for_session must fetch from peer & rewrite IDs
    let live = service::get_session_live_state_for_session(&db, &acp, session.id.clone())
        .await
        .expect("expected hydrated remote live state");
    assert_eq!(live.session_id, session.id);
    assert!(live.is_running);
    assert_eq!(live.streaming_text, "Streaming from peer...");
    assert_eq!(live.console_entries.len(), 1);
    assert_eq!(live.console_entries[0].session_id, session.id);
    assert_eq!(live.console_entries[0].text, "$ pytest");
    assert_eq!(live.acp_logs.len(), 1);
    assert_eq!(live.acp_logs[0].session_id, session.id);
    assert_eq!(
        live.acp_logs[0].summary,
        "session/update (agent_message_chunk)"
    );
    assert_eq!(live.pending_permissions[0]["sessionId"], session.id);

    // Hub buffers should now be cached locally
    assert_eq!(acp.get_acp_logs(&session.id).len(), 1);
    assert_eq!(acp.get_console_entries(&session.id).len(), 1);

    // Clear only ACP logs -> local ACP logs cleared, console entries preserved, peer RPC invoked with remoteSessionId
    service::clear_session_logs_for_session(&db, &acp, session.id.clone(), Some("acp".to_string()))
        .await
        .unwrap();
    assert!(acp.get_acp_logs(&session.id).is_empty());
    assert_eq!(acp.get_console_entries(&session.id).len(), 1);

    let clear_calls = peer.clear_calls.lock().unwrap().clone();
    assert_eq!(clear_calls.len(), 1);
    assert_eq!(clear_calls[0]["sessionId"], "remote-sid-hydrate");
    assert_eq!(clear_calls[0]["scope"], "acp");
}

fn huge_remote_file_changes() -> Value {
    json!(
        (0..20)
            .map(|i| {
                json!({
                    "path": format!("src/big_{}.rs", i),
                    "status": "added",
                    "added": 1000,
                    "removed": 0,
                    "diff": format!("+{}", "x".repeat(100 * 1024))
                })
            })
            .collect::<Vec<_>>()
    )
}

fn assert_capped_remote_file_changes(changes: &Value) -> Vec<FileChangeEntry> {
    let entries: Vec<FileChangeEntry> =
        serde_json::from_value(changes.clone()).expect("file changes payload");
    assert_eq!(entries.len(), 20);
    for entry in &entries {
        assert!(
            entry.diff.len() <= MAX_SINGLE_FILE_DIFF_BYTES,
            "file {} diff len {} exceeds cap",
            entry.path,
            entry.diff.len()
        );
    }
    assert!(entries
        .iter()
        .any(|e| e.diff_omitted_reason.as_deref() == Some("truncated")));
    let serialized = serde_json::to_string(&entries).expect("serialize capped changes");
    assert!(
        serialized.len() <= MAX_CHANGES_SNAPSHOT_BYTES,
        "snapshot len {} exceeds {}",
        serialized.len(),
        MAX_CHANGES_SNAPSHOT_BYTES
    );
    entries
}

#[tokio::test]
async fn remote_live_file_changes_are_capped_on_worker_and_prompt_update_paths() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let peer = start_mock_activity_peer("remote-sid-filecaps").await;
    let huge = huge_remote_file_changes();
    *peer.task_file_changes.lock().unwrap() = Some(huge.clone());
    *peer.rpc_prompt_file_changes.lock().unwrap() = Some(huge);

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "File Caps Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer.base_url.clone(),
            auth_token: Some("tok-fc".to_string()),
            device_id: Some("dev-fc".to_string()),
            default_agent_connection_id: Some("remote-agent-1".to_string()),
            max_permission_mode: Some("allow_all".to_string()),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        None,
        "Remote File Caps".to_string(),
        None,
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/remote/repo".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    // Path 1: worker:file_changes WS event during the initial worker task turn.
    let sink1 = Arc::new(RecordingEventSink::default());
    service::send_prompt(
        Some(sink1.clone() as Arc<dyn EventSink>),
        &db,
        &acp,
        session.id.clone(),
        "first remote turn".to_string(),
        None,
    )
    .await
    .unwrap();
    let ev1 = sink1.snapshot();
    let changes1 = ev1
        .iter()
        .find(|(e, p)| {
            e == "prompt-update"
                && p["session_id"] == session.id
                && p["type"] == "fileChanges"
        })
        .map(|(_, p)| p["changes"].clone())
        .expect("expected worker:file_changes forward");
    assert_capped_remote_file_changes(&changes1);
    let msgs1 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let persisted1: Value = serde_json::from_str(
        &msgs1
            .iter()
            .rev()
            .find(|m| m.role == "changes")
            .expect("persisted change snapshot")
            .content,
    )
    .expect("persisted changes json");
    assert_eq!(changes1, persisted1);

    // Path 2: prompt-update fileChanges forwarded from the peer follow-up RPC turn.
    let sink2 = Arc::new(RecordingEventSink::default());
    service::send_prompt(
        Some(sink2.clone() as Arc<dyn EventSink>),
        &db,
        &acp,
        session.id.clone(),
        "second remote turn".to_string(),
        None,
    )
    .await
    .unwrap();
    let ev2 = sink2.snapshot();
    let changes2 = ev2
        .iter()
        .find(|(e, p)| {
            e == "prompt-update"
                && p["session_id"] == session.id
                && p["type"] == "fileChanges"
        })
        .map(|(_, p)| p["changes"].clone())
        .expect("expected prompt-update fileChanges forward");
    assert_capped_remote_file_changes(&changes2);
    let msgs2 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let persisted2: Value = serde_json::from_str(
        &msgs2
            .iter()
            .rev()
            .find(|m| m.role == "changes")
            .expect("persisted follow-up change snapshot")
            .content,
    )
    .expect("persisted follow-up changes json");
    assert_eq!(changes2, persisted2);
}
