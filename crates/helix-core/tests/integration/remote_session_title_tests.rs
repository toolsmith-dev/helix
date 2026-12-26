use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::SinkExt;
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::REMOTE_SYNC_MODE_EXISTING_PATH;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker::peer::RemoteWorkerEventSink;
use helix_core::worker::{CreateSessionWorkerOptions, RemoteTaskSpec};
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
    fn session_updated_titles(&self, session_id: &str) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, payload)| {
                ev == "session-updated"
                    && payload.get("id").and_then(|v| v.as_str()) == Some(session_id)
            })
            .filter_map(|(_, payload)| {
                payload
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(String::from)
            })
            .collect()
    }

    fn events_snapshot(&self) -> Vec<(String, Value)> {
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

#[derive(Clone)]
struct MockTitlePeerConfig {
    /// Optional ACP title emitted via `worker:session_info` during initial turn.
    initial_session_info_title: Option<String>,
    /// Optional ACP title emitted via `prompt-update` (`sessionInfo`) during follow-up turn.
    followup_session_info_title: Option<String>,
    /// Response to `POST /api/rpc/generate_session_title`: `Some(title)` -> 200 OK, `None` -> 404 Not Found.
    generated_title: Option<String>,
    /// Optional delay before emitting `worker:finished` (lets tests simulate manual rename mid-turn).
    finish_delay_ms: u64,
    /// Optional callback run right before emitting `worker:session_info` / `worker:finished`.
    on_task_started: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Optional error message emitted on `worker:finished` (`status: "failed"`).
    finish_error: Option<String>,
}

impl Default for MockTitlePeerConfig {
    fn default() -> Self {
        Self {
            initial_session_info_title: None,
            followup_session_info_title: None,
            generated_title: Some("Linux Build Pipeline Fix".to_string()),
            finish_delay_ms: 30,
            on_task_started: None,
            finish_error: None,
        }
    }
}

struct MockTitlePeerHandle {
    base_url: String,
    generate_title_calls: Arc<Mutex<Vec<Value>>>,
}

async fn start_mock_title_peer_server(cfg: MockTitlePeerConfig) -> MockTitlePeerHandle {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let (ws_tx, _) = broadcast::channel::<String>(64);
    let generate_title_calls = Arc::new(Mutex::new(Vec::<Value>::new()));
    let generate_title_calls_srv = generate_title_calls.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let cfg = cfg.clone();
            let ws_tx = ws_tx.clone();
            let gen_calls = generate_title_calls_srv.clone();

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
                        "environmentId": "env-linux-title-test",
                    })
                    .to_string();
                    let _ = stream.write_all(&write_json("200 OK", body)).await;
                } else if req_line.starts_with("POST /api/auth/ws-ticket") {
                    let body = json!({ "ticket": "hwt_mock_ticket" }).to_string();
                    let _ = stream.write_all(&write_json("200 OK", body)).await;
                } else if req_line.starts_with("POST /api/worker/tasks/")
                    && req_line.contains("/cancel")
                {
                    let _ = stream
                        .write_all(&write_json("200 OK", json!({ "ok": true }).to_string()))
                        .await;
                } else if req_line.starts_with("POST /api/worker/tasks") {
                    let spec: RemoteTaskSpec = serde_json::from_slice(body_bytes).unwrap();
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
                    let cfg_bg = cfg.clone();
                    tokio::spawn(async move {
                        if let Some(cb) = &cfg_bg.on_task_started {
                            cb();
                        }
                        tokio::time::sleep(Duration::from_millis(cfg_bg.finish_delay_ms)).await;
                        if let Some(ref title) = cfg_bg.initial_session_info_title {
                            let _ = ws_tx_bg.send(
                                json!({
                                    "event": "worker:session_info",
                                    "payload": {
                                        "remoteTaskId": rtid,
                                        "title": title,
                                    }
                                })
                                .to_string(),
                            );
                        }
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:chunk",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "kind": "text",
                                    "delta": "Fixed the Linux build pipeline."
                                }
                            })
                            .to_string(),
                        );
                        let (status, error_val) = match &cfg_bg.finish_error {
                            Some(err) => ("failed", json!(err)),
                            None => ("completed", Value::Null),
                        };
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "worker:finished",
                                "payload": {
                                    "remoteTaskId": rtid,
                                    "status": status,
                                    "error": error_val,
                                    "durationMs": 25,
                                    "remoteSessionId": "remote-sess-linux-1",
                                    "remoteWorkingDir": wd,
                                }
                            })
                            .to_string(),
                        );
                    });
                } else if req_line.starts_with("POST /api/rpc/get_session") {
                    let body = json!({
                        "id": "remote-sess-linux-1",
                        "title": "[Remote] New Chat",
                    })
                    .to_string();
                    let _ = stream.write_all(&write_json("200 OK", body)).await;
                } else if req_line.starts_with("POST /api/rpc/send_prompt") {
                    let req_val: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
                    let remote_sid = req_val
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("remote-sess-linux-1")
                        .to_string();
                    let ws_tx_bg = ws_tx.clone();
                    let followup_title = cfg.followup_session_info_title.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        if let Some(title) = followup_title {
                            let _ = ws_tx_bg.send(
                                json!({
                                    "event": "prompt-update",
                                    "payload": {
                                        "session_id": remote_sid,
                                        "type": "sessionInfo",
                                        "title": title,
                                    }
                                })
                                .to_string(),
                            );
                        }
                        let _ = ws_tx_bg.send(
                            json!({
                                "event": "prompt-update",
                                "payload": {
                                    "session_id": remote_sid,
                                    "type": "delta",
                                    "delta": "Follow-up response complete.",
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
                } else if req_line.starts_with("POST /api/rpc/generate_session_title") {
                    let req_val: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
                    gen_calls.lock().unwrap().push(req_val);
                    if let Some(ref title) = cfg.generated_title {
                        let body = json!({ "title": title }).to_string();
                        let _ = stream.write_all(&write_json("200 OK", body)).await;
                    } else {
                        let body = json!({ "error": "Unknown command: generate_session_title" })
                            .to_string();
                        let _ = stream
                            .write_all(&write_json("404 Not Found", body))
                            .await;
                    }
                } else {
                    let body = json!({ "error": "Not found" }).to_string();
                    let _ = stream.write_all(&write_json("404 Not Found", body)).await;
                }
            });
        }
    });

    MockTitlePeerHandle {
        base_url,
        generate_title_calls,
    }
}

