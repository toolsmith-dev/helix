use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::captain::{
    enrich_child_permission_payload, handle_captain_ask_user, handle_captain_post_message,
};
use helix_core::connectors::manager::{
    ACP_PERMISSION_REQUEST_EVENT, ACP_PERMISSION_RESOLVED_EVENT,
};
use helix_core::connectors::{
    add_allowed_sender, create_connector, upsert_thread_binding, AddConnectorAllowedSenderInput,
    CallbackTokenStore, ConnectorRouter, ConnectorTestResult, CreateMessagingConnectorInput,
    InboundCallbackAction, InboundHandler, InboundMessage, MessagingConnector,
    OutboundActionButton, OutboundMessage, OutboundSendResult, PromptExecutionOutcome,
    PromptExecutor, UpsertThreadBindingInput, BINDING_KIND_CAPTAIN, MAX_CALLBACK_DATA_BYTES,
    PERMISSION_POLICY_INTERACTIVE, PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{Message, MESSAGE_VISIBILITY_INTERNAL, SESSION_KIND_CAPTAIN};
use helix_core::service::{self, AcpSessionManager, PendingPermission, PromptAttachment};
use serde_json::{json, Map};
use tokio::sync::{mpsc, oneshot};

async fn insert_internal_message(db: &Db, session_id: &str, role: &str, content: &str) -> Message {
    let id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at)
         VALUES (?, ?, ?, ?, '[]', ?, ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(MESSAGE_VISIBILITY_INTERNAL)
    .bind(now)
    .execute(db)
    .await
    .unwrap();
    sqlx::query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .unwrap()
}

#[derive(Default)]
struct RecordedState {
    sent: Vec<OutboundMessage>,
    edited: Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)>,
    typings: Vec<(String, Option<String>)>,
    callbacks: Vec<(String, Option<String>)>,
}

#[derive(Clone)]
struct RecordingTelegram {
    connector_id: String,
    state: Arc<Mutex<RecordedState>>,
}

impl RecordingTelegram {
    fn new(connector_id: &str) -> Self {
        Self {
            connector_id: connector_id.to_string(),
            state: Arc::new(Mutex::new(RecordedState::default())),
        }
    }

    fn sent(&self) -> Vec<OutboundMessage> {
        self.state.lock().unwrap().sent.clone()
    }

    fn edited(&self) -> Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)> {
        self.state.lock().unwrap().edited.clone()
    }

    fn typings(&self) -> Vec<(String, Option<String>)> {
        self.state.lock().unwrap().typings.clone()
    }

    fn callbacks(&self) -> Vec<(String, Option<String>)> {
        self.state.lock().unwrap().callbacks.clone()
    }
}

#[async_trait]
impl MessagingConnector for RecordingTelegram {
    fn connector_id(&self) -> &str {
        &self.connector_id
    }

    fn platform(&self) -> &str {
        PLATFORM_TELEGRAM
    }

    async fn start(&self) -> Result<(), String> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: true,
            platform: PLATFORM_TELEGRAM.to_string(),
            bot_id: Some("1".to_string()),
            bot_username: Some("captain_ux_bot".to_string()),
            display_name: Some("Captain UX Bot".to_string()),
            message: "ok".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut st = self.state.lock().unwrap();
        let id = format!("tg-msg-{}", st.sent.len() + 1);
        st.sent.push(msg);
        Ok(OutboundSendResult {
            external_message_id: id,
        })
    }

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        self.state.lock().unwrap().edited.push((
            chat_id.to_string(),
            message_id.to_string(),
            text.to_string(),
            buttons,
        ));
        Ok(())
    }

    async fn send_typing(&self, chat_id: &str, thread_id: Option<&str>) -> Result<(), String> {
        self.state
            .lock()
            .unwrap()
            .typings
            .push((chat_id.to_string(), thread_id.map(str::to_string)));
        Ok(())
    }

    async fn answer_callback(
        &self,
        callback_id: &str,
        text: Option<&str>,
    ) -> Result<(), String> {
        self.state
            .lock()
            .unwrap()
            .callbacks
            .push((callback_id.to_string(), text.map(str::to_string)));
        Ok(())
    }
}

