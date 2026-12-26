use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use helix_core::connectors::router::{ConnectorExecutionMode, ConnectorRouter, PromptExecutionOutcome, PromptExecutor, parse_slash_command, resolve_execution_mode};
use helix_core::connectors::telegram::{
    build_inline_keyboard, chunk_telegram_text, markdown_to_telegram_html, TelegramConnector,
    TELEGRAM_MAX_MESSAGE_LEN,
};
use helix_core::connectors::{
    add_allowed_sender, create_connector, create_message_link, create_pairing_code, get_connector,
    get_thread_binding, is_sender_allowed, list_connector_events,
    register_builtin_connectors, AddConnectorAllowedSenderInput, ConnectorRuntimeState,
    CreateMessageLinkInput, CreateMessagingConnectorInput, InboundCallbackAction, InboundHandler,
    InboundMessage, MessagingConnector, OutboundActionButton, OutboundMessage,
    MESSAGE_DIRECTION_OUTBOUND, PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{get_queued_task, list_queued_tasks, TASK_STATUS_CANCELLED};

// ---------------------------------------------------------------------------
// Mock Telegram Bot HTTP Server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedRequest {
    #[allow(dead_code)]
    method: String,
    path: String,
    body: Value,
}

#[derive(Debug, Clone)]
struct MockHttpReply {
    status: u16,
    body: Value,
}

struct MockTelegramState {
    requests: Vec<RecordedRequest>,
    get_updates_queue: VecDeque<MockHttpReply>,
    fail_html_send_once: bool,
    next_message_id: i64,
}

impl MockTelegramState {
    fn new() -> Self {
        Self {
            requests: Vec::new(),
            get_updates_queue: VecDeque::new(),
            fail_html_send_once: false,
            next_message_id: 500,
        }
    }
}

async fn start_mock_telegram_server(
    state: Arc<Mutex<MockTelegramState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock telegram server");
    let port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{}", port);

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 4096];
                let mut content_length: usize = 0;
                let mut header_end: Option<usize> = None;

                loop {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) => break,
                        Ok(n) => n,
                        Err(_) => return,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let header_str = String::from_utf8_lossy(&buf[..pos]);
                            for line in header_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        if buf.len() >= he + content_length {
                            break;
                        }
                    }
                }

                let he = match header_end {
                    Some(h) => h,
                    None => return,
                };
                let header_str = String::from_utf8_lossy(&buf[..he]);
                let first_line = header_str.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let body_bytes = &buf[he..(he + content_length).min(buf.len())];
                let body_json: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);

                let reply = {
                    let mut st = state.lock().unwrap();
                    st.requests.push(RecordedRequest {
                        method: method.clone(),
                        path: path.clone(),
                        body: body_json.clone(),
                    });

                    if path.ends_with("/getMe") {
                        MockHttpReply {
                            status: 200,
                            body: json!({
                                "ok": true,
                                "result": {
                                    "id": 999001,
                                    "is_bot": true,
                                    "first_name": "Helix Bot",
                                    "username": "helix_test_bot"
                                }
                            }),
                        }
                    } else if path.ends_with("/getUpdates") {
                        st.get_updates_queue.pop_front().unwrap_or(MockHttpReply {
                            status: 200,
                            body: json!({ "ok": true, "result": [] }),
                        })
                    } else if path.ends_with("/sendMessage") {
                        let has_parse_mode = body_json.get("parse_mode").is_some();
                        if has_parse_mode && st.fail_html_send_once {
                            st.fail_html_send_once = false;
                            MockHttpReply {
                                status: 400,
                                body: json!({
                                    "ok": false,
                                    "error_code": 400,
                                    "description": "Bad Request: can't parse entities: Unsupported start tag"
                                }),
                            }
                        } else {
                            let mid = st.next_message_id;
                            st.next_message_id += 1;
                            MockHttpReply {
                                status: 200,
                                body: json!({
                                    "ok": true,
                                    "result": { "message_id": mid }
                                }),
                            }
                        }
                    } else if path.ends_with("/editMessageText")
                        || path.ends_with("/sendChatAction")
                        || path.ends_with("/answerCallbackQuery")
                        || path.ends_with("/setMyCommands")
                    {
                        MockHttpReply {
                            status: 200,
                            body: json!({ "ok": true, "result": true }),
                        }
                    } else {
                        MockHttpReply {
                            status: 404,
                            body: json!({ "ok": false, "description": "Not found" }),
                        }
                    }
                };

                let body_str = serde_json::to_string(&reply.body).unwrap();
                let reason = match reply.status {
                    200 => "OK",
                    400 => "Bad Request",
                    409 => "Conflict",
                    _ => "Error",
                };
                let resp = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply.status,
                    reason,
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    (base_url, handle)
}