async fn setup_remote_session(
    peer_url: String,
    initial_title: &str,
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
            auth_token: Some("tok-linux-title".to_string()),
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
        initial_title.to_string(),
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
async fn remote_initial_turn_sets_provisional_and_refines_via_peer_generate_session_title() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        generated_title: Some("Linux Build Pipeline Fix".to_string()),
        ..Default::default()
    })
    .await;

    let (db, acp, session) = setup_remote_session(peer.base_url, "New Chat").await;
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Investigate why the Linux CI build fails on musl target".to_string(),
        None,
    )
    .await
    .unwrap();

    // Poll briefly for the background generate_session_title RPC task to finish.
    let mut final_title = String::new();
    for _ in 0..40 {
        let s = service::get_session(&db, session.id.clone()).await.unwrap();
        final_title = s.title;
        if final_title == "Linux Build Pipeline Fix" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert_eq!(final_title, "Linux Build Pipeline Fix");

    let emitted_titles = sink.session_updated_titles(&session.id);
    assert!(
        emitted_titles.len() >= 2,
        "Expected provisional + generated session-updated events, got: {:?}",
        emitted_titles
    );
    assert_eq!(emitted_titles[0], "Investigate why the Linux CI");
    assert_eq!(
        emitted_titles.last().map(String::as_str),
        Some("Linux Build Pipeline Fix")
    );

    let calls = peer.generate_title_calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].get("agentConnectionId").and_then(|v| v.as_str()),
        Some("remote-agent-linux")
    );
    assert_eq!(
        calls[0].get("workingDir").and_then(|v| v.as_str()),
        Some("~/repos/helix")
    );
    assert!(calls[0]
        .get("assistantReply")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .contains("Fixed the Linux build pipeline."));
}