type ScriptFn = Box<
    dyn Fn(
            Db,
            Arc<AcpSessionManager>,
            String,
            String,
            mpsc::UnboundedSender<String>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<PromptExecutionOutcome, String>> + Send>,
        > + Send
        + Sync,
>;

struct ScriptedExecutor {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    script: ScriptFn,
}

#[async_trait]
impl PromptExecutor for ScriptedExecutor {
    async fn execute_prompt(
        &self,
        db: &Db,
        acp_manager: &Arc<AcpSessionManager>,
        _sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        _attachments: Option<Vec<PromptAttachment>>,
        milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        self.calls
            .lock()
            .unwrap()
            .push((session_id.to_string(), prompt.to_string()));
        (self.script)(
            db.clone(),
            Arc::clone(acp_manager),
            session_id.to_string(),
            prompt.to_string(),
            milestone_tx,
        )
        .await
    }
}

fn make_inbound(
    connector_id: &str,
    chat_id: &str,
    thread_id: Option<&str>,
    msg_id: &str,
    text: &str,
) -> InboundMessage {
    InboundMessage {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: chat_id.to_string(),
        external_thread_id: thread_id.map(str::to_string),
        external_message_id: msg_id.to_string(),
        sender_id: "u1".to_string(),
        sender_username: Some("alice".to_string()),
        sender_display_name: Some("Alice".to_string()),
        text: text.to_string(),
        reply_to_message_id: None,
        attachments: vec![],
        received_at: Utc::now(),
    }
}

async fn setup_connector_and_captain(
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
) -> (String, String, Arc<RecordingTelegram>) {
    let conn = create_connector(
        db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Captain UX Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: json!({ "mode": "captain" }).to_string(),
        },
    )
    .await
    .unwrap();

    add_allowed_sender(
        db,
        &conn.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("alice".to_string()),
            display_name: Some("Alice".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    upsert_thread_binding(
        db,
        UpsertThreadBindingInput {
            connector_id: conn.id.clone(),
            external_chat_id: "chat-1".to_string(),
            external_thread_id: None,
            session_id: captain.id.clone(),
            binding_kind: Some(BINDING_KIND_CAPTAIN.to_string()),
        },
    )
    .await
    .unwrap();

    let tg = Arc::new(RecordingTelegram::new(&conn.id));
    acp_manager
        .connector_manager
        .register_active_connector(&conn.id, tg.clone())
        .await;

    (conn.id, captain.id, tg)
}

#[tokio::test]
async fn captain_synchronous_turn_uses_typing_only_and_suppresses_milestones_and_internal_traces() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (conn_id, captain_id, tg) = setup_connector_and_captain(&db, &acp).await;

    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(ScriptedExecutor {
        calls: Arc::clone(&calls),
        script: Box::new(|db, acp, sid, _prompt, milestone_tx| {
            Box::pin(async move {
                // Attempt to emit noisy milestones (must be completely suppressed for Captain)
                let _ = milestone_tx.send("Running tool: read_file".to_string());
                let _ = milestone_tx.send("Updating execution plan...".to_string());
                let _ = milestone_tx.send("Captain is planning…".to_string());
                tokio::time::sleep(Duration::from_millis(45)).await;

                // Write a hidden internal trace message (must NEVER leak to Telegram)
                let _ = insert_internal_message(
                    &db,
                    &sid,
                    "assistant",
                    "INTERNAL_SCRATCHPAD_DO_NOT_LEAK",
                )
                .await;

                // Write a curated captain_post_message
                let mut args = Map::new();
                args.insert("title".to_string(), json!("Deployment Ready"));
                args.insert("content".to_string(), json!("All checks passed on staging."));
                args.insert("kind".to_string(), json!("milestone"));
                handle_captain_post_message(&db, &acp, None, &sid, &args)
                    .await
                    .unwrap();

                Ok(PromptExecutionOutcome {
                    response_text: "**Deployment Ready**\n\nAll checks passed on staging.".to_string(),
                    message_id: None,
                })
            })
        }),
    });

    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(executor)
            .with_timings(15, 15),
    );

    router
        .handle_message(
            tg.clone(),
            make_inbound(&conn_id, "chat-1", None, "m-1", "Ship it?"),
        )
        .await
        .unwrap();

    assert!(
        !tg.typings().is_empty(),
        "Captain session must emit native Telegram typing indicators while working"
    );
    assert!(
        tg.edited().is_empty(),
        "Captain session must NOT perform noisy milestone edit_message calls, got: {:?}",
        tg.edited()
    );

    let sent = tg.sent();
    assert_eq!(
        sent.len(),
        1,
        "Captain turn should send only the single curated message (no 'Working on it' placeholder), got: {:?}",
        sent.iter().map(|m| &m.text).collect::<Vec<_>>()
    );
    let body = &sent[0].text;
    assert!(body.contains("Deployment Ready"));
    assert!(body.contains("All checks passed on staging."));
    assert!(!body.contains("Working on it"));
    assert!(!body.contains("Running tool"));
    assert!(!body.contains("Updating execution plan"));
    assert!(!body.contains("Captain is planning"));
    assert!(!body.contains("INTERNAL_SCRATCHPAD_DO_NOT_LEAK"));

    // Verify the session is still bound to the Captain
    assert_eq!(calls.lock().unwrap()[0].0, captain_id);
}

