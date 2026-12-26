use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::captain::{
    enrich_child_permission_payload, find_latest_captain_session, handle_captain_ask_user,
    handle_captain_post_message,
};
use helix_core::connectors::manager::ACP_PERMISSION_REQUEST_EVENT;
use helix_core::connectors::router::{
    resolve_execution_mode, ConnectorExecutionMode, ConnectorRouter, PromptExecutionOutcome,
    PromptExecutor,
};
use helix_core::connectors::{
    add_allowed_sender, create_connector, get_connector, get_thread_binding, parse_connector_mode,
    AddConnectorAllowedSenderInput, CallbackTokenStore, ConnectorTestResult,
    CreateMessagingConnectorInput, InboundCallbackAction, InboundHandler, InboundMessage,
    MessagingConnector, OutboundActionButton, OutboundMessage, OutboundSendResult,
    BINDING_KIND_CAPTAIN, BINDING_KIND_SESSION, CONNECTOR_MODE_CAPTAIN, CONNECTOR_MODE_DIRECT,
    CONNECTOR_MODE_TASK_QUEUE, MAX_CALLBACK_DATA_BYTES, PERMISSION_POLICY_INTERACTIVE,
    PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::{Message, MESSAGE_VISIBILITY_INTERNAL, SESSION_KIND_CAPTAIN};
use helix_core::service::{self, AcpSessionManager, PendingPermission, PromptAttachment};
use helix_core::task_queue::QueuedTask;
use serde_json::{json, Map};
use tokio::sync::{mpsc, oneshot};

#[derive(Default)]
struct MockTelegramState {
    sent: Vec<OutboundMessage>,
    edits: Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)>,
    typings: Vec<(String, Option<String>)>,
    callbacks: Vec<(String, Option<String>)>,
}

#[derive(Clone)]
struct MockTelegramConnector {
    connector_id: String,
    state: Arc<Mutex<MockTelegramState>>,
}

impl MockTelegramConnector {
    fn new(connector_id: &str) -> Self {
        Self {
            connector_id: connector_id.to_string(),
            state: Arc::new(Mutex::new(MockTelegramState::default())),
        }
    }

    fn sent(&self) -> Vec<OutboundMessage> {
        self.state.lock().unwrap().sent.clone()
    }

    fn edits(&self) -> Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)> {
        self.state.lock().unwrap().edits.clone()
    }

    fn typings(&self) -> Vec<(String, Option<String>)> {
        self.state.lock().unwrap().typings.clone()
    }

    fn callbacks(&self) -> Vec<(String, Option<String>)> {
        self.state.lock().unwrap().callbacks.clone()
    }

    fn last_sent(&self) -> OutboundMessage {
        self.state
            .lock()
            .unwrap()
            .sent
            .last()
            .cloned()
            .expect("expected at least one sent message")
    }
}

#[async_trait]
impl MessagingConnector for MockTelegramConnector {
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
            bot_id: Some("100".to_string()),
            bot_username: Some("helix_captain_bot".to_string()),
            display_name: Some("Helix Captain Bot".to_string()),
            message: "ok".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut st = self.state.lock().unwrap();
        let id = format!("tg-{}", st.sent.len() + 1);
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
        self.state.lock().unwrap().edits.push((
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

struct SimpleRecordingExecutor {
    calls: Arc<Mutex<Vec<(String, String)>>>,
}

#[async_trait]
impl PromptExecutor for SimpleRecordingExecutor {
    async fn execute_prompt(
        &self,
        _db: &Db,
        _acp_manager: &Arc<AcpSessionManager>,
        _sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        _attachments: Option<Vec<PromptAttachment>>,
        _milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        self.calls
            .lock()
            .unwrap()
            .push((session_id.to_string(), prompt.to_string()));
        Ok(PromptExecutionOutcome {
            response_text: format!("Handled: {}", prompt),
            message_id: None,
        })
    }
}

type ScriptHandler = Box<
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
    handler: ScriptHandler,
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
        (self.handler)(
            db.clone(),
            Arc::clone(acp_manager),
            session_id.to_string(),
            prompt.to_string(),
            milestone_tx,
        )
        .await
    }
}

fn inbound(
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
        sender_id: "user-1".to_string(),
        sender_username: Some("alice".to_string()),
        sender_display_name: Some("Alice".to_string()),
        text: text.to_string(),
        reply_to_message_id: None,
        attachments: vec![],
        received_at: Utc::now(),
    }
}