#[tokio::test]
async fn remote_initial_turn_applies_worker_session_info_and_skips_llm_rpc() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        initial_session_info_title: Some("ACP Supplied Linux Title".to_string()),
        generated_title: Some("Should Not Be Called".to_string()),
        ..Default::default()
    })
    .await;

    let (db, acp, session) = setup_remote_session(peer.base_url, "New Chat").await;
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Refactor remote worker reconnect handling".to_string(),
        None,
    )
    .await
    .unwrap();

    // Give any unexpected background task a brief moment to run if it were spawned.
    tokio::time::sleep(Duration::from_millis(80)).await;

    let updated = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(updated.title, "ACP Supplied Linux Title");

    let emitted_titles = sink.session_updated_titles(&session.id);
    assert!(emitted_titles.contains(&"ACP Supplied Linux Title".to_string()));
    assert_eq!(
        peer.generate_title_calls.lock().unwrap().len(),
        0,
        "generate_session_title should not be called when ACP session_info already supplied a title"
    );
}

#[tokio::test]
async fn remote_followup_turn_applies_session_info_on_default_titled_session() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        followup_session_info_title: Some("Followup ACP Title".to_string()),
        generated_title: Some("Should Not Be Called".to_string()),
        ..Default::default()
    })
    .await;

    let (db, acp, session) = setup_remote_session(peer.base_url, "New Chat").await;
    // Simulate a live remote session that still has the default title.
    query("UPDATE sessions SET remote_session_id = ? WHERE id = ?")
        .bind("remote-sess-linux-1")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Continue investigating the systemd service logs".to_string(),
        None,
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    let updated = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(updated.title, "Followup ACP Title");
    assert!(sink
        .session_updated_titles(&session.id)
        .contains(&"Followup ACP Title".to_string()));
    assert_eq!(peer.generate_title_calls.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn remote_turn_preserves_manual_rename_against_acp_and_llm_updates() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));

    let manual_rename_slot = Arc::new(Mutex::new(Option::<String>::None));
    let db_for_cb = db.clone();
    let slot_for_cb = manual_rename_slot.clone();

    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        initial_session_info_title: Some("ACP Auto Title".to_string()),
        generated_title: Some("LLM Auto Title".to_string()),
        finish_delay_ms: 80,
        on_task_started: Some(Arc::new(move || {
            if let Some(sid) = slot_for_cb.lock().unwrap().clone() {
                let db_inner = db_for_cb.clone();
                tokio::spawn(async move {
                    let _ = service::update_session_title(
                        &db_inner,
                        sid,
                        "My Custom Linux Chat".to_string(),
                    )
                    .await;
                });
            }
        })),
        ..Default::default()
    })
    .await;

    let node = create_worker_node(
        &db,
        &acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Remote Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer.base_url,
            auth_token: Some("tok-linux-title".to_string()),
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
        "New Chat".to_string(),
        Some("remote-agent-linux".to_string()),
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/srv/app".to_string()),
            remote_sync_mode: Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();

    *manual_rename_slot.lock().unwrap() = Some(session.id.clone());

    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Check disk usage on the build node".to_string(),
        None,
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(120)).await;

    let final_session = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(final_session.title, "My Custom Linux Chat");
    let emitted_titles = sink.session_updated_titles(&session.id);
    assert!(
        !emitted_titles.contains(&"ACP Auto Title".to_string()),
        "ACP title must not overwrite manual rename: {:?}",
        emitted_titles
    );
    assert!(
        !emitted_titles.contains(&"LLM Auto Title".to_string()),
        "LLM title must not overwrite manual rename: {:?}",
        emitted_titles
    );
}