#[tokio::test]
async fn captain_silent_turn_sends_nothing_to_telegram() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (conn_id, _captain_id, tg) = setup_connector_and_captain(&db, &acp).await;

    let executor = Arc::new(ScriptedExecutor {
        calls: Arc::new(Mutex::new(Vec::new())),
        script: Box::new(|db, _acp, sid, _prompt, milestone_tx| {
            Box::pin(async move {
                let _ = milestone_tx.send("Captain is planning…".to_string());
                tokio::time::sleep(Duration::from_millis(25)).await;
                let _ = insert_internal_message(
                    &db,
                    &sid,
                    "assistant",
                    "Quiet internal thinking only",
                )
                .await;
                Ok(PromptExecutionOutcome {
                    response_text: String::new(),
                    message_id: None,
                })
            })
        }),
    });

    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(executor)
            .with_timings(10, 10),
    );

    router
        .handle_message(
            tg.clone(),
            make_inbound(&conn_id, "chat-1", None, "m-silent", "Just monitor"),
        )
        .await
        .unwrap();

    assert!(!tg.typings().is_empty());
    assert!(
        tg.sent().is_empty(),
        "Silent Captain turn must not send 'Completed with no text output' or internal text"
    );
    assert!(tg.edited().is_empty());
}

#[tokio::test]
async fn event_hub_mirroring_for_captain_only_forwards_curated_messages_and_ignores_noise() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (_conn_id, captain_id, tg) = setup_connector_and_captain(&db, &acp).await;

    // 1. Noisy Captain lifecycle & internal events must be ignored
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-status",
            &json!({
                "sessionId": captain_id,
                "state": "thinking",
                "summary": "Captain is planning…"
            }),
        )
        .await;
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-internal-trace",
            &json!({
                "sessionId": captain_id,
                "traceType": "tool_call",
                "summary": "Running tool: app_list_sessions"
            }),
        )
        .await;
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-child-event",
            &json!({
                "captainSessionId": captain_id,
                "childSessionId": "child-1",
                "eventKind": "completed"
            }),
        )
        .await;

    // 2. Raw assistant message + prompt-update stop must NOT mirror for Captain sessions
    let internal_msg = insert_internal_message(
        &db,
        &captain_id,
        "assistant",
        "RAW_INTERNAL_THINKING",
    )
    .await;

    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-message",
            &json!({
                "sessionId": captain_id,
                "message": internal_msg,
            }),
        )
        .await;
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "prompt-update",
            &json!({
                "type": "stop",
                "sessionId": captain_id,
            }),
        )
        .await;

    assert!(
        tg.sent().is_empty(),
        "No internal trace, status, or raw stop event should mirror to Telegram"
    );

    // 3. Curated captain_post_message DOES mirror cleanly
    let mut args = Map::new();
    args.insert("title".to_string(), json!("PR Ready"));
    args.insert("content".to_string(), json!("Feature branch passed all tests."));
    let res = handle_captain_post_message(&db, &acp, None, &captain_id, &args)
        .await
        .unwrap();
    let posted_id = res["messageId"].as_str().unwrap();
    let posted_msg: helix_core::models::Message =
        sqlx::query_as("SELECT * FROM messages WHERE id = ?")
            .bind(posted_id)
            .fetch_one(&db)
            .await
            .unwrap();

    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-message",
            &json!({
                "sessionId": captain_id,
                "message": posted_msg,
            }),
        )
        .await;

    let sent = tg.sent();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].text.contains("PR Ready"));
    assert!(sent[0].text.contains("Feature branch passed all tests."));
    assert!(sent[0].buttons.is_empty());
}

