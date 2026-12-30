use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use futures::SinkExt;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::REMOTE_SYNC_MODE_EXISTING_PATH;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::ui_preferences::{save_ui_settings, FallbackTarget, UiSettings};
use helix_core::worker::{CreateSessionWorkerOptions, RemoteTaskSpec};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Notify};
use tokio_tungstenite::tungstenite::Message as WsMessage;

#[derive(Default)]
struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit(&self, _event: &str, _payload: Value) {}
}

#[derive(Default)]
struct RecordingEventSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

struct MockRemotePeer {
    base_url: String,
    get_session_live: Arc<AtomicBool>,
    dispatched_prompts: Arc<Mutex<Vec<String>>>,
    followup_prompts: Arc<Mutex<Vec<String>>>,
    followup_started: Arc<Notify>,
    followup_release: Arc<Notify>,
}

async fn start_mock_remote_peer() -> MockRemotePeer {
    start_mock_remote_peer_with_options(false, "Initial remote response.").await
}

async fn start_mock_remote_peer_with_followup_gate(gate_followups: bool) -> MockRemotePeer {
    start_mock_remote_peer_with_options(gate_followups, "Initial remote response.").await
}

async fn start_mock_remote_peer_with_initial_text(initial_response_text: &str) -> MockRemotePeer {
    start_mock_remote_peer_with_options(false, initial_response_text).await
}

async fn start_mock_remote_peer_with_options(
    gate_followups: bool,
    initial_response_text: &str,
) -> MockRemotePeer {
    let initial_response_text = initial_response_text.to_string();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let (ws_tx, _) = broadcast::channel::<String>(64);
    let get_session_live = Arc::new(AtomicBool::new(true));
    let dispatched_prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let followup_prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let followup_started = Arc::new(Notify::new());
    let followup_release = Arc::new(Notify::new());

    let get_session_live_srv = Arc::clone(&get_session_live);
    let dispatched_prompts_srv = Arc::clone(&dispatched_prompts);
    let followup_prompts_srv = Arc::clone(&followup_prompts);
    let followup_started_srv = Arc::clone(&followup_started);
    let followup_release_srv = Arc::clone(&followup_release);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_tx = ws_tx.clone();
            let get_session_live = Arc::clone(&get_session_live_srv);
            let dispatched_prompts = Arc::clone(&dispatched_prompts_srv);
            let followup_prompts = Arc::clone(&followup_prompts_srv);
            let followup_started = Arc::clone(&followup_started_srv);
            let followup_release = Arc::clone(&followup_release_srv);
            let initial_response_text = initial_response_text.clone();

            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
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

                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let Ok(read_n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if read_n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..read_n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let headers_str = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in headers_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(hend) = header_end {
                        if req_buf.len() >= hend + content_length {
                            break;
                        }
                    }
                }

                let req_text = String::from_utf8_lossy(&req_buf);
                let req_line = req_text.lines().next().unwrap_or("");
                let body_bytes = header_end.map(|hend| &req_buf[hend..]).unwrap_or(&[]);

                let write_json = |status: &str, body: String| -> Vec<u8> {
                    format!(
                        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        body.len(),
                        body
                    )
                    .into_bytes()
                };

                if req_line.starts_with("GET /api/health") {
                    let body = json!({
                        "status": "ok",
                        "os": "linux",
                        "environmentId": "env-linux-prompt-dup-test",
                    })
                    .to_string();
                    let _ = stream.write_all(&write_json("200 OK", body)).await;
                } else if req_line.starts_with("POST /api/auth/ws-ticket") {
                    let body = json!({ "ticket": "hwt_mock_ticket" }).to_string();
                    let _ = stream.write_all(&write_json("200 OK", body)).await;
                } else if req_line.starts_with("POST /api/worker/tasks") {
                    let spec: RemoteTaskSpec = serde_json::from_slice(body_bytes).unwrap();
                    dispatched_prompts
                        .lock()
                        .unwrap()
                        .push(spec.prompt.clone());
                    let rtid = spec.remote_task_id.clone();
                    let wd = spec.working_dir.clone();

                    let resp_body = json!({
                        "remoteTaskId": rtid,
                        "status": "accepted"
                    })
                    .to_string();
                    let _ = stream
                        .write_all(&write_json("202 Accepted", resp_body))
                        .await;

                    let ws_tx_bg = ws_tx.clone();
                    let initial_response_text = initial_response_text.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "kind": "text",
                                    "delta": initial_response_text
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:finished",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "status": "completed",
                                    "error": Value::Null,
                                    "durationMs": 20,
                                    "remoteSessionId": "remote-sess-48",
                                    "remoteWorkingDir": wd,
                                }
                            })
                            .to_string(),
                        );
                    });
                } else if req_line.starts_with("POST /api/rpc/get_session") {
                    if get_session_live.load(Ordering::SeqCst) {
                        let body = json!({
                            "id": "remote-sess-48",
                            "title": "Remote Session",
                        })
                        .to_string();
                        let _ = stream.write_all(&write_json("200 OK", body)).await;
                    } else {
                        let body = json!({ "error": "Session not found" }).to_string();
                        let _ = stream.write_all(&write_json("404 Not Found", body)).await;
                    }
                } else if req_line.starts_with("POST /api/rpc/send_prompt") {
                    let req_val: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
                    let remote_sid = req_val
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("remote-sess-48")
                        .to_string();
                    let prompt_content = req_val
                        .get("content")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    followup_prompts.lock().unwrap().push(prompt_content);

                    if gate_followups {
                        followup_started.notify_one();
                        followup_release.notified().await;
                    }

                    let ws_tx_bg = ws_tx.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "prompt-update",
                                "payload": {
                                    "session_id": remote_sid,
                                    "type": "delta",
                                    "delta": "Follow-up remote response.",
                                }
                            })
                            .to_string(),
                        );
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "prompt-update",
                                "payload": {
                                    "session_id": remote_sid,
                                    "type": "stop",
                                }
                            })
                            .to_string(),
                        );
                    });
                    let _ = stream
                        .write_all(&write_json("200 OK", json!({ "ok": true }).to_string()))
                        .await;
                } else {
                    let body = json!({ "error": "Not found" }).to_string();
                    let _ = stream.write_all(&write_json("404 Not Found", body)).await;
                }
            });
        }
    });

    MockRemotePeer {
        base_url,
        get_session_live,
        dispatched_prompts,
        followup_prompts,
        followup_started,
        followup_release,
    }
}