// ---------------------------------------------------------------------------
// Mock PromptExecutor for deterministic interactive turn testing
// ---------------------------------------------------------------------------

struct MockPromptExecutor {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    milestones: Vec<String>,
    delay_ms: u64,
    result: Result<String, String>,
}

#[async_trait]
impl PromptExecutor for MockPromptExecutor {
    async fn execute_prompt(
        &self,
        _db: &Db,
        _acp_manager: &Arc<AcpSessionManager>,
        _sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        _attachments: Option<Vec<helix_core::service::PromptAttachment>>,
        milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        self.calls
            .lock()
            .unwrap()
            .push((session_id.to_string(), prompt.to_string()));
        for m in &self.milestones {
            let _ = milestone_tx.send(m.clone());
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        if self.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(self.delay_ms)).await;
        }
        match &self.result {
            Ok(text) => Ok(PromptExecutionOutcome {
                response_text: text.clone(),
                message_id: None,
            }),
            Err(err) => Err(err.clone()),
        }
    }
}

async fn setup_connector_with_mock_telegram(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    api_base_url: &str,
    default_project_id: Option<String>,
    extra_config: Value,
) -> (String, Arc<dyn MessagingConnector>) {
    let secret_name = format!("TG_BOT_TOKEN_{}", uuid::Uuid::new_v4());
    let secret = acp_manager
        .secret_store
        .create_secret(db, &secret_name, "123456:TEST_TOKEN", "Test bot token")
        .await
        .expect("create bot token secret");

    let mut cfg = extra_config.as_object().cloned().unwrap_or_default();
    cfg.insert("apiBaseUrl".to_string(), json!(api_base_url));
    cfg.insert("pollTimeoutSecs".to_string(), json!(0));
    cfg.insert("retryBaseMs".to_string(), json!(25));
    cfg.insert("retryMaxMs".to_string(), json!(100));

    let record = create_connector(
        db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Test Telegram Bot".to_string(),
            enabled: true,
            token_secret_id: Some(secret.id),
            default_project_id,
            default_agent_connection_id: None,
            permission_policy: "interactive".to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: Value::Object(cfg).to_string(),
        },
    )
    .await
    .expect("create connector");

    let ctx = helix_core::connectors::ConnectorContext {
        db: db.clone(),
        secret_store: acp_manager.secret_store.clone(),
        record: record.clone(),
        bot_token: Some(zeroize::Zeroizing::new("123456:TEST_TOKEN".to_string())),
        event_sink: None,
        inbound_handler: acp_manager.connector_manager.get_inbound_handler().await,
        status_reporter: None,
    };
    let adapter = TelegramConnector::new(ctx).expect("build TelegramConnector");
    (record.id, Arc::new(adapter))
}

