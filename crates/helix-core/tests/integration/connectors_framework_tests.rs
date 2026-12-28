use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::{save_app_control_config, AppControlConfig};
use helix_core::connectors::{
    add_allowed_sender, consume_pairing_code, create_connector, create_message_link,
    create_pairing_code, delete_connector, delete_thread_binding, find_message_link_by_external_id,
    get_connector, get_thread_binding, get_thread_binding_by_session,
    is_sender_allowed, list_allowed_senders, list_connector_events, list_connectors,
    list_message_links_for_session, record_connector_event, remove_allowed_sender,
    set_session_origin, touch_allowed_sender, update_connector, upsert_thread_binding,
    AddConnectorAllowedSenderInput, ConnectorContext, ConnectorRuntimeState, ConnectorTestResult,
    CreateMessageLinkInput, CreateMessagingConnectorInput, MessagingConnector,
    OutboundActionButton, OutboundMessage, OutboundSendResult, UpdateMessagingConnectorInput,
    UpsertThreadBindingInput, BINDING_KIND_CAPTAIN, BINDING_KIND_SESSION,
    MESSAGE_DIRECTION_INBOUND, MESSAGE_DIRECTION_OUTBOUND, PERMISSION_POLICY_INTERACTIVE,
    PERMISSION_POLICY_SAFE, PLATFORM_TELEGRAM,
};
use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::task_queue::{create_queued_task, get_queued_task, CreateQueuedTaskInput};

struct MockConnector {
    id: String,
    platform: String,
    token_seen: Option<String>,
    starts: Arc<AtomicUsize>,
    stops: Arc<AtomicUsize>,
}

#[async_trait]
impl MessagingConnector for MockConnector {
    fn connector_id(&self) -> &str {
        &self.id
    }

    fn platform(&self) -> &str {
        &self.platform
    }

    async fn start(&self) -> Result<(), String> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        self.stops.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: self.token_seen.is_some(),
            platform: self.platform.clone(),
            bot_id: Some("12345".to_string()),
            bot_username: Some("helix_test_bot".to_string()),
            display_name: Some("Helix Test Bot".to_string()),
            message: if self.token_seen.is_some() {
                "Connected to mock bot".to_string()
            } else {
                "Missing token".to_string()
            },
        })
    }

    async fn send_message(&self, _msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        Ok(OutboundSendResult {
            external_message_id: "ext-msg-1".to_string(),
        })
    }

    async fn edit_message(
        &self,
        _chat_id: &str,
        _message_id: &str,
        _text: &str,
        _buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        Ok(())
    }
}

async fn mcp_call(url: &str, bearer: &str, method: &str, params: Value) -> Value {
    let client = reqwest::Client::new();
    let resp = client
        .post(url)
        .bearer_auth(bearer)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params
        }))
        .send()
        .await
        .expect("mcp HTTP call failed");
    assert!(resp.status().is_success());
    resp.json::<Value>().await.expect("valid jsonrpc response")
}