async fn setup_remote_session(
    peer_url: String,
) -> (
    helix_core::db::Db,
    Arc<AcpSessionManager>,
    helix_core::models::Session,
) {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Remote Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-linux-48".to_string()),
            default_agent_connection_id: Some("remote-agent-linux".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let session = service::create_session_with_worker(
        &db,
        None,
        "Remote Issue 48 Chat".to_string(),
        Some("remote-agent-linux".to_string()),
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("~/repos/helix".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    (db, acp, session)
}

#[tokio::test]
async fn remote_bound_send_prompt_does_not_duplicate_caller_persisted_user_message() {
    let peer = start_mock_remote_peer().await;
    let (db, acp, session) = setup_remote_session(peer.base_url).await;
    let sink: Arc<dyn EventSink> = Arc::new(NoopEventSink);

    // Turn 1: matches frontend SessionView flow (create_message followed by send_prompt).
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Check Linux build status".to_string(),
        None,
    )
    .await
    .unwrap();

    service::send_prompt(
        Some(Arc::clone(&sink)),
        &db,
        &acp,
        session.id.clone(),
        "Check Linux build status".to_string(),
        None,
    )
    .await
    .unwrap();

    let msgs_after_turn_1 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let user_msgs_1: Vec<&str> = msgs_after_turn_1
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .collect();
    let assistant_msgs_1: Vec<&str> = msgs_after_turn_1
        .iter()
        .filter(|m| m.role == "assistant")
        .map(|m| m.content.as_str())
        .collect();

    assert_eq!(
        user_msgs_1,
        vec!["Check Linux build status"],
        "initial remote turn must not insert a duplicate user message"
    );
    assert_eq!(assistant_msgs_1, vec!["Initial remote response."]);

    // Turn 2: follow-up on the now-live remote session.
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Now run cargo test".to_string(),
        None,
    )
    .await
    .unwrap();

    service::send_prompt(
        Some(sink),
        &db,
        &acp,
        session.id.clone(),
        "Now run cargo test".to_string(),
        None,
    )
    .await
    .unwrap();

    let msgs_after_turn_2 = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let user_msgs_2: Vec<&str> = msgs_after_turn_2
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .collect();
    let assistant_msgs_2: Vec<&str> = msgs_after_turn_2
        .iter()
        .filter(|m| m.role == "assistant")
        .map(|m| m.content.as_str())
        .collect();

    assert_eq!(
        user_msgs_2,
        vec!["Check Linux build status", "Now run cargo test"],
        "follow-up remote turn must not insert a duplicate user message"
    );
    assert_eq!(
        assistant_msgs_2,
        vec!["Initial remote response.", "Follow-up remote response."]
    );
    assert_eq!(
        peer.followup_prompts.lock().unwrap().as_slice(),
        &["Now run cargo test".to_string()]
    );
}

#[tokio::test]
async fn remote_rehydration_excludes_current_user_prompt_and_avoids_duplicate_user_rows() {
    let peer = start_mock_remote_peer().await;
    let (db, acp, session) = setup_remote_session(peer.base_url).await;
    let sink: Arc<dyn EventSink> = Arc::new(NoopEventSink);

    // Establish Turn 1 so remote_session_id is persisted.
    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Turn one prompt".to_string(),
        None,
    )
    .await
    .unwrap();
    service::send_prompt(
        Some(Arc::clone(&sink)),
        &db,
        &acp,
        session.id.clone(),
        "Turn one prompt".to_string(),
        None,
    )
    .await
    .unwrap();

    // Simulate peer restart / pruned remote session so Turn 2 triggers rehydration.
    peer.get_session_live.store(false, Ordering::SeqCst);

    service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "Turn two rehydrated prompt".to_string(),
        None,
    )
    .await
    .unwrap();
    service::send_prompt(
        Some(sink),
        &db,
        &acp,
        session.id.clone(),
        "Turn two rehydrated prompt".to_string(),
        None,
    )
    .await
    .unwrap();

    let msgs = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    let user_msgs: Vec<&str> = msgs
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .collect();
    assert_eq!(
        user_msgs,
        vec!["Turn one prompt", "Turn two rehydrated prompt"],
        "rehydrated remote turn must keep exactly one user message per turn"
    );

    let dispatched = peer.dispatched_prompts.lock().unwrap();
    assert_eq!(dispatched.len(), 2);
    let rehydrated_prompt = &dispatched[1];
    assert!(
        rehydrated_prompt.contains("[Reconnected Remote Session Context"),
        "expected rehydration context header, got: {}",
        rehydrated_prompt
    );
    assert!(
        rehydrated_prompt.contains("User: Turn one prompt"),
        "expected Turn 1 user message in rehydration context, got: {}",
        rehydrated_prompt
    );
    assert!(
        rehydrated_prompt.contains("Assistant: Initial remote response."),
        "expected Turn 1 assistant reply in rehydration context, got: {}",
        rehydrated_prompt
    );
    assert_eq!(
        rehydrated_prompt.matches("Turn two rehydrated prompt").count(),
        1,
        "current user prompt must appear only once (at the end), not duplicated inside prior context: {}",
        rehydrated_prompt
    );
}