fn make_inbound(
    connector_id: &str,
    chat_id: &str,
    thread_id: Option<&str>,
    msg_id: &str,
    sender_id: &str,
    text: &str,
    reply_to: Option<&str>,
) -> InboundMessage {
    InboundMessage {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: chat_id.to_string(),
        external_thread_id: thread_id.map(str::to_string),
        external_message_id: msg_id.to_string(),
        sender_id: sender_id.to_string(),
        sender_username: Some("alice".to_string()),
        sender_display_name: Some("Alice".to_string()),
        text: text.to_string(),
        reply_to_message_id: reply_to.map(str::to_string),
        attachments: vec![],
        received_at: Utc::now(),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn telegram_formatting_chunking_and_inline_keyboard_helpers() {
    let html = markdown_to_telegram_html(
        "Hello **world** & <friends>! Run `cargo test` or check [Helix](https://example.com).\n```rust\nlet x = 1 < 2;\n```",
    );
    assert!(html.contains("<b>world</b>"));
    assert!(html.contains("&amp; &lt;friends&gt;"));
    assert!(html.contains("<code>cargo test</code>"));
    assert!(html.contains("<a href=\"https://example.com\">Helix</a>"));
    assert!(html.contains("<pre><code>let x = 1 &lt; 2;\n</code></pre>"));

    // 4096-char chunking with multi-byte unicode
    let long_msg = format!(
        "{}\n\n{}\n\n{}",
        "a".repeat(3000),
        "🚀".repeat(2000),
        "b".repeat(3000)
    );
    let chunks = chunk_telegram_text(&long_msg, TELEGRAM_MAX_MESSAGE_LEN);
    assert!(chunks.len() >= 2);
    for c in &chunks {
        assert!(c.chars().count() <= TELEGRAM_MAX_MESSAGE_LEN);
    }

    // Inline keyboard clamps callback_data to 64 bytes
    let long_cb = "x".repeat(90);
    let kb = build_inline_keyboard(&[vec![OutboundActionButton {
        label: "Approve".to_string(),
        callback_data: long_cb,
    }]]);
    let cb_val = kb["inline_keyboard"][0][0]["callback_data"]
        .as_str()
        .unwrap();
    assert!(cb_val.len() <= 64);

    // Slash command parser strips @botname suffix
    assert_eq!(
        parse_slash_command("/pair@helix_test_bot HLX-ABC123"),
        Some(("pair", "HLX-ABC123"))
    );
    assert_eq!(
        parse_slash_command("/TASK myproj fix login"),
        Some(("task", "myproj fix login"))
    );
    assert_eq!(parse_slash_command("plain message"), None);
}

#[tokio::test]
async fn telegram_adapter_get_me_chunking_html_fallback_polling_persistence_and_409_conflict() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    register_builtin_connectors(db.clone(), &acp_manager, None).await;

    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let secret = acp_manager
        .secret_store
        .create_secret(&db, "TG_TOKEN_POLL", "999:SECRET", "Test poll token")
        .await
        .expect("secret");

    let record = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Polling Bot".to_string(),
            enabled: true,
            token_secret_id: Some(secret.id),
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: "interactive".to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: json!({
                "apiBaseUrl": base_url,
                "pollTimeoutSecs": 0,
                "retryBaseMs": 20,
                "retryMaxMs": 80
            })
            .to_string(),
        },
    )
    .await
    .expect("create connector");

    // 1. getMe validation via ConnectorManager::test_connector
    let test_res = acp_manager
        .connector_manager
        .test_connector(&db, acp_manager.secret_store.clone(), &record.id, None)
        .await
        .expect("test_connector");
    assert!(test_res.ok);
    assert_eq!(test_res.bot_username.as_deref(), Some("helix_test_bot"));
    assert_eq!(test_res.message, "Connected as @helix_test_bot");

    // Queue: first getUpdates returns 409 Conflict, second returns an update with update_id=42
    {
        let mut st = state.lock().unwrap();
        st.get_updates_queue.push_back(MockHttpReply {
            status: 409,
            body: json!({
                "ok": false,
                "error_code": 409,
                "description": "Conflict: terminated by other getUpdates request"
            }),
        });
        st.get_updates_queue.push_back(MockHttpReply {
            status: 200,
            body: json!({
                "ok": true,
                "result": [{
                    "update_id": 42,
                    "message": {
                        "message_id": 10,
                        "chat": { "id": 777 },
                        "from": { "id": 1001, "first_name": "Bob", "username": "bob" },
                        "date": 1735000000,
                        "text": "hello before pairing"
                    }
                }]
            }),
        });
    }

    // 2. Start connector via ConnectorManager (runs getMe + setMyCommands + spawns getUpdates loop)
    let start_status = acp_manager
        .connector_manager
        .start_connector(&db, acp_manager.secret_store.clone(), &record.id, None)
        .await
        .expect("start_connector");
    assert_eq!(start_status.state, ConnectorRuntimeState::Connected);

    // Verify setMyCommands was posted to Telegram with the new slash commands
    {
        let st = state.lock().unwrap();
        let set_cmd_req = st
            .requests
            .iter()
            .find(|r| r.path.ends_with("/setMyCommands"))
            .expect("expected TelegramConnector::start to call setMyCommands");
        let names: Vec<&str> = set_cmd_req.body["commands"]
            .as_array()
            .expect("commands array")
            .iter()
            .filter_map(|c| c["command"].as_str())
            .collect();
        for expected in ["model", "agent", "acp", "config", "thinking", "permissions", "mode", "project", "tasks"] {
            assert!(
                names.contains(&expected),
                "setMyCommands missing '/{}': {:?}",
                expected,
                names
            );
        }
    }

    // Wait for 409 Conflict + recovery + update 42 persistence
    let mut persisted_update_id = None;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let refreshed = get_connector(&db, &record.id).await.unwrap();
        let cfg: Value = serde_json::from_str(&refreshed.config_json).unwrap();
        if let Some(uid) = cfg.get("lastUpdateId").and_then(|v| v.as_i64()) {
            persisted_update_id = Some(uid);
            break;
        }
    }
    assert_eq!(
        persisted_update_id,
        Some(42),
        "lastUpdateId should be persisted to config_json"
    );

    // Verify 409 Conflict was audited and unpaired sender was audited
    let events = list_connector_events(&db, &record.id, Some(50))
        .await
        .unwrap();
    assert!(
        events.iter().any(|e| e.event_type == "conflict" && e.level == "warn"),
        "409 conflict should be recorded as a warn event"
    );
    assert!(
        events
            .iter()
            .any(|e| e.event_type == "unauthorized_sender" && e.level == "warn"),
        "unpaired inbound message should be rejected and audited"
    );

    // Verify subsequent getUpdates call sent offset=43
    tokio::time::sleep(Duration::from_millis(40)).await;
    {
        let st = state.lock().unwrap();
        let offsets: Vec<i64> = st
            .requests
            .iter()
            .filter(|r| r.path.ends_with("/getUpdates"))
            .filter_map(|r| r.body.get("offset").and_then(|v| v.as_i64()))
            .collect();
        assert!(
            offsets.contains(&43),
            "subsequent poll should pass offset=43, got {:?}",
            offsets
        );
    }

    // 3. Test HTML parse_mode fallback + 4096-char chunking + inline keyboard on active adapter
    let active = acp_manager
        .connector_manager
        .get_active_connector(&record.id)
        .await
        .expect("active connector");

    {
        let mut st = state.lock().unwrap();
        st.fail_html_send_once = true;
    }
    let big_text = format!("{}\n{}", "word ".repeat(900), "tail ".repeat(200));
    let send_res = active
        .send_message(OutboundMessage {
            external_chat_id: "777".to_string(),
            external_thread_id: Some("55".to_string()),
            reply_to_message_id: Some("10".to_string()),
            text: big_text,
            parse_mode: Some("HTML".to_string()),
            buttons: vec![vec![OutboundActionButton {
                label: "Stop".to_string(),
                callback_data: "cancel:abc".to_string(),
            }]],
        })
        .await
        .expect("send_message with fallback & chunking");
    assert!(!send_res.external_message_id.is_empty());

    {
        let st = state.lock().unwrap();
        let send_reqs: Vec<&RecordedRequest> = st
            .requests
            .iter()
            .filter(|r| r.path.ends_with("/sendMessage") && r.body.get("message_thread_id") == Some(&json!(55)))
            .collect();
        // First chunk failed HTML and retried without parse_mode, then second chunk sent with keyboard
        assert!(send_reqs.len() >= 3, "expected retry + chunked sends, got {}", send_reqs.len());
        assert!(send_reqs[0].body.get("parse_mode").is_some());
        assert!(send_reqs[1].body.get("parse_mode").is_none(), "fallback retry must omit parse_mode");
        let last = send_reqs.last().unwrap();
        assert!(
            last.body.get("reply_markup").and_then(|m| m.get("inline_keyboard")).is_some(),
            "last chunk must carry inline keyboard"
        );
    }

    // Clean stop
    let stopped = acp_manager
        .connector_manager
        .stop_connector(&db, &record.id, None)
        .await
        .expect("stop_connector");
    assert_eq!(stopped.state, ConnectorRuntimeState::Stopped);
    server_handle.abort();
}

