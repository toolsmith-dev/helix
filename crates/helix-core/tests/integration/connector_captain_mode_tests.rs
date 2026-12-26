use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::captain::find_latest_captain_session;
use helix_core::connectors::router::{
    parse_slash_command, resolve_execution_mode, ConnectorExecutionMode, ConnectorRouter,
    PromptExecutionOutcome, PromptExecutor,
};
use helix_core::connectors::telegram::TELEGRAM_BOT_COMMANDS;
use helix_core::connectors::{
    add_allowed_sender, create_connector, get_connector, get_thread_binding,
    normalize_binding_kind, normalize_connector_mode, parse_connector_mode,
    set_connector_mode_in_config_json, AddConnectorAllowedSenderInput, ConnectorTestResult,
    CreateMessagingConnectorInput, InboundHandler, InboundMessage, MessagingConnector,
    OutboundActionButton, OutboundMessage, OutboundSendResult, BINDING_KIND_CAPTAIN,
    BINDING_KIND_SESSION, CONNECTOR_MODE_CAPTAIN, CONNECTOR_MODE_DIRECT,
    CONNECTOR_MODE_TASK_QUEUE, PERMISSION_POLICY_INTERACTIVE, PLATFORM_TELEGRAM,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::service::{self, AcpSessionManager, PromptAttachment};
use serde_json::json;
use tokio::sync::mpsc;

#[derive(Default)]
struct FakeState {
    sent: Vec<OutboundMessage>,
    edits: Vec<(String, String, String)>,
}

#[derive(Clone)]
struct FakeConnector {
    connector_id: String,
    state: Arc<Mutex<FakeState>>,
}

impl FakeConnector {
    fn new(connector_id: String) -> Self {
        Self {
            connector_id,
            state: Arc::new(Mutex::new(FakeState::default())),
        }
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
impl MessagingConnector for FakeConnector {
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
            bot_username: Some("captain_test_bot".to_string()),
            display_name: Some("Captain Test Bot".to_string()),
            message: "ok".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut st = self.state.lock().unwrap();
        let id = format!("msg-{}", st.sent.len() + 1);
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
        _buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        self.state.lock().unwrap().edits.push((
            chat_id.to_string(),
            message_id.to_string(),
            text.to_string(),
        ));
        Ok(())
    }
}

struct RecordingExecutor {
    calls: Arc<Mutex<Vec<(String, String)>>>,
}

#[async_trait]
impl PromptExecutor for RecordingExecutor {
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
            response_text: format!("Ack: {}", prompt),
            message_id: None,
        })
    }
}

fn make_msg(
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
        sender_username: Some("captain_user".to_string()),
        sender_display_name: Some("Captain User".to_string()),
        text: text.to_string(),
        reply_to_message_id: None,
        attachments: vec![],
        received_at: Utc::now(),
    }
}