#[tokio::test]
async fn remote_send_prompt_matches_local_contract_by_not_inserting_user_message_itself() {
    let peer = start_mock_remote_peer().await;
    let (db, acp, session) = setup_remote_session(peer.base_url).await;
    let sink: Arc<dyn EventSink> = Arc::new(NoopEventSink);

    service::send_prompt(
        Some(sink),
        &db,
        &acp,
        session.id.clone(),
        "Direct prompt without create_message".to_string(),
        None,
    )
    .await
    .unwrap();

    let msgs = service::list_messages_for_session(&db, session.id.clone())
        .await
        .unwrap();
    assert!(
        msgs.iter().all(|m| m.role != "user"),
        "send_prompt must not insert a user message on its own (matching local send_prompt): {:?}",
        msgs
    );
    assert!(
        msgs.iter()
            .any(|m| m.role == "assistant" && m.content == "Initial remote response."),
        "assistant response should still be persisted"
    );
}

#[tokio::test]
async fn remote_bound_turn_emits_sessions_app_control_changed_on_start_and_finish() {
    let peer = start_mock_remote_peer_with_followup_gate(true).await;
    let (db, acp, session) = setup_remote_session(peer.base_url.clone()).await;

    // Establish the live remote session so the next prompt uses the follow-up path.
    service::send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "Initial remote prompt".to_string(),
        None,
    )
    .await
    .unwrap();

    let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink: Arc<dyn EventSink> = Arc::new(RecordingEventSink {
        events: Arc::clone(&events),
    });

    let db_bg = db.clone();
    let acp_bg = Arc::clone(&acp);
    let session_id = session.id.clone();
    let sink_bg = Arc::clone(&sink);
    let send_handle = tokio::spawn(async move {
        service::send_prompt(
            Some(sink_bg),
            &db_bg,
            &acp_bg,
            session_id,
            "Run the follow-up tests".to_string(),
            None,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(5), peer.followup_started.notified())
        .await
        .expect("mock remote peer should receive the follow-up prompt");
    assert!(
        acp.active_turns.lock().unwrap().contains_key(&session.id),
        "remote-bound turn should be registered in active_turns while gated"
    );

    let sessions_payloads = |events: &Mutex<Vec<(String, Value)>>| -> Vec<Value> {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|(event, _)| event == helix_core::app_control::APP_CONTROL_CHANGED_EVENT)
            .filter(|(_, payload)| payload["scope"] == "sessions")
            .map(|(_, payload)| payload.clone())
            .collect()
    };

    let start_payloads = sessions_payloads(&events);
    assert_eq!(
        start_payloads,
        vec![json!({ "scope": "sessions" })],
        "expected one sessions app-control-changed event when the remote turn starts"
    );

    peer.followup_release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), send_handle)
        .await
        .expect("remote-bound turn should finish after releasing the gate")
        .expect("send_prompt task should not panic")
        .expect("send_prompt should succeed");

    assert!(
        !acp.active_turns.lock().unwrap().contains_key(&session.id),
        "remote-bound turn should be removed from active_turns after completion"
    );
    let finish_payloads = sessions_payloads(&events);
    assert_eq!(
        finish_payloads,
        vec![
            json!({ "scope": "sessions" }),
            json!({ "scope": "sessions" })
        ],
        "expected start and finish sessions app-control-changed events"
    );
}