#[tokio::test]
async fn router_pairing_gate_slash_commands_reply_linking_and_forum_topics() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let project_a = service::create_project(
        &db,
        "Alpha".to_string(),
        "".to_string(),
        "/tmp/alpha".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project A");
    let _project_b = service::create_project(
        &db,
        "Beta".to_string(),
        "".to_string(),
        "/tmp/beta".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project B");

    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(MockPromptExecutor {
        calls: Arc::clone(&calls),
        milestones: vec![],
        delay_ms: 0,
        result: Ok("Mocked assistant reply".to_string()),
    });
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(executor)
            .with_timings(50, 50),
    );
    acp_manager
        .connector_manager
        .set_inbound_handler(router.clone())
        .await;

    let (connector_id, connector) = setup_connector_with_mock_telegram(
        &db,
        &acp_manager,
        &base_url,
        Some(project_a.id.clone()),
        json!({ "mode": "direct" }),
    )
    .await;

    // 1. Unpaired sender blocked on /projects
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&connector_id, "100", None, "1", "user-42", "/projects", None),
        )
        .await
        .unwrap();
    assert!(!is_sender_allowed(&db, &connector_id, "user-42").await.unwrap());

    // 2. Unpaired sender pairs via /pair <code>
    let pairing = create_pairing_code(&db, &connector_id, Some(300))
        .await
        .expect("pairing code");
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(
                &connector_id,
                "100",
                None,
                "2",
                "user-42",
                &format!("/pair@helix_test_bot {}", pairing.code),
                None,
            ),
        )
        .await
        .unwrap();
    assert!(is_sender_allowed(&db, &connector_id, "user-42").await.unwrap());

    // 3. /help, /projects, /new, /sessions, /status
    for (idx, cmd) in ["/help", "/projects", "/new Beta", "/sessions", "/status"]
        .iter()
        .enumerate()
    {
        router
            .handle_message(
                Arc::clone(&connector),
                make_inbound(
                    &connector_id,
                    "100",
                    None,
                    &(10 + idx).to_string(),
                    "user-42",
                    cmd,
                    None,
                ),
            )
            .await
            .unwrap();
    }

    let binding_after_new = get_thread_binding(&db, &connector_id, "100", None)
        .await
        .unwrap()
        .expect("binding created by /new");
    let session_1 = binding_after_new.session_id.clone();

    // 4. Create a second session via /new Alpha and switch back to session_1 with /switch <prefix>
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&connector_id, "100", None, "20", "user-42", "/new Alpha", None),
        )
        .await
        .unwrap();
    let session_2 = get_thread_binding(&db, &connector_id, "100", None)
        .await
        .unwrap()
        .unwrap()
        .session_id;
    assert_ne!(session_1, session_2);

    let prefix = &session_1[..8];
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(
                &connector_id,
                "100",
                None,
                "21",
                "user-42",
                &format!("/switch {}", prefix),
                None,
            ),
        )
        .await
        .unwrap();
    let switched = get_thread_binding(&db, &connector_id, "100", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(switched.session_id, session_1);

    // 5. Reply-to-message linking overrides current thread binding!
    // Link external message "777" to session_2, even though chat is currently bound to session_1.
    create_message_link(
        &db,
        CreateMessageLinkInput {
            connector_id: connector_id.clone(),
            session_id: Some(session_2.clone()),
            message_id: None,
            external_chat_id: "100".to_string(),
            external_message_id: "777".to_string(),
            direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
        },
    )
    .await
    .unwrap();

    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(
                &connector_id,
                "100",
                None,
                "22",
                "user-42",
                "follow up on session 2",
                Some("777"),
            ),
        )
        .await
        .unwrap();
    {
        let recorded = calls.lock().unwrap();
        assert_eq!(recorded.last().unwrap().0, session_2);
        assert_eq!(recorded.last().unwrap().1, "follow up on session 2");
    }

    // 6. Forum Topic routing: Topic 101 and Topic 202 in same chat get separate sessions
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&connector_id, "200", Some("101"), "30", "user-42", "topic 101 msg", None),
        )
        .await
        .unwrap();
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&connector_id, "200", Some("202"), "31", "user-42", "topic 202 msg", None),
        )
        .await
        .unwrap();
    let topic_101 = get_thread_binding(&db, &connector_id, "200", Some("101"))
        .await
        .unwrap()
        .expect("topic 101 binding");
    let topic_202 = get_thread_binding(&db, &connector_id, "200", Some("202"))
        .await
        .unwrap()
        .expect("topic 202 binding");
    assert_ne!(topic_101.session_id, topic_202.session_id);

    // 7. /task [project] <prompt> + /cancel <id> + callback_query cancel
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(
                &connector_id,
                "100",
                None,
                "40",
                "user-42",
                "/task Alpha refactor parser",
                None,
            ),
        )
        .await
        .unwrap();
    let tasks = list_queued_tasks(&db, &project_a.id).await.unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].prompt, "refactor parser");
    assert!(tasks[0].use_worktree);
    assert_eq!(tasks[0].origin_connector_id.as_deref(), Some(connector_id.as_str()));
    assert_eq!(tasks[0].origin_platform.as_deref(), Some(PLATFORM_TELEGRAM));

    // Cancel via callback_query button
    router
        .handle_callback(
            Arc::clone(&connector),
            InboundCallbackAction {
                connector_id: connector_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-1".to_string(),
                external_chat_id: "100".to_string(),
                external_message_id: Some("505".to_string()),
                sender_id: "user-42".to_string(),
                data: format!("cancel:{}", tasks[0].id),
            },
        )
        .await
        .unwrap();
    let updated_task = get_queued_task(&db, &tasks[0].id).await.unwrap();
    assert_eq!(updated_task.status, TASK_STATUS_CANCELLED);

    // Verify answerCallbackQuery and editMessageText were called
    {
        let st = state.lock().unwrap();
        assert!(st.requests.iter().any(|r| r.path.ends_with("/answerCallbackQuery")));
        assert!(st.requests.iter().any(|r| r.path.ends_with("/editMessageText")));
    }

    server_handle.abort();
}