#[tokio::test]
async fn captain_ask_user_async_and_sync_render_inline_buttons_and_callback_answers_captain() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (conn_id, captain_id, tg) = setup_connector_and_captain(&db, &acp).await;

    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(ScriptedExecutor {
        calls: Arc::clone(&calls),
        script: Box::new(|db, acp, sid, prompt, _milestone_tx| {
            Box::pin(async move {
                if prompt == "Ask me synchronously" {
                    let mut args = Map::new();
                    args.insert("header".to_string(), json!("Database Choice"));
                    args.insert("question".to_string(), json!("Which DB should we use?"));
                    args.insert(
                        "options".to_string(),
                        json!([
                            { "label": "SQLite", "description": "Embedded local DB" },
                            { "label": "Postgres", "description": "External server" }
                        ]),
                    );
                    handle_captain_ask_user(&db, &acp, None, &sid, &args)
                        .await
                        .unwrap();
                    return Ok(PromptExecutionOutcome {
                        response_text: String::new(),
                        message_id: None,
                    });
                }

                // When answered via callback button, Captain posts a curated acknowledgement
                let mut post_args = Map::new();
                post_args.insert(
                    "content".to_string(),
                    json!(format!("Got it, proceeding with **{}**.", prompt)),
                );
                handle_captain_post_message(&db, &acp, None, &sid, &post_args)
                    .await
                    .unwrap();
                Ok(PromptExecutionOutcome {
                    response_text: String::new(),
                    message_id: None,
                })
            })
        }),
    });

    // Router automatically shares acp.connector_manager.callback_tokens()!
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(executor)
            .with_timings(20, 20),
    );

    // --- Path 1: Async EventHub `captain-message` from `captain_ask_user` ---
    let mut ask_args = Map::new();
    ask_args.insert("header".to_string(), json!("Release Strategy"));
    ask_args.insert("question".to_string(), json!("How should we deploy v2?"));
    ask_args.insert(
        "options".to_string(),
        json!([
            { "label": "Canary 10%", "description": "Gradual rollout" },
            { "label": "Full Rollout", "description": "Immediate 100%" }
        ]),
    );
    let ask_res = handle_captain_ask_user(&db, &acp, None, &captain_id, &ask_args)
        .await
        .unwrap();
    let ask_msg_id = ask_res["messageId"].as_str().unwrap();
    let ask_msg: helix_core::models::Message =
        sqlx::query_as("SELECT * FROM messages WHERE id = ?")
            .bind(ask_msg_id)
            .fetch_one(&db)
            .await
            .unwrap();

    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-message",
            &json!({
                "sessionId": captain_id,
                "message": ask_msg,
            }),
        )
        .await;

    let sent_after_async = tg.sent();
    assert_eq!(sent_after_async.len(), 1);
    let card = &sent_after_async[0];
    assert!(card.text.contains("Release Strategy"));
    assert!(card.text.contains("How should we deploy v2?"));
    let flat_buttons: Vec<&OutboundActionButton> = card.buttons.iter().flatten().collect();
    assert_eq!(flat_buttons.len(), 2, "Expected 2 option buttons");
    assert_eq!(flat_buttons[0].label, "Canary 10%");
    assert_eq!(flat_buttons[1].label, "Full Rollout");
    for btn in &flat_buttons {
        assert!(CallbackTokenStore::is_token(&btn.callback_data));
        assert!(btn.callback_data.len() <= MAX_CALLBACK_DATA_BYTES);
    }

    // Tap "Canary 10%" button via ConnectorRouter::handle_callback
    let canary_token = flat_buttons[0].callback_data.clone();
    let full_token = flat_buttons[1].callback_data.clone();
    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-1".to_string(),
                external_chat_id: "chat-1".to_string(),
                external_message_id: Some("tg-msg-1".to_string()),
                sender_id: "u1".to_string(),
                data: canary_token,
            },
        )
        .await
        .unwrap();

    // Verify callback toast, card edit with chosen option & cleared buttons, and Captain prompt submission
    let cb_acks = tg.callbacks();
    assert!(
        cb_acks
            .iter()
            .any(|(id, txt)| id == "cb-1" && txt.as_deref() == Some("Selected: Canary 10%")),
        "Unexpected callback acks: {:?}",
        cb_acks
    );

    let edits = tg.edited();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].1, "tg-msg-1");
    assert!(edits[0].2.contains("Release Strategy"));
    assert!(edits[0].2.contains("Answered:</b> Canary 10%"));
    assert_eq!(
        edits[0].3.as_ref().map(|b| b.len()),
        Some(0),
        "Inline buttons must be cleared after selection"
    );

    {
        let recorded = calls.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0], (captain_id.clone(), "Canary 10%".to_string()));
    }

    // Captain's curated follow-up message was sent to Telegram
    let sent_after_tap = tg.sent();
    assert_eq!(sent_after_tap.len(), 2);
    assert!(sent_after_tap[1].text.contains("proceeding with"));
    assert!(sent_after_tap[1].text.contains("Canary 10%"));

    // Double-tap on the second button of the SAME question card is rejected cleanly
    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-dup".to_string(),
                external_chat_id: "chat-1".to_string(),
                external_message_id: Some("tg-msg-1".to_string()),
                sender_id: "u1".to_string(),
                data: full_token,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        calls.lock().unwrap().len(),
        1,
        "Double-tap must not re-submit answer to Captain"
    );
    assert!(tg
        .callbacks()
        .iter()
        .any(|(id, txt)| id == "cb-dup" && txt.as_deref() == Some("Already answered")));

    // --- Path 2: Synchronous ConnectorRouter turn returning `captain_ask_user` ---
    router
        .handle_message(
            tg.clone(),
            make_inbound(&conn_id, "chat-1", None, "m-sync-q", "Ask me synchronously"),
        )
        .await
        .unwrap();

    let sent_after_sync = tg.sent();
    assert_eq!(sent_after_sync.len(), 3);
    let sync_card = &sent_after_sync[2];
    assert!(sync_card.text.contains("Database Choice"));
    assert!(sync_card.text.contains("Which DB should we use?"));
    let sync_buttons: Vec<&OutboundActionButton> = sync_card.buttons.iter().flatten().collect();
    assert_eq!(sync_buttons.len(), 2);
    assert_eq!(sync_buttons[0].label, "SQLite");
    assert_eq!(sync_buttons[1].label, "Postgres");

    // Tap "Postgres" on the synchronously sent card
    let pg_token = sync_buttons[1].callback_data.clone();
    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-sync-1".to_string(),
                external_chat_id: "chat-1".to_string(),
                external_message_id: Some("tg-msg-3".to_string()),
                sender_id: "u1".to_string(),
                data: pg_token,
            },
        )
        .await
        .unwrap();

    let edits_after_sync = tg.edited();
    assert_eq!(edits_after_sync.len(), 2);
    assert_eq!(edits_after_sync[1].1, "tg-msg-3");
    assert!(edits_after_sync[1].2.contains("Answered:</b> Postgres"));
    assert_eq!(edits_after_sync[1].3.as_ref().map(|b| b.len()), Some(0));

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.last().unwrap().1, "Postgres");
}