#[tokio::test]
async fn remote_classified_failure_records_remote_worker_skip_reason() {
    let peer = start_mock_remote_peer_with_initial_text(
        "⚠ Your AI credits balance is too low to continue.",
    )
    .await;
    let (db, acp, session) = setup_remote_session(peer.base_url.clone()).await;

    let mut ui = UiSettings {
        auto_fallback_enabled: true,
        ..UiSettings::default()
    };
    ui.agent_fallback_models.insert(
        "remote-agent-linux".to_string(),
        vec![FallbackTarget::new(
            "remote-agent-linux".to_string(),
            "remote-fallback".to_string(),
        )],
    );
    save_ui_settings(&db, ui, None)
        .await
        .expect("save fallback settings");

    let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink: Arc<dyn EventSink> = Arc::new(RecordingEventSink {
        events: Arc::clone(&events),
    });

    // The remote turn returns Ok(false) (normal stop) while its classified
    // completion is credits_exceeded from normal end_turn assistant text.
    service::send_prompt(
        Some(sink),
        &db,
        &acp,
        session.id.clone(),
        "Check remote credits".to_string(),
        None,
    )
    .await
    .expect("remote turn should return normally");

    let updated = service::get_session(&db, session.id.clone())
        .await
        .expect("session");
    assert_eq!(
        updated.completion_state.as_deref(),
        Some("credits_exceeded")
    );
    assert_eq!(
        updated.fallback_skipped_reason.as_deref(),
        Some("remote_worker_session")
    );
    assert!(!updated.fallback_used);

    let events = events.lock().unwrap();
    assert!(
        events.iter().any(|(event, payload)| {
            event == "prompt-update"
                && payload.get("type").and_then(Value::as_str) == Some("modelFallbackSkipped")
                && payload.get("reason").and_then(Value::as_str)
                    == Some("remote_worker_session")
        }),
        "expected modelFallbackSkipped(remote_worker_session) event: {events:?}"
    );
}