#[tokio::test]
async fn execution_modes_dispatcher_direct_task_and_turn_ack_typing_milestones_summary() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let project = service::create_project(
        &db,
        "Core".to_string(),
        "".to_string(),
        "/tmp/core".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project");

    // 1. Dispatcher Mode (no default_project_id) with milestones + typing indicator
    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(MockPromptExecutor {
        calls: Arc::clone(&calls),
        milestones: vec![
            "Running tool: read_file".to_string(),
            "Running tool: grep".to_string(),
            "Running tool: cargo test".to_string(),
            "Running tool: finish".to_string(),
        ],
        delay_ms: 40,
        result: Ok("All **done**! See `main.rs`.".to_string()),
    });
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(executor)
            .with_timings(30, 80),
    );

    let (disp_conn_id, disp_connector) =
        setup_connector_with_mock_telegram(&db, &acp_manager, &base_url, None, json!({})).await;
    let disp_rec = get_connector(&db, &disp_conn_id).await.unwrap();
    assert_eq!(
        resolve_execution_mode(&disp_rec, None),
        ConnectorExecutionMode::Captain { project_id: None }
    );

    add_allowed_sender(
        &db,
        &disp_conn_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("u1".to_string()),
            display_name: None,
            role: "user".to_string(),
        },
    )
    .await
    .unwrap();

    router
        .handle_message(
            Arc::clone(&disp_connector),
            make_inbound(&disp_conn_id, "300", None, "1", "u1", "Check my workspace", None),
        )
        .await
        .unwrap();

    let binding = get_thread_binding(&db, &disp_conn_id, "300", None)
        .await
        .unwrap()
        .expect("captain binding");
    assert_eq!(binding.binding_kind, "captain");
    assert!(
        helix_core::captain::is_captain_session(&db, &binding.session_id).await,
        "Captain session must be flagged so AppControl workspace/task tools auto-enable"
    );
    let session = service::get_session(&db, binding.session_id.clone())
        .await
        .unwrap();
    assert!(session.project_id.is_none(), "Dispatcher session is standalone");
    assert_eq!(session.origin_connector_id.as_deref(), Some(disp_conn_id.as_str()));
    assert_eq!(session.origin_platform.as_deref(), Some(PLATFORM_TELEGRAM));

    // Verify quiet high-signal Captain UX: typing indicator (sendChatAction) while working,
    // NO "Working on it" placeholder or noisy milestone edits, and clean final summary.
    {
        let st = state.lock().unwrap();
        let sends: Vec<&RecordedRequest> = st
            .requests
            .iter()
            .filter(|r| r.path.ends_with("/sendMessage"))
            .collect();
        let typings: Vec<&RecordedRequest> = st
            .requests
            .iter()
            .filter(|r| r.path.ends_with("/sendChatAction"))
            .collect();
        let edits: Vec<&RecordedRequest> = st
            .requests
            .iter()
            .filter(|r| r.path.ends_with("/editMessageText"))
            .collect();

        assert_eq!(sends.len(), 1, "quiet Captain turn sends only the final summary");
        assert!(!typings.is_empty(), "typing indicator must be sent during turn");
        assert_eq!(typings[0].body["action"], "typing");
        assert!(
            edits.is_empty(),
            "Captain sessions must suppress noisy milestone edits, got {}",
            edits.len()
        );
        let final_text = sends[0].body["text"].as_str().unwrap();
        assert!(!final_text.contains("Working on it"));
        assert!(final_text.contains("<b>done</b>"));
        assert!(final_text.contains("<code>main.rs</code>"));
    }

    // 2. Direct Project Binding Mode (Task Queue with worktree)
    let (task_conn_id, task_connector) = setup_connector_with_mock_telegram(
        &db,
        &acp_manager,
        &base_url,
        Some(project.id.clone()),
        json!({ "executionMode": "direct_task", "useWorktree": true }),
    )
    .await;
    let task_rec = get_connector(&db, &task_conn_id).await.unwrap();
    assert_eq!(
        resolve_execution_mode(&task_rec, None),
        ConnectorExecutionMode::DirectTaskQueue {
            project_id: project.id.clone(),
            use_worktree: true
        }
    );
    add_allowed_sender(
        &db,
        &task_conn_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: None,
            display_name: None,
            role: "user".to_string(),
        },
    )
    .await
    .unwrap();

    router
        .handle_message(
            Arc::clone(&task_connector),
            make_inbound(&task_conn_id, "400", None, "2", "u1", "Add unit tests for auth", None),
        )
        .await
        .unwrap();

    let queued = list_queued_tasks(&db, &project.id).await.unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].prompt, "Add unit tests for auth");
    assert!(queued[0].use_worktree);
    assert_eq!(queued[0].origin_connector_id.as_deref(), Some(task_conn_id.as_str()));

    // 3. Error summary handling
    let err_executor = Arc::new(MockPromptExecutor {
        calls: Arc::new(Mutex::new(Vec::new())),
        milestones: vec![],
        delay_ms: 0,
        result: Err("ACP agent process exited unexpectedly".to_string()),
    });
    let err_router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(err_executor)
            .with_timings(50, 50),
    );
    err_router
        .handle_message(
            Arc::clone(&disp_connector),
            make_inbound(&disp_conn_id, "300", None, "3", "u1", "trigger error", None),
        )
        .await
        .unwrap();

    let events = list_connector_events(&db, &disp_conn_id, Some(20))
        .await
        .unwrap();
    assert!(events.iter().any(|e| e.event_type == "turn_failed" && e.level == "error"));

    server_handle.abort();
}