#[tokio::test]
async fn connectors_crud_pairing_allowlist_bindings_links_and_origin_fields() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = Arc::new(SecretStore::ephemeral());

    let project = service::create_project(
        &db,
        "Connector Test Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let secret = secret_store
        .create_secret(&db, "TELEGRAM_BOT_TOKEN", "123456:ABC-DEF", "Test bot token")
        .await
        .unwrap();

    // 1. Create & update connector
    let created = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: "Telegram".to_string(),
            name: "My Telegram Bot".to_string(),
            enabled: true,
            token_secret_id: Some(secret.id.clone()),
            default_project_id: Some(project.id.clone()),
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: r#"{"mode":"polling"}"#.to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(created.platform, PLATFORM_TELEGRAM);
    assert_eq!(created.token_secret_id.as_deref(), Some(secret.id.as_str()));
    assert!(!created.forward_all_notifications);
    assert!(created.mirror_desktop_updates);

    let updated = update_connector(
        &db,
        &created.id,
        UpdateMessagingConnectorInput {
            name: Some("Primary Telegram Bot".to_string()),
            permission_policy: Some(PERMISSION_POLICY_SAFE.to_string()),
            forward_all_notifications: Some(true),
            mirror_desktop_updates: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.name, "Primary Telegram Bot");
    assert_eq!(updated.permission_policy, PERMISSION_POLICY_SAFE);
    assert!(updated.forward_all_notifications);
    assert!(!updated.mirror_desktop_updates);

    let all = list_connectors(&db).await.unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(get_connector(&db, &created.id).await.unwrap().id, created.id);

    // Secrets usage tracking includes connector reference
    let secret_summaries = service::list_secrets(&db, &secret_store).await.unwrap();
    let bot_summary = secret_summaries
        .iter()
        .find(|s| s.id == secret.id)
        .expect("secret summary found");
    assert!(
        bot_summary
            .used_by
            .iter()
            .any(|u| u.contains("Connector: Primary Telegram Bot")),
        "expected connector usage in {:?}",
        bot_summary.used_by
    );

    // 2. Pairing code & allowlist
    let pairing = create_pairing_code(&db, &created.id, Some(300))
        .await
        .unwrap();
    assert!(pairing.code.starts_with("HLX-"));
    assert!(!is_sender_allowed(&db, &created.id, "9001").await.unwrap());

    let paired_sender = consume_pairing_code(
        &db,
        None,
        &created.id,
        &pairing.code,
        "9001",
        Some("alice_tg".to_string()),
        Some("Alice".to_string()),
    )
    .await
    .unwrap();
    assert_eq!(paired_sender.platform_user_id, "9001");
    assert!(is_sender_allowed(&db, &created.id, "9001").await.unwrap());

    // Single-use enforcement
    let reuse_err = consume_pairing_code(
        &db,
        None,
        &created.id,
        &pairing.code,
        "9002",
        None,
        None,
    )
    .await;
    assert!(reuse_err.is_err());

    // Manual add, touch, list, remove
    let added = add_allowed_sender(
        &db,
        &created.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "9002".to_string(),
            platform_username: Some("bob_tg".to_string()),
            display_name: Some("Bob".to_string()),
            role: "admin".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(added.role, "admin");
    touch_allowed_sender(&db, &created.id, "9002").await.unwrap();
    assert_eq!(list_allowed_senders(&db, &created.id).await.unwrap().len(), 2);

    remove_allowed_sender(&db, &created.id, &added.id)
        .await
        .unwrap();
    assert_eq!(list_allowed_senders(&db, &created.id).await.unwrap().len(), 1);

    // 3. Session origin fields, thread bindings & message links
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Telegram Session".to_string(),
        None,
    )
    .await
    .unwrap();
    set_session_origin(&db, &session.id, &created.id, PLATFORM_TELEGRAM)
        .await
        .unwrap();
    let reloaded_session = service::get_session(&db, session.id.clone()).await.unwrap();
    assert_eq!(
        reloaded_session.origin_connector_id.as_deref(),
        Some(created.id.as_str())
    );
    assert_eq!(
        reloaded_session.origin_platform.as_deref(),
        Some(PLATFORM_TELEGRAM)
    );
    let sess_json = serde_json::to_value(&reloaded_session).unwrap();
    assert_eq!(sess_json["origin_connector_id"], created.id);
    assert_eq!(sess_json["origin_platform"], PLATFORM_TELEGRAM);

    let binding = upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: created.id.clone(),
            external_chat_id: "chat-42".to_string(),
            external_thread_id: None,
            session_id: session.id.clone(),
            binding_kind: Some(BINDING_KIND_SESSION.to_string()),
        },
    )
    .await
    .unwrap();
    assert_eq!(binding.session_id, session.id);
    assert!(!helix_core::captain::is_captain_session(&db, &session.id).await);

    let found_binding = get_thread_binding(&db, &created.id, "chat-42", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found_binding.id, binding.id);
    assert_eq!(
        get_thread_binding_by_session(&db, &session.id)
            .await
            .unwrap()
            .unwrap()
            .external_chat_id,
        "chat-42"
    );

    // Message links
    let msg = service::create_message(
        &db,
        session.id.clone(),
        "user".to_string(),
        "hello from telegram".to_string(),
        None,
    )
    .await
    .unwrap();
    let link = create_message_link(
        &db,
        CreateMessageLinkInput {
            connector_id: created.id.clone(),
            session_id: Some(session.id.clone()),
            message_id: Some(msg.id.clone()),
            external_chat_id: "chat-42".to_string(),
            external_message_id: "tg-msg-77".to_string(),
            direction: MESSAGE_DIRECTION_INBOUND.to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(link.direction, MESSAGE_DIRECTION_INBOUND);
    let _ = create_message_link(
        &db,
        CreateMessageLinkInput {
            connector_id: created.id.clone(),
            session_id: Some(session.id.clone()),
            message_id: None,
            external_chat_id: "chat-42".to_string(),
            external_message_id: "tg-msg-78".to_string(),
            direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        list_message_links_for_session(&db, &session.id, Some(10))
            .await
            .unwrap()
            .len(),
        2
    );
    let by_ext = find_message_link_by_external_id(&db, &created.id, "chat-42", "tg-msg-77")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(by_ext.message_id.as_deref(), Some(msg.id.as_str()));

    // 4. QueuedTask origin fields
    let task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Telegram queued task".to_string(),
            description: "Created from Telegram".to_string(),
            prompt: "Run tests".to_string(),
            priority: 1,
            execution_mode: "prompt".to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(false),
            max_retries: 1,
            source_provider: None,
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: Some(created.id.clone()),
            origin_platform: Some(PLATFORM_TELEGRAM.to_string()),
            render_markdown: false,
        },
    )
    .await
    .unwrap();
    let fetched_task = get_queued_task(&db, &task.id).await.unwrap();
    assert_eq!(
        fetched_task.origin_connector_id.as_deref(),
        Some(created.id.as_str())
    );
    assert_eq!(
        fetched_task.origin_platform.as_deref(),
        Some(PLATFORM_TELEGRAM)
    );
    let task_json = serde_json::to_value(&fetched_task).unwrap();
    assert_eq!(task_json["originConnectorId"], created.id);
    assert_eq!(task_json["originPlatform"], PLATFORM_TELEGRAM);

    // 5. Audit events
    let _ = record_connector_event(
        &db,
        None,
        &created.id,
        "inbound_message",
        "info",
        "Received message",
        json!({ "chatId": "chat-42" }),
    )
    .await
    .unwrap();
    let events = list_connector_events(&db, &created.id, Some(20))
        .await
        .unwrap();
    assert!(events.len() >= 2); // 'paired' + 'inbound_message'

    // Delete binding & connector
    delete_thread_binding(&db, &created.id, "chat-42", None)
        .await
        .unwrap();
    delete_connector(&db, &created.id).await.unwrap();
    assert!(list_connectors(&db).await.unwrap().is_empty());
}