async fn make_connector(
    db: &Db,
    name: &str,
    default_project_id: Option<String>,
    config_json: serde_json::Value,
) -> String {
    let conn = create_connector(
        db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: name.to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: config_json.to_string(),
        },
    )
    .await
    .unwrap();

    add_allowed_sender(
        db,
        &conn.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "user-1".to_string(),
            platform_username: Some("alice".to_string()),
            display_name: Some("Alice".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();

    conn.id
}

async fn insert_internal_trace(db: &Db, session_id: &str, content: &str) {
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at)
         VALUES (?, ?, 'assistant', ?, '[]', ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(session_id)
    .bind(content)
    .bind(MESSAGE_VISIBILITY_INTERNAL)
    .bind(Utc::now())
    .execute(db)
    .await
    .unwrap();
}

/// 1. Shared Captain reuse across Desktop and Telegram for both Workspace (project_id = None)
/// and Project-scoped (project_id = Some(pid)) scopes, plus creating a fresh Captain when none exists.
#[tokio::test]
async fn shared_captain_reuse_and_auto_create_for_workspace_and_project_scopes() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(Arc::new(SimpleRecordingExecutor {
                calls: Arc::clone(&calls),
            }))
            .with_timings(200, 200),
    );

    let proj_alpha = service::create_project(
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
    .unwrap();
    let proj_beta = service::create_project(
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
    .unwrap();

    // Regular (non-Captain) Workspace session must NOT be reused as a Workspace Captain
    let _regular_ws = service::create_session(&db, None, "Regular Chat".to_string(), None)
        .await
        .unwrap();

    // --- 1a. Workspace scope: no Captain exists yet -> auto-create fresh Workspace Captain ---
    let ws_conn_id = make_connector(&db, "Workspace Bot", None, json!({})).await;
    let ws_tg = Arc::new(MockTelegramConnector::new(&ws_conn_id));
    acp.connector_manager
        .register_active_connector(&ws_conn_id, ws_tg.clone())
        .await;

    router
        .handle_message(
            ws_tg.clone(),
            inbound(&ws_conn_id, "dm-ws-1", None, "1", "Start workspace"),
        )
        .await
        .unwrap();

    let b_ws1 = get_thread_binding(&db, &ws_conn_id, "dm-ws-1", None)
        .await
        .unwrap()
        .expect("workspace DM bound");
    assert_eq!(b_ws1.binding_kind, BINDING_KIND_CAPTAIN);
    let created_ws_captain = service::get_session(&db, b_ws1.session_id.clone())
        .await
        .unwrap();
    assert_eq!(created_ws_captain.project_id, None);
    assert_eq!(created_ws_captain.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(created_ws_captain.title, "Captain");

    // Desktop sees the same Workspace Captain as latest
    assert_eq!(
        find_latest_captain_session(&db, None).await.unwrap().unwrap().id,
        created_ws_captain.id
    );

    // A second unbound Telegram chat reuses that exact shared Workspace Captain
    router
        .handle_message(
            ws_tg.clone(),
            inbound(&ws_conn_id, "dm-ws-2", None, "2", "Second chat"),
        )
        .await
        .unwrap();
    let b_ws2 = get_thread_binding(&db, &ws_conn_id, "dm-ws-2", None)
        .await
        .unwrap()
        .expect("second workspace DM bound");
    assert_eq!(b_ws2.session_id, created_ws_captain.id);

    // Desktop posting a curated captain_post_message on that shared Captain mirrors to Telegram
    let mut post_args = Map::new();
    post_args.insert("title".to_string(), json!("Desktop Sync"));
    post_args.insert("content".to_string(), json!("Shared thread update from Desktop."));
    let post_res = handle_captain_post_message(&db, &acp, None, &created_ws_captain.id, &post_args)
        .await
        .unwrap();
    let posted_msg: Message = sqlx::query_as("SELECT * FROM messages WHERE id = ?")
        .bind(post_res["messageId"].as_str().unwrap())
        .fetch_one(&db)
        .await
        .unwrap();
    acp.connector_manager
        .handle_hub_event(
            &db,
            None,
            "captain-message",
            &json!({
                "sessionId": created_ws_captain.id,
                "message": posted_msg,
            }),
        )
        .await;
    assert!(ws_tg
        .sent()
        .iter()
        .any(|m| m.external_chat_id == "dm-ws-2" && m.text.contains("Desktop Sync")));

    // --- 1b. Project scope (Alpha): no Captain exists yet -> auto-create "Captain — Alpha" ---
    let alpha_conn_id = make_connector(
        &db,
        "Alpha Bot",
        Some(proj_alpha.id.clone()),
        json!({ "mode": "captain" }),
    )
    .await;
    let alpha_tg = Arc::new(MockTelegramConnector::new(&alpha_conn_id));
    router
        .handle_message(
            alpha_tg.clone(),
            inbound(&alpha_conn_id, "dm-alpha", None, "3", "Start alpha"),
        )
        .await
        .unwrap();
    let b_alpha = get_thread_binding(&db, &alpha_conn_id, "dm-alpha", None)
        .await
        .unwrap()
        .expect("alpha DM bound");
    assert_eq!(b_alpha.binding_kind, BINDING_KIND_CAPTAIN);
    let alpha_captain = service::get_session(&db, b_alpha.session_id.clone())
        .await
        .unwrap();
    assert_eq!(alpha_captain.project_id.as_deref(), Some(proj_alpha.id.as_str()));
    assert_eq!(alpha_captain.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(alpha_captain.title, "Captain — Alpha");

    // --- 1c. Project scope (Beta): multiple Desktop Captains exist -> reuse latest active one ---
    let beta_old = service::create_session_with_worker_and_kind(
        &db,
        Some(proj_beta.id.clone()),
        "Captain — Beta (Old)".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let beta_latest = service::create_session_with_worker_and_kind(
        &db,
        Some(proj_beta.id.clone()),
        "Captain — Beta (Latest)".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    // Explicitly ensure beta_latest has a newer updated_at than beta_old
    sqlx::query("UPDATE sessions SET updated_at = '2026-01-01T00:00:00Z' WHERE id = ?")
        .bind(&beta_old.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET updated_at = '2026-06-01T00:00:00Z' WHERE id = ?")
        .bind(&beta_latest.id)
        .execute(&db)
        .await
        .unwrap();
    // A newer non-Captain session in Beta must be ignored
    let _beta_regular = service::create_session(
        &db,
        Some(proj_beta.id.clone()),
        "Regular Beta Chat".to_string(),
        None,
    )
    .await
    .unwrap();

    let beta_conn_id = make_connector(
        &db,
        "Beta Bot",
        Some(proj_beta.id.clone()),
        json!({ "mode": "captain" }),
    )
    .await;
    let beta_tg = Arc::new(MockTelegramConnector::new(&beta_conn_id));
    router
        .handle_message(
            beta_tg.clone(),
            inbound(&beta_conn_id, "dm-beta", None, "4", "Hello Beta"),
        )
        .await
        .unwrap();
    let b_beta = get_thread_binding(&db, &beta_conn_id, "dm-beta", None)
        .await
        .unwrap()
        .expect("beta DM bound");
    assert_eq!(b_beta.session_id, beta_latest.id);
    assert_eq!(b_beta.binding_kind, BINDING_KIND_CAPTAIN);
}

/// 2. Automatic scope resolution from connector `default_project_id`, Forum Topic
/// `topic_project_bindings`, and `/project <name|none>`.
#[tokio::test]
async fn automatic_scope_resolution_from_default_project_forum_topics_and_slash_project() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(Arc::new(SimpleRecordingExecutor {
                calls: Arc::new(Mutex::new(Vec::new())),
            }))
            .with_timings(200, 200),
    );

    let proj_alpha = service::create_project(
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
    .unwrap();
    let proj_beta = service::create_project(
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
    .unwrap();

    // Connector defaults to Alpha, with snake_case `topic_project_bindings` mapping topic "101" -> Beta
    let conn_id = make_connector(
        &db,
        "Scoped Bot",
        Some(proj_alpha.id.clone()),
        json!({
            "topic_project_bindings": {
                "101": proj_beta.id
            }
        }),
    )
    .await;
    let record = get_connector(&db, &conn_id).await.unwrap();

    // Pure scope resolution checks
    assert_eq!(
        resolve_execution_mode(&record, None),
        ConnectorExecutionMode::Captain {
            project_id: Some(proj_alpha.id.clone()),
        }
    );
    assert_eq!(
        resolve_execution_mode(&record, Some("101")),
        ConnectorExecutionMode::Captain {
            project_id: Some(proj_beta.id.clone()),
        },
        "Forum Topic binding must override connector default_project_id"
    );
    assert_eq!(
        resolve_execution_mode(&record, Some("999")),
        ConnectorExecutionMode::Captain {
            project_id: Some(proj_alpha.id.clone()),
        },
        "Unmapped topic must fall back to connector default_project_id"
    );

    let tg = Arc::new(MockTelegramConnector::new(&conn_id));

    // DM creates/binds Alpha Captain; Topic 101 creates/binds Beta Captain
    router
        .handle_message(tg.clone(), inbound(&conn_id, "dm-1", None, "1", "Hi Alpha"))
        .await
        .unwrap();
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "forum-1", Some("101"), "2", "Hi Beta"),
        )
        .await
        .unwrap();

    let b_dm = get_thread_binding(&db, &conn_id, "dm-1", None)
        .await
        .unwrap()
        .unwrap();
    let b_topic = get_thread_binding(&db, &conn_id, "forum-1", Some("101"))
        .await
        .unwrap()
        .unwrap();
    let dm_sess = service::get_session(&db, b_dm.session_id.clone())
        .await
        .unwrap();
    let topic_sess = service::get_session(&db, b_topic.session_id.clone())
        .await
        .unwrap();
    assert_eq!(dm_sess.project_id.as_deref(), Some(proj_alpha.id.as_str()));
    assert_eq!(topic_sess.project_id.as_deref(), Some(proj_beta.id.as_str()));
    assert_ne!(dm_sess.id, topic_sess.id);

    // `/project Beta` in DM updates default_project_id to Beta and rebinds DM to Beta's Captain
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "dm-1", None, "3", "/project Beta"),
        )
        .await
        .unwrap();
    let rec_beta = get_connector(&db, &conn_id).await.unwrap();
    assert_eq!(
        rec_beta.default_project_id.as_deref(),
        Some(proj_beta.id.as_str())
    );
    let b_dm_beta = get_thread_binding(&db, &conn_id, "dm-1", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        b_dm_beta.session_id, topic_sess.id,
        "/project Beta must rebind to the existing Beta Captain"
    );

    // `/project none` clears default_project_id and creates & binds a Workspace Captain
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "dm-1", None, "4", "/project none"),
        )
        .await
        .unwrap();
    let rec_none = get_connector(&db, &conn_id).await.unwrap();
    assert_eq!(rec_none.default_project_id, None);
    let b_dm_ws = get_thread_binding(&db, &conn_id, "dm-1", None)
        .await
        .unwrap()
        .unwrap();
    let ws_sess = service::get_session(&db, b_dm_ws.session_id.clone())
        .await
        .unwrap();
    assert_eq!(ws_sess.project_id, None);
    assert_eq!(ws_sess.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(ws_sess.title, "Captain");
}

/// 3. `/mode captain` and backward-compatible `/mode dispatcher` alias, plus `direct` and `task_queue` modes.
#[tokio::test]
async fn mode_command_captain_dispatcher_alias_direct_and_task_queue_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(Arc::new(SimpleRecordingExecutor {
                calls: Arc::clone(&calls),
            }))
            .with_timings(200, 200),
    );

    let proj = service::create_project(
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
    .unwrap();

    let conn_id = make_connector(&db, "Mode Bot", Some(proj.id.clone()), json!({})).await;
    let tg = Arc::new(MockTelegramConnector::new(&conn_id));

    // `/mode captain`
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-mode", None, "1", "/mode captain"),
        )
        .await
        .unwrap();
    assert_eq!(
        parse_connector_mode(&get_connector(&db, &conn_id).await.unwrap().config_json).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );
    assert!(tg.last_sent().text.contains("<code>captain</code>"));

    // `/mode dispatcher` (backward-compatible alias -> normalizes to `captain`)
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-mode", None, "2", "/mode dispatcher"),
        )
        .await
        .unwrap();
    assert_eq!(
        parse_connector_mode(&get_connector(&db, &conn_id).await.unwrap().config_json).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );
    assert!(tg.last_sent().text.contains("<code>captain</code>"));

    // `/mode direct` -> unbound chat creates a regular DirectSession (`BINDING_KIND_SESSION`)
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-mode", None, "3", "/mode direct"),
        )
        .await
        .unwrap();
    assert_eq!(
        parse_connector_mode(&get_connector(&db, &conn_id).await.unwrap().config_json).as_deref(),
        Some(CONNECTOR_MODE_DIRECT)
    );
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-direct", None, "4", "Run directly"),
        )
        .await
        .unwrap();
    let b_direct = get_thread_binding(&db, &conn_id, "chat-direct", None)
        .await
        .unwrap()
        .expect("direct session binding");
    assert_eq!(b_direct.binding_kind, BINDING_KIND_SESSION);
    let direct_sess = service::get_session(&db, b_direct.session_id.clone())
        .await
        .unwrap();
    assert_ne!(direct_sess.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(direct_sess.project_id.as_deref(), Some(proj.id.as_str()));

    // `/mode task_queue` -> inbound message enqueues a QueuedTask instead of calling executor
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-mode", None, "5", "/mode task_queue"),
        )
        .await
        .unwrap();
    assert_eq!(
        parse_connector_mode(&get_connector(&db, &conn_id).await.unwrap().config_json).as_deref(),
        Some(CONNECTOR_MODE_TASK_QUEUE)
    );
    let calls_before_tq = calls.lock().unwrap().len();
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-tq", None, "6", "Fix login regression"),
        )
        .await
        .unwrap();
    assert_eq!(
        calls.lock().unwrap().len(),
        calls_before_tq,
        "task_queue mode must enqueue a task rather than executing an interactive prompt"
    );
    let tasks: Vec<QueuedTask> =
        sqlx::query_as("SELECT * FROM queued_tasks WHERE project_id = ?")
            .bind(&proj.id)
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].prompt, "Fix login regression");
    assert!(tg.last_sent().text.contains("Task queued"));

    // Switch back to `/mode captain` -> unbound chat binds to a Captain session
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-mode", None, "7", "/mode captain"),
        )
        .await
        .unwrap();
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-cap", None, "8", "Coordinate work"),
        )
        .await
        .unwrap();
    let b_cap = get_thread_binding(&db, &conn_id, "chat-cap", None)
        .await
        .unwrap()
        .expect("captain binding");
    assert_eq!(b_cap.binding_kind, BINDING_KIND_CAPTAIN);
    let cap_sess = service::get_session(&db, b_cap.session_id.clone())
        .await
        .unwrap();
    assert_eq!(cap_sess.session_kind, SESSION_KIND_CAPTAIN);
}