struct RetainingMilestoneExecutor {
    retained_senders: Arc<Mutex<Vec<tokio::sync::mpsc::UnboundedSender<String>>>>,
}

#[async_trait]
impl PromptExecutor for RetainingMilestoneExecutor {
    async fn execute_prompt(
        &self,
        _db: &Db,
        _acp_manager: &Arc<AcpSessionManager>,
        _sink: Option<Arc<dyn EventSink>>,
        _session_id: &str,
        _prompt: &str,
        _attachments: Option<Vec<helix_core::service::PromptAttachment>>,
        milestone_tx: tokio::sync::mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        let _ = milestone_tx.send("Running tool: app_list_projects".to_string());
        // Simulate AcpSessionManager keeping the forwarding EventSink alive across turns.
        self.retained_senders.lock().unwrap().push(milestone_tx);
        Ok(PromptExecutionOutcome {
            response_text: "You have **8 projects** configured.".to_string(),
            message_id: Some("assistant-msg-retained".to_string()),
        })
    }
}

#[tokio::test]
async fn router_completes_turn_even_when_executor_retains_milestone_sender() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let project = service::create_project(
        &db,
        "DirectMilestoneProj".to_string(),
        "desc".to_string(),
        "/tmp/direct-milestone".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project");

    let (conn_id, connector) = setup_connector_with_mock_telegram(
        &db,
        &acp_manager,
        &base_url,
        Some(project.id),
        json!({ "mode": "direct" }),
    )
    .await;

    add_allowed_sender(
        &db,
        &conn_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("alice".to_string()),
            display_name: Some("Alice".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();

    let retained = Arc::new(Mutex::new(Vec::new()));
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(Arc::new(RetainingMilestoneExecutor {
                retained_senders: Arc::clone(&retained),
            }))
            .with_timings(50, 50),
    );

    // Must complete promptly without deadlocking on milestone_handle.await even though
    // `retained` still holds a clone of `milestone_tx`.
    tokio::time::timeout(
        Duration::from_secs(3),
        router.handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "500", None, "10", "u1", "list projects", None),
        ),
    )
    .await
    .expect("interactive turn must not deadlock when milestone_tx is retained")
    .unwrap();

    assert_eq!(retained.lock().unwrap().len(), 1);
    let st = state.lock().unwrap();
    let edits: Vec<&RecordedRequest> = st
        .requests
        .iter()
        .filter(|r| r.path.ends_with("/editMessageText"))
        .collect();
    assert!(!edits.is_empty());
    let final_text = edits.last().unwrap().body["text"].as_str().unwrap();
    assert!(final_text.contains("<b>8 projects</b>"));

    let events = list_connector_events(&db, &conn_id, Some(10)).await.unwrap();
    assert!(events.iter().any(|e| e.event_type == "turn_completed"));

    server_handle.abort();
}