#[tokio::test]
async fn remote_turn_on_non_default_title_does_not_auto_rename() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        initial_session_info_title: Some("ACP Auto Title".to_string()),
        generated_title: Some("LLM Auto Title".to_string()),
        ..Default::default()
    })
    .await;

    let (db, acp, session) =
        setup_remote_session(peer.base_url, "Existing Named Session").await;
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Run cargo clippy on the workspace".to_string(),
        None,
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    let final_session = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(final_session.title, "Existing Named Session");
    assert!(sink.session_updated_titles(&session.id).is_empty());
    assert_eq!(peer.generate_title_calls.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn remote_turn_with_older_peer_404_keeps_provisional_title() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        generated_title: None, // Simulates older peer returning 404 for generate_session_title
        ..Default::default()
    })
    .await;

    let (db, acp, session) = setup_remote_session(peer.base_url, "New Chat").await;
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Diagnose Docker daemon socket permissions on Ubuntu".to_string(),
        None,
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(120)).await;

    let final_session = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(final_session.title, "Diagnose Docker daemon socket permissions");
    assert_eq!(
        sink.session_updated_titles(&session.id),
        vec!["Diagnose Docker daemon socket permissions".to_string()]
    );
    assert_eq!(peer.generate_title_calls.lock().unwrap().len(), 1);
}

#[test]
fn remote_worker_event_sink_forwards_session_info_to_worker_event() {
    let inner = Arc::new(RecordingEventSink::default());
    let inner_dyn: Arc<dyn EventSink> = inner.clone();
    let sink = RemoteWorkerEventSink::new(
        inner_dyn,
        "rtask-123".to_string(),
        "local-sess-456".to_string(),
    );

    sink.emit(
        "prompt-update",
        json!({
            "session_id": "local-sess-456",
            "type": "sessionInfo",
            "title": "Linux Worker Title",
        }),
    );

    let events = inner.events_snapshot();
    let forwarded = events
        .iter()
        .find(|(ev, _)| ev == "worker:session_info")
        .map(|(_, p)| p.clone())
        .expect("expected worker:session_info event to be emitted");
    assert_eq!(
        forwarded.get("remoteTaskId").and_then(|v| v.as_str()),
        Some("rtask-123")
    );
    assert_eq!(
        forwarded.get("title").and_then(|v| v.as_str()),
        Some("Linux Worker Title")
    );
}