#[tokio::test]
async fn forwarded_child_permission_requests_render_buttons_and_resolve_from_telegram_or_desktop() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let (conn_id, captain_id, tg) = setup_connector_and_captain(&db, &acp).await;

    // Create a child session parented to the bound Captain
    let child = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workstream: DB Migration".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    let router = Arc::new(ConnectorRouter::new(
        db.clone(),
        Arc::downgrade(&acp),
        None,
    ));

    // --- Case 1: Forwarded child permission resolved on Telegram ---
    let req_id_tg = "child-perm-tg-1".to_string();
    let mut payload_tg = json!({
        "requestId": req_id_tg,
        "sessionId": child.id,
        "title": "Run SQL migration",
        "toolName": "bash",
        "rawInput": { "command": "sqlx migrate run" },
        "options": [
            { "optionId": "allow_once", "name": "Allow Once", "kind": "allow_once" },
            { "optionId": "allow_always", "name": "Allow Always", "kind": "allow_always" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    enrich_child_permission_payload(&db, &child.id, &mut payload_tg)
        .await
        .expect("child payload enriched with parentSessionId");
    assert_eq!(payload_tg["parentSessionId"], json!(captain_id));

    let (tx_tg, rx_tg) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        req_id_tg.clone(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: payload_tg.clone(),
            created_at: Utc::now(),
            tx: tx_tg,
        },
    );

    acp.connector_manager
        .handle_hub_event(&db, None, ACP_PERMISSION_REQUEST_EVENT, &payload_tg)
        .await;

    let sent1 = tg.sent();
    assert_eq!(sent1.len(), 1);
    assert!(sent1[0].text.contains("Permission Required"));
    assert!(sent1[0].text.contains("bash"));
    assert!(sent1[0].text.contains("Workstream: DB Migration"));
    let btns1: Vec<&OutboundActionButton> = sent1[0].buttons.iter().flatten().collect();
    assert_eq!(btns1.len(), 3);
    assert_eq!(btns1[0].callback_data, format!("perm:{}:once", req_id_tg));
    assert_eq!(btns1[1].callback_data, format!("perm:{}:always", req_id_tg));
    assert_eq!(btns1[2].callback_data, format!("perm:{}:deny", req_id_tg));

    // Tap "Allow Once" on Telegram
    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-perm-1".to_string(),
                external_chat_id: "chat-1".to_string(),
                external_message_id: Some("tg-msg-1".to_string()),
                sender_id: "u1".to_string(),
                data: format!("perm:{}:once", req_id_tg),
            },
        )
        .await
        .unwrap();

    let resolved_opt = rx_tg.await.expect("permission responder resolved");
    assert_eq!(resolved_opt.as_deref(), Some("allow_once"));
    let edits1 = tg.edited();
    assert_eq!(edits1.len(), 1);
    assert!(edits1[0].2.contains("Allowed Once"));
    assert_eq!(edits1[0].3.as_ref().map(|b| b.len()), Some(0));

    // --- Case 2: Forwarded child permission resolved on Desktop ---
    let req_id_desktop = "child-perm-desktop-2".to_string();
    let mut payload_desktop = json!({
        "requestId": req_id_desktop,
        "sessionId": child.id,
        "title": "Delete temp folder",
        "toolName": "bash",
        "options": [
            { "optionId": "allow_once", "name": "Allow", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    enrich_child_permission_payload(&db, &child.id, &mut payload_desktop)
        .await
        .expect("child payload enriched");

    acp.connector_manager
        .handle_hub_event(&db, None, ACP_PERMISSION_REQUEST_EVENT, &payload_desktop)
        .await;

    assert_eq!(tg.sent().len(), 2);

    // Desktop resolves as Denied -> EventHub emits acp-permission-resolved
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            ACP_PERMISSION_RESOLVED_EVENT,
            &json!({
                "requestId": req_id_desktop,
                "isAllow": false,
                "resolvedBy": "Desktop",
            }),
        )
        .await;

    let edits2 = tg.edited();
    assert_eq!(edits2.len(), 2);
    assert_eq!(edits2[1].1, "tg-msg-2");
    assert!(edits2[1].2.contains("Denied"));
    assert!(edits2[1].2.contains("Desktop"));
    assert_eq!(edits2[1].3.as_ref().map(|b| b.len()), Some(0));
}