#[tokio::test]
async fn connector_default_config_options_resolve_for_sessions_and_queued_tasks() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let project = service::create_project(
        &db,
        "ModelProj".to_string(),
        "".to_string(),
        "/tmp/modelproj".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project");

    let (conn_id, connector) = setup_connector_with_mock_telegram(
        &db,
        &acp_manager,
        &base_url,
        Some(project.id.clone()),
        json!({
            "mode": "direct",
            "executionMode": "direct_task",
            "defaultConfigOptions": {
                "model": "claude-opus-4-1",
                "thought_level": "high"
            }
        }),
    )
    .await;

    let parsed = helix_core::connectors::parse_connector_default_config_options(
        &get_connector(&db, &conn_id).await.unwrap().config_json,
    );
    assert_eq!(parsed.get("model").map(String::as_str), Some("claude-opus-4-1"));
    assert_eq!(parsed.get("thought_level").map(String::as_str), Some("high"));

    let session = service::create_session(&db, Some(project.id.clone()), "TG Session".into(), None)
        .await
        .unwrap();
    helix_core::connectors::set_session_origin(&db, &session.id, &conn_id, PLATFORM_TELEGRAM)
        .await
        .unwrap();
    let session_opts = helix_core::connectors::get_connector_default_config_options_for_session(
        &db,
        &session.id,
    )
    .await;
    assert_eq!(
        session_opts.get("model").map(String::as_str),
        Some("claude-opus-4-1")
    );

    add_allowed_sender(
        &db,
        &conn_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: None,
            display_name: None,
            role: "user".to_string(),
        },
    )
    .await
    .unwrap();

    let router = Arc::new(ConnectorRouter::new(
        db.clone(),
        Arc::downgrade(&acp_manager),
        None,
    ));
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "700", None, "20", "u1", "Run model check", None),
        )
        .await
        .unwrap();

    let queued = list_queued_tasks(&db, &project.id).await.unwrap();
    assert_eq!(queued.len(), 1);
    let task_cfg: serde_json::Value =
        serde_json::from_str(&queued[0].config_options_json).unwrap();
    assert_eq!(task_cfg["model"], "claude-opus-4-1");
    assert_eq!(task_cfg["thought_level"], "high");

    server_handle.abort();
}