#[tokio::test]
async fn remote_followup_turn_does_not_clobber_already_auto_updated_title() {
    let peer = start_mock_title_peer_server(MockTitlePeerConfig {
        followup_session_info_title: Some("Followup Clobber Attempt".to_string()),
        generated_title: Some("Linux Build Pipeline Fix".to_string()),
        ..Default::default()
    })
    .await;

    // Use lowercase "New chat" to also verify case-insensitive default title handling end-to-end.
    let (db, acp, session) = setup_remote_session(peer.base_url, "New chat").await;
    let sink = Arc::new(RecordingEventSink::default());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    // Turn 1: auto-titles to provisional then refined title via peer generate_session_title RPC.
    service::send_prompt(
        Some(sink_dyn.clone()),
        &db,
        &acp,
        session.id.clone(),
        "Investigate why the Linux CI build fails on musl target".to_string(),
        None,
    )
    .await
    .unwrap();

    for _ in 0..40 {
        let s = service::get_session(&db, session.id.clone()).await.unwrap();
        if s.title == "Linux Build Pipeline Fix" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        service::get_session(&db, session.id.clone())
            .await
            .unwrap()
            .title,
        "Linux Build Pipeline Fix"
    );
    let emitted_after_turn_1 = sink.session_updated_titles(&session.id).len();
    assert_eq!(peer.generate_title_calls.lock().unwrap().len(), 1);

    // Turn 2 (follow-up on live remote session): must NOT clobber the already-updated title.
    service::send_prompt(
        Some(sink_dyn),
        &db,
        &acp,
        session.id.clone(),
        "Now add a regression test for the musl target".to_string(),
        None,
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    let final_session = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(final_session.title, "Linux Build Pipeline Fix");
    assert_eq!(
        sink.session_updated_titles(&session.id).len(),
        emitted_after_turn_1,
        "follow-up turn must not emit new session-updated title changes"
    );
    assert_eq!(
        peer.generate_title_calls.lock().unwrap().len(),
        1,
        "follow-up turn must not call generate_session_title again"
    );
}

#[tokio::test]
async fn remote_error_and_cancel_paths_skip_llm_title_generation_and_leave_clean_state() {
    // 1. Error path: remote worker fails during turn 1.
    let err_peer = start_mock_title_peer_server(MockTitlePeerConfig {
        generated_title: Some("Should Not Run On Error".to_string()),
        finish_error: Some("Remote Linux agent crashed".to_string()),
        ..Default::default()
    })
    .await;

    let (db_err, acp_err, session_err) = setup_remote_session(err_peer.base_url, "New Chat").await;
    let sink_err = Arc::new(RecordingEventSink::default());
    let res = service::send_prompt(
        Some(sink_err.clone()),
        &db_err,
        &acp_err,
        session_err.id.clone(),
        "Run failing build script on Linux".to_string(),
        None,
    )
    .await;
    assert!(res.is_err(), "expected remote worker error to propagate");

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        err_peer.generate_title_calls.lock().unwrap().len(),
        0,
        "error path must not call generate_session_title"
    );
    assert!(
        !acp_err.active_turns.lock().unwrap().contains_key(&session_err.id),
        "active_turns must be cleaned up after error"
    );
    assert!(
        !acp_err.remote_session_cancels.lock().await.contains_key(&session_err.id),
        "remote_session_cancels must be cleaned up after error"
    );
    let persisted_err = service::get_session(&db_err, session_err.id.clone()).await.unwrap();
    assert_eq!(persisted_err.title, "Run failing build script on");

    // 2. Cancel path: user cancels an in-flight turn on a default-titled remote session.
    let cancel_peer = start_mock_title_peer_server(MockTitlePeerConfig {
        generated_title: Some("Should Not Run On Cancel".to_string()),
        finish_delay_ms: 400,
        ..Default::default()
    })
    .await;

    let (db_cancel, acp_cancel, session_cancel) =
        setup_remote_session(cancel_peer.base_url, "New Chat").await;
    let sink_cancel = Arc::new(RecordingEventSink::default());

    let db_bg = db_cancel.clone();
    let acp_bg = acp_cancel.clone();
    let sid_bg = session_cancel.id.clone();
    let sink_bg: Arc<dyn EventSink> = sink_cancel.clone();
    let turn_handle = tokio::spawn(async move {
        service::send_prompt(
            Some(sink_bg),
            &db_bg,
            &acp_bg,
            sid_bg,
            "Analyze long running Linux kernel trace".to_string(),
            None,
        )
        .await
    });

    // Wait briefly until the remote cancel handle is registered, then cancel.
    for _ in 0..40 {
        if acp_cancel
            .remote_session_cancels
            .lock()
            .await
            .contains_key(&session_cancel.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    service::cancel_prompt(None, &acp_cancel, session_cancel.id.clone())
        .await
        .unwrap();

    turn_handle.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    assert_eq!(
        cancel_peer.generate_title_calls.lock().unwrap().len(),
        0,
        "cancelled turn must not call generate_session_title"
    );
    assert!(
        !acp_cancel
            .active_turns
            .lock()
            .unwrap()
            .contains_key(&session_cancel.id),
        "active_turns must be cleaned up after cancel"
    );
    assert!(
        !acp_cancel
            .remote_session_cancels
            .lock()
            .await
            .contains_key(&session_cancel.id),
        "remote_session_cancels must be cleaned up after cancel"
    );
    let persisted_cancel = service::get_session(&db_cancel, session_cancel.id.clone())
        .await
        .unwrap();
    assert_eq!(persisted_cancel.title, "Analyze long running Linux kernel");
}