/// 4. Pinned binding behavior when a newer Captain is created on desktop, `/new` creating & binding
/// a fresh Captain, `/attach` switching sessions, and auto-rebind when the bound Captain is deleted
/// (both when another Captain exists and when none remain).
#[tokio::test]
async fn pinning_slash_new_slash_attach_and_auto_rebind_after_deletion() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(Arc::new(SimpleRecordingExecutor {
                calls: Arc::clone(&calls),
            }))
            .with_timings(200, 200),
    );

    let conn_id = make_connector(&db, "Pin Bot", None, json!({ "mode": "captain" })).await;
    let tg = Arc::new(MockTelegramConnector::new(&conn_id));

    let captain_1 = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    // First message binds to captain_1
    router
        .handle_message(tg.clone(), inbound(&conn_id, "dm-pin", None, "1", "First"))
        .await
        .unwrap();
    assert_eq!(calls.lock().unwrap().last().unwrap().0, captain_1.id);

    // Desktop creates a newer Workspace Captain (captain_2) -> DM stays pinned to captain_1
    let captain_2 = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain (Desktop 2)".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET updated_at = '2026-07-01T00:00:00Z' WHERE id = ?")
        .bind(&captain_2.id)
        .execute(&db)
        .await
        .unwrap();

    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "dm-pin", None, "2", "Still pinned"),
        )
        .await
        .unwrap();
    assert_eq!(
        calls.lock().unwrap().last().unwrap().0,
        captain_1.id,
        "Creating a newer Desktop Captain must not hijack an already-bound chat"
    );

    // `/new` creates & binds a fresh Captain (captain_3)
    router
        .handle_message(tg.clone(), inbound(&conn_id, "dm-pin", None, "3", "/new"))
        .await
        .unwrap();
    let b_new = get_thread_binding(&db, &conn_id, "dm-pin", None)
        .await
        .unwrap()
        .unwrap();
    let captain_3_id = b_new.session_id.clone();
    assert_ne!(captain_3_id, captain_1.id);
    assert_ne!(captain_3_id, captain_2.id);
    assert_eq!(b_new.binding_kind, BINDING_KIND_CAPTAIN);
    let captain_3 = service::get_session(&db, captain_3_id.clone()).await.unwrap();
    assert_eq!(captain_3.session_kind, SESSION_KIND_CAPTAIN);

    // `/attach` to a regular session switches binding_kind to `session`
    let regular = service::create_session(&db, None, "Ad-hoc Debug".to_string(), None)
        .await
        .unwrap();
    router
        .handle_message(
            tg.clone(),
            inbound(
                &conn_id,
                "dm-pin",
                None,
                "4",
                &format!("/attach {}", &regular.id[..8]),
            ),
        )
        .await
        .unwrap();
    let b_reg = get_thread_binding(&db, &conn_id, "dm-pin", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(b_reg.session_id, regular.id);
    assert_eq!(b_reg.binding_kind, BINDING_KIND_SESSION);

    // `/attach` back to captain_1 switches binding_kind to `captain`
    router
        .handle_message(
            tg.clone(),
            inbound(
                &conn_id,
                "dm-pin",
                None,
                "5",
                &format!("/attach {}", &captain_1.id[..8]),
            ),
        )
        .await
        .unwrap();
    let b_c1 = get_thread_binding(&db, &conn_id, "dm-pin", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(b_c1.session_id, captain_1.id);
    assert_eq!(b_c1.binding_kind, BINDING_KIND_CAPTAIN);

    // Delete captain_1 while captain_2 & captain_3 exist -> auto-rebind to latest remaining Captain
    sqlx::query("UPDATE sessions SET updated_at = '2026-08-01T00:00:00Z' WHERE id = ?")
        .bind(&captain_3_id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(&captain_1.id)
        .execute(&db)
        .await
        .unwrap();

    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "dm-pin", None, "6", "After deleting captain_1"),
        )
        .await
        .unwrap();
    let b_rebound = get_thread_binding(&db, &conn_id, "dm-pin", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(b_rebound.session_id, captain_3_id);
    assert_eq!(b_rebound.binding_kind, BINDING_KIND_CAPTAIN);

    // Delete ALL remaining Workspace Captains -> auto-creates a brand-new Workspace Captain
    sqlx::query("DELETE FROM sessions WHERE id IN (?, ?)")
        .bind(&captain_2.id)
        .bind(&captain_3_id)
        .execute(&db)
        .await
        .unwrap();

    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "dm-pin", None, "7", "After deleting all captains"),
        )
        .await
        .unwrap();
    let b_fresh = get_thread_binding(&db, &conn_id, "dm-pin", None)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(b_fresh.session_id, captain_1.id);
    assert_ne!(b_fresh.session_id, captain_2.id);
    assert_ne!(b_fresh.session_id, captain_3_id);
    assert_eq!(b_fresh.binding_kind, BINDING_KIND_CAPTAIN);
    let fresh_sess = service::get_session(&db, b_fresh.session_id.clone())
        .await
        .unwrap();
    assert_eq!(fresh_sess.session_kind, SESSION_KIND_CAPTAIN);
    assert_eq!(fresh_sess.project_id, None);
}