#[tokio::test]
async fn captain_mode_and_binding_normalization_preserve_dispatcher_alias() {
    assert_eq!(CONNECTOR_MODE_CAPTAIN, "captain");
    assert_eq!(BINDING_KIND_CAPTAIN, "captain");

    assert_eq!(normalize_connector_mode("captain").unwrap(), CONNECTOR_MODE_CAPTAIN);
    assert_eq!(normalize_connector_mode("dispatcher").unwrap(), CONNECTOR_MODE_CAPTAIN);
    assert_eq!(normalize_connector_mode("DISPATCHER").unwrap(), CONNECTOR_MODE_CAPTAIN);
    assert_eq!(normalize_connector_mode("direct").unwrap(), CONNECTOR_MODE_DIRECT);
    assert_eq!(normalize_connector_mode("task_queue").unwrap(), CONNECTOR_MODE_TASK_QUEUE);
    assert!(normalize_connector_mode("unknown").is_err());

    assert_eq!(
        parse_connector_mode(r#"{"mode":"dispatcher"}"#).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );
    assert_eq!(
        parse_connector_mode(r#"{"executionMode":"dispatcher"}"#).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );
    assert_eq!(
        parse_connector_mode(r#"{"mode":"captain"}"#).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );

    let updated_cfg = set_connector_mode_in_config_json("{}", "dispatcher").unwrap();
    let val: serde_json::Value = serde_json::from_str(&updated_cfg).unwrap();
    assert_eq!(val["mode"], json!("captain"));
    assert_eq!(val["executionMode"], json!("captain"));

    assert_eq!(normalize_binding_kind("captain").unwrap(), BINDING_KIND_CAPTAIN);
    assert_eq!(normalize_binding_kind("dispatcher").unwrap(), BINDING_KIND_CAPTAIN);
    assert_eq!(normalize_binding_kind("session").unwrap(), BINDING_KIND_SESSION);
    assert_eq!(normalize_binding_kind("").unwrap(), BINDING_KIND_SESSION);
    assert!(normalize_binding_kind("invalid").is_err());

    // Legacy DB row with binding_kind = 'dispatcher' is still recognized as Captain/Dispatcher
    let db = init_memory_db().await.unwrap();
    let conn = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Legacy Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .unwrap();
    let legacy_session = service::create_session(&db, None, "Legacy Dispatcher".to_string(), None)
        .await
        .unwrap();
    let desktop_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO connector_thread_bindings (
            id, connector_id, external_chat_id, external_thread_id,
            session_id, binding_kind, created_at, updated_at
         ) VALUES ('b-legacy', ?, 'chat-legacy', '', ?, 'dispatcher', datetime('now'), datetime('now'))",
    )
    .bind(&conn.id)
    .bind(&legacy_session.id)
    .execute(&db)
    .await
    .unwrap();

    // Sending a Telegram message on a legacy binding_kind='dispatcher' pointing at a
    // pre-Captain `standard` session must auto-migrate to the active Workspace Captain.
    add_allowed_sender(
        &db,
        &conn.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("justi".to_string()),
            display_name: Some("Justi".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(Arc::new(RecordingExecutor {
                calls: Arc::clone(&calls),
            }))
            .with_timings(500, 500),
    );
    let fake = Arc::new(FakeConnector::new(conn.id.clone()));
    let conn_trait: Arc<dyn MessagingConnector> = fake.clone();
    router
        .handle_message(
            conn_trait,
            make_msg(&conn.id, "chat-legacy", None, "1", "hello after upgrade"),
        )
        .await
        .unwrap();

    let migrated = get_thread_binding(&db, &conn.id, "chat-legacy", None)
        .await
        .unwrap()
        .expect("migrated binding");
    assert_eq!(migrated.session_id, desktop_captain.id);
    assert_eq!(migrated.binding_kind, BINDING_KIND_CAPTAIN);
    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].0, desktop_captain.id);
}

#[tokio::test]
async fn captain_scope_resolution_and_shared_desktop_telegram_continuity() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let executor = Arc::new(RecordingExecutor {
        calls: Arc::clone(&calls),
    });
    let router = Arc::new(
        ConnectorRouter::new(db.clone(), Arc::downgrade(&acp_manager), None)
            .with_executor(executor)
            .with_timings(500, 500),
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

    // Connector with default config ({}) and topicProjectBindings for topic 42 -> Beta
    let conn = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Captain Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: json!({
                "topicProjectBindings": {
                    "42": proj_beta.id
                }
            })
            .to_string(),
        },
    )
    .await
    .unwrap();

    add_allowed_sender(
        &db,
        &conn.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "u1".to_string(),
            platform_username: Some("captain_user".to_string()),
            display_name: None,
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();

    // 1. Scope resolution: no thread -> Workspace Captain (None); topic 42 -> Project Captain (Beta)
    assert_eq!(
        resolve_execution_mode(&conn, None),
        ConnectorExecutionMode::Captain { project_id: None }
    );
    assert_eq!(
        resolve_execution_mode(&conn, Some("42")),
        ConnectorExecutionMode::Captain {
            project_id: Some(proj_beta.id.clone())
        }
    );

    let fake = Arc::new(FakeConnector::new(conn.id.clone()));
    let conn_trait: Arc<dyn MessagingConnector> = fake.clone();

    // 2. Pre-create a Desktop Workspace Captain and a Desktop Beta Captain
    let desktop_ws_captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    let desktop_beta_captain = service::create_session_with_worker_and_kind(
        &db,
        Some(proj_beta.id.clone()),
        "Captain — Beta".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    assert_eq!(
        find_latest_captain_session(&db, None).await.unwrap().unwrap().id,
        desktop_ws_captain.id
    );
    assert_eq!(
        find_latest_captain_session(&db, Some(&proj_beta.id))
            .await
            .unwrap()
            .unwrap()
            .id,
        desktop_beta_captain.id
    );

    // 3. Unbound DM in Workspace Captain mode reuses existing Desktop Workspace Captain!
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "1", "Hello workspace"),
        )
        .await
        .unwrap();
    let b_dm = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("DM binding");
    assert_eq!(b_dm.session_id, desktop_ws_captain.id);
    assert_eq!(b_dm.binding_kind, BINDING_KIND_CAPTAIN);

    // 4. Unbound Forum Topic 42 reuses existing Desktop Beta Captain!
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "group-1", Some("42"), "2", "Hello beta"),
        )
        .await
        .unwrap();
    let b_topic = get_thread_binding(&db, &conn.id, "group-1", Some("42"))
        .await
        .unwrap()
        .expect("Topic 42 binding");
    assert_eq!(b_topic.session_id, desktop_beta_captain.id);
    assert_eq!(b_topic.binding_kind, BINDING_KIND_CAPTAIN);

    // 5. Pinning: creating a newer Desktop Workspace Captain does NOT hijack the already-bound DM!
    let newer_desktop_ws = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain (Newer)".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "3", "Still pinned?"),
        )
        .await
        .unwrap();
    let last_call = calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        last_call.0, desktop_ws_captain.id,
        "Bound chat must stay pinned to its bound Captain"
    );

    // 6. Deleting the bound Captain auto-rebinds on next message to the latest active Captain for that scope!
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(&desktop_ws_captain.id)
        .execute(&db)
        .await
        .unwrap();
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "4", "After delete"),
        )
        .await
        .unwrap();
    let b_after_del = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("rebound after delete");
    assert_eq!(
        b_after_del.session_id, newer_desktop_ws.id,
        "Deleted bound Captain must auto-rebind to latest active Captain for that scope"
    );
    assert_eq!(b_after_del.binding_kind, BINDING_KIND_CAPTAIN);

    // 7. `/project Alpha` switches scope and creates & binds a new "Captain — Alpha" (none existed yet)
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "5", "/project Alpha"),
        )
        .await
        .unwrap();
    let conn_after_proj = get_connector(&db, &conn.id).await.unwrap();
    assert_eq!(
        conn_after_proj.default_project_id.as_deref(),
        Some(proj_alpha.id.as_str())
    );
    let b_alpha = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("alpha captain binding");
    assert_eq!(b_alpha.binding_kind, BINDING_KIND_CAPTAIN);
    let alpha_captain = service::get_session(&db, b_alpha.session_id.clone())
        .await
        .unwrap();
    assert_eq!(alpha_captain.project_id.as_deref(), Some(proj_alpha.id.as_str()));
    assert_eq!(alpha_captain.title, "Captain — Alpha");
    assert_eq!(alpha_captain.session_kind, SESSION_KIND_CAPTAIN);

    // 8. `/project none` switches back to Workspace scope and rebinds to latest Workspace Captain (newer_desktop_ws)
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "6", "/project none"),
        )
        .await
        .unwrap();
    let b_ws_again = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("ws captain binding");
    assert_eq!(b_ws_again.session_id, newer_desktop_ws.id);
    assert_eq!(b_ws_again.binding_kind, BINDING_KIND_CAPTAIN);

    // 9. `/new` creates & binds a fresh Captain for the current scope
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "7", "/new"),
        )
        .await
        .unwrap();
    let b_fresh = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("fresh captain binding");
    assert_ne!(b_fresh.session_id, newer_desktop_ws.id);
    assert_eq!(b_fresh.binding_kind, BINDING_KIND_CAPTAIN);
    let fresh_captain = service::get_session(&db, b_fresh.session_id.clone())
        .await
        .unwrap();
    assert_eq!(fresh_captain.session_kind, SESSION_KIND_CAPTAIN);
    assert!(fresh_captain.title.starts_with("Captain"));

    // 10. `/attach <id>` binds back to alpha_captain with BINDING_KIND_CAPTAIN
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(
                &conn.id,
                "chat-1",
                None,
                "8",
                &format!("/attach {}", &alpha_captain.id[..8]),
            ),
        )
        .await
        .unwrap();
    let b_attached = get_thread_binding(&db, &conn.id, "chat-1", None)
        .await
        .unwrap()
        .expect("attached captain binding");
    assert_eq!(b_attached.session_id, alpha_captain.id);
    assert_eq!(b_attached.binding_kind, BINDING_KIND_CAPTAIN);

    // 11. `/mode dispatcher` is accepted as silent backward-compatible alias for `captain`
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "9", "/mode dispatcher"),
        )
        .await
        .unwrap();
    let mode_reply = fake.last_sent().text;
    assert!(
        mode_reply.contains("<code>captain</code>"),
        "Expected /mode dispatcher to normalize to captain, got: {}",
        mode_reply
    );
    assert_eq!(
        parse_connector_mode(&get_connector(&db, &conn.id).await.unwrap().config_json).as_deref(),
        Some(CONNECTOR_MODE_CAPTAIN)
    );

    // 12. `/help`, `/status`, and `TELEGRAM_BOT_COMMANDS` reflect Captain cleanly (no Dispatcher)
    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "10", "/help"),
        )
        .await
        .unwrap();
    let help_text = fake.last_sent().text;
    assert!(help_text.contains("Captain"));
    assert!(help_text.contains("/attach"));
    assert!(help_text.contains("/mode [captain|direct|task_queue]"));
    assert!(!help_text.to_ascii_lowercase().contains("dispatcher"));

    router
        .handle_message(
            conn_trait.clone(),
            make_msg(&conn.id, "chat-1", None, "11", "/status"),
        )
        .await
        .unwrap();
    let status_text = fake.last_sent().text;
    assert!(status_text.contains("<code>captain</code>"));
    assert!(!status_text.to_ascii_lowercase().contains("dispatcher"));

    assert_eq!(parse_slash_command("/attach abc"), Some(("attach", "abc")));
    assert!(TELEGRAM_BOT_COMMANDS.iter().any(|(cmd, _)| *cmd == "attach"));
    assert!(TELEGRAM_BOT_COMMANDS
        .iter()
        .all(|(_, desc)| !desc.to_ascii_lowercase().contains("dispatcher")));
}