#[tokio::test]
async fn slash_clear_and_new_preserve_dispatcher_and_project_context() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = Arc::new(Mutex::new(MockTelegramState::new()));
    let (base_url, server_handle) = start_mock_telegram_server(Arc::clone(&state)).await;

    let project = service::create_project(
        &db,
        "Alpha".to_string(),
        "".to_string(),
        "/tmp/alpha".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project");

    let (conn_id, connector) = setup_connector_with_mock_telegram(
        &db,
        &acp_manager,
        &base_url,
        None,
        json!({ "mode": "dispatcher" }),
    )
    .await;

    add_allowed_sender(
        &db,
        &conn_id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("alice".to_string()),
            display_name: Some("Alice".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();

    let router = Arc::new(ConnectorRouter::new(
        db.clone(),
        Arc::downgrade(&acp_manager),
        None,
    ));

    // 1. `/new` in Dispatcher mode creates a fresh Dispatcher session
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "800", None, "1", "u1", "/new", None),
        )
        .await
        .unwrap();
    let b1 = get_thread_binding(&db, &conn_id, "800", None)
        .await
        .unwrap()
        .expect("captain binding after /new");
    assert_eq!(b1.binding_kind, helix_core::connectors::BINDING_KIND_CAPTAIN);
    assert!(helix_core::captain::is_captain_session(&db, &b1.session_id).await);

    // 2. `/clear` while bound to Dispatcher resets context IN-PLACE (same session, clears acp_session_id, inserts divider)
    sqlx::query("UPDATE sessions SET acp_session_id = 'acp-old-123' WHERE id = ?")
        .bind(&b1.session_id)
        .execute(&db)
        .await
        .unwrap();

    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "800", None, "2", "u1", "/clear", None),
        )
        .await
        .unwrap();
    let b2 = get_thread_binding(&db, &conn_id, "800", None)
        .await
        .unwrap()
        .expect("captain binding after /clear");
    assert_eq!(b2.session_id, b1.session_id, "/clear keeps the same session bound");
    assert_eq!(b2.binding_kind, helix_core::connectors::BINDING_KIND_CAPTAIN);
    assert!(helix_core::captain::is_captain_session(&db, &b2.session_id).await);

    let s2: helix_core::models::Session =
        sqlx::query_as("SELECT * FROM sessions WHERE id = ?")
            .bind(&b2.session_id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(
        s2.acp_session_id.is_none(),
        "/clear must reset acp_session_id so next turn starts fresh AI context"
    );
    let divider_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages WHERE session_id = ? AND role = 'context_reset'",
    )
    .bind(&b2.session_id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(divider_count, 1, "/clear must insert a context_reset divider message");

    // 3. `/new Alpha` creates a separate project session, and `/clear` resets it in-place too
    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "800", None, "3", "u1", "/new Alpha", None),
        )
        .await
        .unwrap();
    let b3 = get_thread_binding(&db, &conn_id, "800", None)
        .await
        .unwrap()
        .expect("project captain binding after /new Alpha");
    assert_ne!(b3.session_id, b2.session_id);
    assert_eq!(b3.binding_kind, helix_core::connectors::BINDING_KIND_CAPTAIN);

    router
        .handle_message(
            Arc::clone(&connector),
            make_inbound(&conn_id, "800", None, "4", "u1", "/clear", None),
        )
        .await
        .unwrap();
    let b4 = get_thread_binding(&db, &conn_id, "800", None)
        .await
        .unwrap()
        .expect("project captain binding after /clear");
    assert_eq!(b4.session_id, b3.session_id, "/clear keeps the same project session bound");
    assert_eq!(b4.binding_kind, helix_core::connectors::BINDING_KIND_CAPTAIN);
    let s4: helix_core::models::Session =
        sqlx::query_as("SELECT * FROM sessions WHERE id = ?")
            .bind(&b4.session_id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(s4.project_id.as_deref(), Some(project.id.as_str()));

    server_handle.abort();
}