/// 5. Quiet high-signal Telegram UX: no milestone spam or raw internal trace leaked,
/// `captain_post_message` mirrored, `captain_ask_user` options rendered as inline buttons and
/// callback press answering the Captain + editing card, and forwarded child permission requests
/// with Approve/Deny buttons.
#[tokio::test]
async fn quiet_high_signal_ux_ask_user_callbacks_and_forwarded_child_permissions() {
    let db = init_memory_db().await.unwrap();
    let acp = Arc::new(AcpSessionManager::default());

    let conn_id = make_connector(&db, "Quiet Bot", None, json!({ "mode": "captain" })).await;
    let tg = Arc::new(MockTelegramConnector::new(&conn_id));
    acp.connector_manager
        .register_active_connector(&conn_id, tg.clone())
        .await;

    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(ScriptedExecutor {
        calls: Arc::clone(&calls),
        handler: Box::new(|db, acp, sid, prompt, milestone_tx| {
            Box::pin(async move {
                // Emit noisy milestones + internal trace (must NEVER reach Telegram)
                let _ = milestone_tx.send("Running tool: grep".to_string());
                let _ = milestone_tx.send("Captain is planning…".to_string());
                tokio::time::sleep(Duration::from_millis(25)).await;
                insert_internal_trace(&db, &sid, "SECRET_INTERNAL_TRACE_NEVER_LEAK").await;

                if prompt == "Kick off release" {
                    let mut ask_args = Map::new();
                    ask_args.insert("header".to_string(), json!("Target Environment"));
                    ask_args.insert("question".to_string(), json!("Where should we deploy?"));
                    ask_args.insert(
                        "options".to_string(),
                        json!([
                            { "label": "Staging", "description": "Safe pre-prod" },
                            { "label": "Production", "description": "Live traffic" }
                        ]),
                    );
                    handle_captain_ask_user(&db, &acp, None, &sid, &ask_args)
                        .await
                        .unwrap();
                    return Ok(PromptExecutionOutcome {
                        response_text: String::new(),
                        message_id: None,
                    });
                }

                // Curated post_message in response to the user's button choice
                let mut post_args = Map::new();
                post_args.insert("title".to_string(), json!("Deployment Started"));
                post_args.insert(
                    "content".to_string(),
                    json!(format!("Deploying to {}.", prompt)),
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

    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
            .with_executor(executor)
            .with_timings(10, 10),
    );

    // Turn 1: triggers quiet typing + captain_ask_user with inline buttons
    router
        .handle_message(
            tg.clone(),
            inbound(&conn_id, "chat-ux", None, "1", "Kick off release"),
        )
        .await
        .unwrap();

    assert!(!tg.typings().is_empty(), "Expected native typing indicator");
    assert!(
        tg.edits().is_empty(),
        "Expected zero milestone edit_message calls"
    );

    let sent = tg.sent();
    assert_eq!(sent.len(), 1, "Only the curated ask_user card should be sent");
    let ask_card = &sent[0];
    assert!(ask_card.text.contains("Target Environment"));
    assert!(ask_card.text.contains("Where should we deploy?"));
    assert!(!ask_card.text.contains("SECRET_INTERNAL_TRACE_NEVER_LEAK"));
    assert!(!ask_card.text.contains("Running tool"));
    assert!(!ask_card.text.contains("Working on it"));

    let ask_buttons: Vec<&OutboundActionButton> = ask_card.buttons.iter().flatten().collect();
    assert_eq!(ask_buttons.len(), 2);
    assert_eq!(ask_buttons[0].label, "Staging");
    assert_eq!(ask_buttons[1].label, "Production");
    for btn in &ask_buttons {
        assert!(CallbackTokenStore::is_token(&btn.callback_data));
        assert!(btn.callback_data.len() <= MAX_CALLBACK_DATA_BYTES);
    }

    // Press "Staging" button -> answers Captain, edits card, clears buttons, delivers post_message
    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-ask-1".to_string(),
                external_chat_id: "chat-ux".to_string(),
                external_message_id: Some("tg-1".to_string()),
                sender_id: "user-1".to_string(),
                data: ask_buttons[0].callback_data.clone(),
            },
        )
        .await
        .unwrap();

    assert!(tg
        .callbacks()
        .iter()
        .any(|(id, txt)| id == "cb-ask-1" && txt.as_deref() == Some("Selected: Staging")));
    let edits_after_ask = tg.edits();
    assert_eq!(edits_after_ask.len(), 1);
    assert!(edits_after_ask[0].2.contains("Answered:</b> Staging"));
    assert_eq!(edits_after_ask[0].3.as_ref().map(|b| b.len()), Some(0));

    let sent_after_answer = tg.sent();
    assert_eq!(sent_after_answer.len(), 2);
    assert!(sent_after_answer[1].text.contains("Deployment Started"));
    assert!(sent_after_answer[1].text.contains("Deploying to Staging."));

    // Forwarded child permission requests: Approve AND Deny from Telegram
    let captain_id = get_thread_binding(&db, &conn_id, "chat-ux", None)
        .await
        .unwrap()
        .unwrap()
        .session_id;
    let child = service::create_session(&db, None, "Child: Deploy Worker".to_string(), None)
        .await
        .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain_id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    // Case A: Approve child permission
    let req_allow = "perm-child-allow".to_string();
    let mut payload_allow = json!({
        "requestId": req_allow,
        "sessionId": child.id,
        "title": "Run deploy script",
        "toolName": "bash",
        "options": [
            { "optionId": "allow_once", "name": "Allow Once", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    enrich_child_permission_payload(&db, &child.id, &mut payload_allow)
        .await
        .unwrap();
    let (tx_allow, rx_allow) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        req_allow.clone(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: payload_allow.clone(),
            created_at: Utc::now(),
            tx: tx_allow,
        },
    );
    acp.connector_manager
        .handle_hub_event(&db, None, ACP_PERMISSION_REQUEST_EVENT, &payload_allow)
        .await;

    let perm_msg_allow = tg.last_sent();
    assert!(perm_msg_allow.text.contains("Permission Required"));
    assert!(perm_msg_allow.text.contains("Child: Deploy Worker"));
    let allow_btns: Vec<&OutboundActionButton> = perm_msg_allow.buttons.iter().flatten().collect();
    assert!(allow_btns
        .iter()
        .any(|b| b.callback_data == format!("perm:{}:once", req_allow)));
    assert!(allow_btns
        .iter()
        .any(|b| b.callback_data == format!("perm:{}:deny", req_allow)));

    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-perm-allow".to_string(),
                external_chat_id: "chat-ux".to_string(),
                external_message_id: Some("tg-3".to_string()),
                sender_id: "user-1".to_string(),
                data: format!("perm:{}:once", req_allow),
            },
        )
        .await
        .unwrap();
    assert_eq!(rx_allow.await.unwrap().as_deref(), Some("allow_once"));

    // Case B: Deny child permission from Telegram
    let req_deny = "perm-child-deny".to_string();
    let mut payload_deny = json!({
        "requestId": req_deny,
        "sessionId": child.id,
        "title": "Drop database",
        "toolName": "bash",
        "options": [
            { "optionId": "allow_once", "name": "Allow Once", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    enrich_child_permission_payload(&db, &child.id, &mut payload_deny)
        .await
        .unwrap();
    let (tx_deny, rx_deny) = oneshot::channel();
    acp.pending_permissions.lock().await.insert(
        req_deny.clone(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: None,
            tool_name: "bash".to_string(),
            event_payload: payload_deny.clone(),
            created_at: Utc::now(),
            tx: tx_deny,
        },
    );
    acp.connector_manager
        .handle_hub_event(&db, None, ACP_PERMISSION_REQUEST_EVENT, &payload_deny)
        .await;

    router
        .handle_callback(
            tg.clone(),
            InboundCallbackAction {
                connector_id: conn_id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-perm-deny".to_string(),
                external_chat_id: "chat-ux".to_string(),
                external_message_id: Some("tg-4".to_string()),
                sender_id: "user-1".to_string(),
                data: format!("perm:{}:deny", req_deny),
            },
        )
        .await
        .unwrap();
    assert_eq!(rx_deny.await.unwrap().as_deref(), Some("reject_once"));
    let last_edit = tg.edits().last().cloned().unwrap();
    assert!(last_edit.2.contains("Denied"));
    assert_eq!(last_edit.3.as_ref().map(|b| b.len()), Some(0));
}