#[tokio::test]
async fn connector_manager_lifecycle_and_secret_resolution() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = Arc::new(SecretStore::ephemeral());
    let acp = Arc::new(AcpSessionManager::with_secret_store(Arc::clone(&secret_store)));

    let starts = Arc::new(AtomicUsize::new(0));
    let stops = Arc::new(AtomicUsize::new(0));
    let starts_c = Arc::clone(&starts);
    let stops_c = Arc::clone(&stops);

    acp.connector_manager
        .register_factory(
            PLATFORM_TELEGRAM,
            Arc::new(move |ctx: ConnectorContext| {
                Ok(Arc::new(MockConnector {
                    id: ctx.record.id.clone(),
                    platform: ctx.record.platform.clone(),
                    token_seen: ctx.bot_token.map(|z| z.to_string()),
                    starts: Arc::clone(&starts_c),
                    stops: Arc::clone(&stops_c),
                }))
            }),
        )
        .await;

    let secret = secret_store
        .create_secret(&db, "TG_BOT_KEY", "999:SECRET_TOKEN", "")
        .await
        .unwrap();

    let conn = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Bot Alpha".to_string(),
            enabled: true,
            token_secret_id: Some(secret.id.clone()),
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

    // Token resolution by secret ID
    let resolved = acp
        .connector_manager
        .resolve_bot_token(&db, &secret_store, &conn)
        .await
        .unwrap()
        .expect("token resolved");
    assert_eq!(resolved.as_str(), "999:SECRET_TOKEN");

    // Start connector
    let status = acp
        .connector_manager
        .start_connector(&db, Arc::clone(&secret_store), &conn.id, None)
        .await
        .unwrap();
    assert_eq!(status.state, ConnectorRuntimeState::Connected);
    assert_eq!(starts.load(Ordering::SeqCst), 1);

    // Test connection updates bot_username in status map
    let test_res = acp
        .connector_manager
        .test_connector(&db, Arc::clone(&secret_store), &conn.id, None)
        .await
        .unwrap();
    assert!(test_res.ok);
    assert_eq!(test_res.bot_username.as_deref(), Some("helix_test_bot"));

    let statuses = acp.connector_manager.list_statuses(&db).await.unwrap();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].state, ConnectorRuntimeState::Connected);
    assert_eq!(
        statuses[0].bot_username.as_deref(),
        Some("helix_test_bot")
    );

    // Stop connector
    let stopped = acp
        .connector_manager
        .stop_connector(&db, &conn.id, None)
        .await
        .unwrap();
    assert_eq!(stopped.state, ConnectorRuntimeState::Stopped);
    assert_eq!(stops.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn app_control_task_tools_and_dispatcher_auto_enable() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = Arc::new(AcpSessionManager::default());

    // Keep global App Control DISABLED
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: false,
            workspace_actions_enabled: false,
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "Dispatcher Workspace".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let conn = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Dispatcher Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: Some(project.id.clone()),
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .unwrap();

    // Create a normal session and a Dispatcher-flagged standalone session
    let normal_session =
        service::create_session(&db, None, "Normal Chat".to_string(), None)
            .await
            .unwrap();
    let dispatcher_session = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Captain".to_string(),
        None,
        None,
        Some(helix_core::models::SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();
    set_session_origin(&db, &dispatcher_session.id, &conn.id, PLATFORM_TELEGRAM)
        .await
        .unwrap();
    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: conn.id.clone(),
            external_chat_id: "dm-100".to_string(),
            external_thread_id: None,
            session_id: dispatcher_session.id.clone(),
            binding_kind: Some(BINDING_KIND_CAPTAIN.to_string()),
        },
    )
    .await
    .unwrap();

    assert!(helix_core::captain::is_captain_session(&db, &dispatcher_session.id).await);
    assert!(!helix_core::captain::is_captain_session(&db, &normal_session.id).await);

    // resolve_app_control_mcp_descriptor returns None for normal session, Some for Dispatcher!
    let normal_desc = service::resolve_app_control_mcp_descriptor(
        &db,
        &acp,
        &normal_session.id,
        None,
        true,
    )
    .await;
    assert!(normal_desc.is_none());

    let dispatcher_desc = service::resolve_app_control_mcp_descriptor(
        &db,
        &acp,
        &dispatcher_session.id,
        None,
        true,
    )
    .await;
    assert!(dispatcher_desc.is_some());

    // Start AppControlMcpServer directly to exercise tools/list and tools/call
    let srv = AppControlMcpServer::start_with_acp(
        db.clone(),
        acp.app_control.clone(),
        Arc::downgrade(&acp),
        None,
    )
    .await
    .unwrap();

    let dispatcher_url = srv.url_for_session(&dispatcher_session.id);
    let normal_url = srv.url_for_session(&normal_session.id);
    let bearer = srv.bearer_token();

    // 1. tools/list for Dispatcher exposes workspace + task-queue tools (and NOT UI shell tools)
    let list_resp = mcp_call(&dispatcher_url, bearer, "tools/list", json!({})).await;
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    let tool_names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"app_enqueue_task"));
    assert!(tool_names.contains(&"app_list_tasks"));
    assert!(tool_names.contains(&"app_cancel_task"));
    assert!(tool_names.contains(&"app_list_projects"));
    assert!(!tool_names.contains(&"app_set_theme"));

    // 2. Normal session is blocked from calling app_list_tasks when global App Control is disabled
    let blocked = mcp_call(
        &normal_url,
        bearer,
        "tools/call",
        json!({ "name": "app_list_tasks", "arguments": {} }),
    )
    .await;
    assert_eq!(blocked["result"]["isError"], true);
    let blocked_text = blocked["result"]["content"][0]["text"].as_str().unwrap();
    assert!(blocked_text.contains("APP_CONTROL_DISABLED"));

    // 3. Dispatcher session is blocked from UI shell tool app_set_theme when global App Control is disabled
    let ui_blocked = mcp_call(
        &dispatcher_url,
        bearer,
        "tools/call",
        json!({ "name": "app_set_theme", "arguments": { "theme": "dark" } }),
    )
    .await;
    assert_eq!(ui_blocked["result"]["isError"], true);

    // 4. Dispatcher session can enqueue, list, and cancel tasks even with global App Control off!
    let enqueue_resp = mcp_call(
        &dispatcher_url,
        bearer,
        "tools/call",
        json!({
            "name": "app_enqueue_task",
            "arguments": {
                "projectName": "Dispatcher Workspace",
                "title": "Fix login bug",
                "prompt": "Investigate and fix login issue",
                "priority": 5
            }
        }),
    )
    .await;
    assert!(enqueue_resp["result"]["isError"].is_null());
    let enqueue_payload: Value =
        serde_json::from_str(enqueue_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(enqueue_payload["ok"], true);
    let task_id = enqueue_payload["data"]["task"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(enqueue_payload["data"]["task"]["originConnectorId"], conn.id);
    assert_eq!(
        enqueue_payload["data"]["task"]["originPlatform"],
        PLATFORM_TELEGRAM
    );
    assert_eq!(
        enqueue_payload["data"]["task"]["renderMarkdown"],
        true,
        "app_enqueue_task (agent/MCP path) must flag the prompt for markdown"
    );

    // List tasks
    let list_tasks_resp = mcp_call(
        &dispatcher_url,
        bearer,
        "tools/call",
        json!({
            "name": "app_list_tasks",
            "arguments": { "projectId": project.id, "status": "queued" }
        }),
    )
    .await;
    let list_payload: Value =
        serde_json::from_str(list_tasks_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(list_payload["ok"], true);
    assert_eq!(list_payload["data"]["total"], 1);
    assert_eq!(list_payload["data"]["tasks"][0]["id"], task_id);

    // Cancel task
    let cancel_resp = mcp_call(
        &dispatcher_url,
        bearer,
        "tools/call",
        json!({
            "name": "app_cancel_task",
            "arguments": { "taskId": task_id }
        }),
    )
    .await;
    let cancel_payload: Value =
        serde_json::from_str(cancel_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(cancel_payload["ok"], true);
    assert_eq!(cancel_payload["data"]["task"]["status"], "cancelled");
}

#[tokio::test]
async fn connectors_optional_fk_fields_normalize_empty_and_whitespace_to_null() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = Arc::new(SecretStore::ephemeral());

    let project = service::create_project(
        &db,
        "FK Test Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let agent = service::create_agent_connection(
        &db,
        "FK Test Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let secret = secret_store
        .create_secret(&db, "fk-bot-token", "123456:SECRET", "Bot token")
        .await
        .unwrap();

    // 1. Create with empty & whitespace-only optional FK fields -> stored as SQL NULL
    let created = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Blank Optional Fields Bot".to_string(),
            enabled: false,
            token_secret_id: Some("   ".to_string()),
            default_project_id: Some("".to_string()),
            default_agent_connection_id: Some(" \t\n ".to_string()),
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create with blank optional fields should succeed");
    assert_eq!(created.token_secret_id, None);
    assert_eq!(created.default_project_id, None);
    assert_eq!(created.default_agent_connection_id, None);

    // 2. JSON deserialization with omitted / null / "" / "   " optional FK fields
    let create_from_json: CreateMessagingConnectorInput = serde_json::from_value(json!({
        "platform": "telegram",
        "name": "JSON Blank Bot",
        "enabled": false,
        "tokenSecretId": "",
        "defaultProjectId": "   ",
        "defaultAgentConnectionId": null
    }))
    .unwrap();
    let created_json = create_connector(&db, create_from_json)
        .await
        .expect("create from JSON with empty/null optional fields should succeed");
    assert_eq!(created_json.token_secret_id, None);
    assert_eq!(created_json.default_project_id, None);
    assert_eq!(created_json.default_agent_connection_id, None);

    // 3. Populate valid FK values via update
    let populated = update_connector(
        &db,
        &created.id,
        UpdateMessagingConnectorInput {
            token_secret_id: Some(Some(secret.id.clone())),
            default_project_id: Some(Some(project.id.clone())),
            default_agent_connection_id: Some(Some(agent.id.clone())),
            ..Default::default()
        },
    )
    .await
    .expect("update with valid FK IDs should succeed");
    assert_eq!(populated.token_secret_id.as_deref(), Some(secret.id.as_str()));
    assert_eq!(
        populated.default_project_id.as_deref(),
        Some(project.id.as_str())
    );
    assert_eq!(
        populated.default_agent_connection_id.as_deref(),
        Some(agent.id.as_str())
    );

    // 4. Omitted fields in JSON patch preserve existing values
    let partial_patch: UpdateMessagingConnectorInput = serde_json::from_value(json!({
        "name": "Renamed Bot"
    }))
    .unwrap();
    let preserved = update_connector(&db, &created.id, partial_patch)
        .await
        .expect("partial update should preserve optional FKs");
    assert_eq!(preserved.name, "Renamed Bot");
    assert_eq!(preserved.token_secret_id.as_deref(), Some(secret.id.as_str()));
    assert_eq!(
        preserved.default_project_id.as_deref(),
        Some(project.id.as_str())
    );
    assert_eq!(
        preserved.default_agent_connection_id.as_deref(),
        Some(agent.id.as_str())
    );

    // 5. Clearing via null, "", and "   " in JSON patch sets SQL NULL without FK error
    let clear_patch: UpdateMessagingConnectorInput = serde_json::from_value(json!({
        "tokenSecretId": "",
        "defaultProjectId": "   ",
        "defaultAgentConnectionId": null
    }))
    .unwrap();
    let cleared = update_connector(&db, &created.id, clear_patch)
        .await
        .expect("clearing optional FKs should store NULL");
    assert_eq!(cleared.token_secret_id, None);
    assert_eq!(cleared.default_project_id, None);
    assert_eq!(cleared.default_agent_connection_id, None);
}

#[tokio::test]
async fn connectors_resolve_token_secret_refs_and_validate_foreign_keys() {
    let db = init_memory_db().await.expect("init memory db");
    let secret_store = Arc::new(SecretStore::ephemeral());

    let secret = secret_store
        .create_secret(&db, "Telegram-Work-Bot-Token", "99999:XYZ", "Bot token")
        .await
        .unwrap();

    // 1. Secret name (case-insensitive) resolves to secrets.id on create
    let created_by_name = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Name Lookup Bot".to_string(),
            enabled: false,
            token_secret_id: Some("telegram-work-bot-token".to_string()),
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create with secret name should resolve to secret.id");
    assert_eq!(
        created_by_name.token_secret_id.as_deref(),
        Some(secret.id.as_str())
    );

    // 2. {{secret:name}} syntax resolves to secrets.id on update, and empty ref clears to NULL
    let updated_by_ref = update_connector(
        &db,
        &created_by_name.id,
        UpdateMessagingConnectorInput {
            token_secret_id: Some(Some("{{secret:TELEGRAM-WORK-BOT-TOKEN}}".to_string())),
            ..Default::default()
        },
    )
    .await
    .expect("update with {{secret:...}} ref should resolve to secret.id");
    assert_eq!(
        updated_by_ref.token_secret_id.as_deref(),
        Some(secret.id.as_str())
    );

    let cleared_empty_ref = update_connector(
        &db,
        &created_by_name.id,
        UpdateMessagingConnectorInput {
            token_secret_id: Some(Some("{{secret:   }}".to_string())),
            ..Default::default()
        },
    )
    .await
    .expect("empty {{secret:   }} ref should normalize to NULL");
    assert_eq!(cleared_empty_ref.token_secret_id, None);

    // 3. Invalid / non-existent FK references return clear validation errors instead of SQLite 787
    let bad_secret_err = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Bad Secret Bot".to_string(),
            enabled: false,
            token_secret_id: Some("missing-secret-name".to_string()),
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert!(
        bad_secret_err.contains("Bot token secret 'missing-secret-name' was not found"),
        "unexpected error: {}",
        bad_secret_err
    );

    let bad_project_err = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Bad Project Bot".to_string(),
            enabled: false,
            token_secret_id: None,
            default_project_id: Some("nonexistent-project".to_string()),
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert!(
        bad_project_err.contains("Default project 'nonexistent-project' was not found"),
        "unexpected error: {}",
        bad_project_err
    );

    let bad_agent_err = update_connector(
        &db,
        &created_by_name.id,
        UpdateMessagingConnectorInput {
            default_agent_connection_id: Some(Some("nonexistent-agent".to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(
        bad_agent_err.contains("Default agent connection 'nonexistent-agent' was not found"),
        "unexpected error: {}",
        bad_agent_err
    );
}
