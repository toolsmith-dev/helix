use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::connectors::{
    record_connector_event, ConnectorContext, ConnectorTestResult, MessagingConnector,
    OutboundActionButton, OutboundMessage, OutboundSendResult, PLATFORM_TELEGRAM,
};
use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

struct StubTelegramConnector {
    id: String,
    has_token: bool,
}

#[async_trait]
impl MessagingConnector for StubTelegramConnector {
    fn connector_id(&self) -> &str {
        &self.id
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
            ok: self.has_token,
            platform: PLATFORM_TELEGRAM.to_string(),
            bot_id: Some("777".to_string()),
            bot_username: Some("helix_rpc_bot".to_string()),
            display_name: Some("Helix RPC Bot".to_string()),
            message: "Stub test ok".to_string(),
        })
    }

    async fn send_message(&self, _msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        Ok(OutboundSendResult {
            external_message_id: "1".to_string(),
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

async fn rpc_call(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    command: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{base}/api/rpc/{command}"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-dev")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "RPC {command} failed ({status}): {text}"
    );
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

#[tokio::test]
async fn rpc_messaging_connectors_all_11_commands_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let token = "test-connectors-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let acp = Arc::new(AcpSessionManager::default());
    acp.connector_manager
        .register_factory(
            PLATFORM_TELEGRAM,
            Arc::new(|ctx: ConnectorContext| {
                Ok(Arc::new(StubTelegramConnector {
                    id: ctx.record.id.clone(),
                    has_token: ctx.bot_token.is_some(),
                }))
            }),
        )
        .await;

    let secret = acp
        .secret_store
        .create_secret(&db, "RPC_TG_BOT_TOKEN", "111:TEST_TOKEN", "Telegram token")
        .await
        .unwrap();

    let state = ServerState::with_shared(db.clone(), Arc::clone(&acp));
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. list_messaging_connectors (initially empty)
    let list_initial = rpc_call(&client, &base, token, "list_messaging_connectors", json!({})).await;
    assert_eq!(list_initial.as_array().unwrap().len(), 0);

    // 2. create_messaging_connector
    let created = rpc_call(
        &client,
        &base,
        token,
        "create_messaging_connector",
        json!({
            "input": {
                "platform": "telegram",
                "name": "RPC Telegram Bot",
                "enabled": true,
                "tokenSecretId": secret.id,
                "permissionPolicy": "interactive",
                "forwardAllNotifications": false,
                "mirrorDesktopUpdates": true,
                "configJson": "{}"
            }
        }),
    )
    .await;
    let connector_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["name"], "RPC Telegram Bot");
    assert_eq!(created["platform"], "telegram");

    // 3. list_connector_statuses (started automatically because factory is registered & enabled)
    let statuses = rpc_call(&client, &base, token, "list_connector_statuses", json!({})).await;
    let status_arr = statuses.as_array().unwrap();
    assert_eq!(status_arr.len(), 1);
    assert_eq!(status_arr[0]["connectorId"], connector_id);
    assert_eq!(status_arr[0]["state"], "connected");

    // 4. test_messaging_connector
    let test_res = rpc_call(
        &client,
        &base,
        token,
        "test_messaging_connector",
        json!({ "id": connector_id }),
    )
    .await;
    assert_eq!(test_res["ok"], true);
    assert_eq!(test_res["botUsername"], "helix_rpc_bot");

    // 5. update_messaging_connector
    let updated = rpc_call(
        &client,
        &base,
        token,
        "update_messaging_connector",
        json!({
            "id": connector_id,
            "input": {
                "name": "Updated Telegram Bot",
                "permissionPolicy": "safe",
                "forwardAllNotifications": true,
                "enabled": false
            }
        }),
    )
    .await;
    assert_eq!(updated["name"], "Updated Telegram Bot");
    assert_eq!(updated["permissionPolicy"], "safe");
    assert_eq!(updated["forwardAllNotifications"], true);
    assert_eq!(updated["enabled"], false);

    // Status should now be stopped after disabling
    let statuses_after_disable =
        rpc_call(&client, &base, token, "list_connector_statuses", json!({})).await;
    assert_eq!(statuses_after_disable[0]["state"], "stopped");

    // 6. start_connector_pairing
    let pairing = rpc_call(
        &client,
        &base,
        token,
        "start_connector_pairing",
        json!({ "connectorId": connector_id, "ttlSeconds": 180 }),
    )
    .await;
    assert!(pairing["code"].as_str().unwrap().starts_with("HLX-"));

    // 7. add_connector_allowed_sender
    let sender = rpc_call(
        &client,
        &base,
        token,
        "add_connector_allowed_sender",
        json!({
            "connectorId": connector_id,
            "input": {
                "platformUserId": "5551234",
                "platformUsername": "justin_tg",
                "displayName": "Justin",
                "role": "admin"
            }
        }),
    )
    .await;
    let sender_id = sender["id"].as_str().unwrap().to_string();
    assert_eq!(sender["platformUserId"], "5551234");

    // 8. list_connector_allowed_senders
    let senders = rpc_call(
        &client,
        &base,
        token,
        "list_connector_allowed_senders",
        json!({ "connectorId": connector_id }),
    )
    .await;
    assert_eq!(senders.as_array().unwrap().len(), 1);

    // 9. remove_connector_allowed_sender
    let _ = rpc_call(
        &client,
        &base,
        token,
        "remove_connector_allowed_sender",
        json!({ "connectorId": connector_id, "senderId": sender_id }),
    )
    .await;
    let senders_after = rpc_call(
        &client,
        &base,
        token,
        "list_connector_allowed_senders",
        json!({ "connectorId": connector_id }),
    )
    .await;
    assert_eq!(senders_after.as_array().unwrap().len(), 0);

    // 10. list_connector_events
    let _ = record_connector_event(
        &db,
        None,
        &connector_id,
        "test_event",
        "info",
        "Test audit entry",
        json!({ "ok": true }),
    )
    .await
    .unwrap();
    let events = rpc_call(
        &client,
        &base,
        token,
        "list_connector_events",
        json!({ "connectorId": connector_id, "limit": 20 }),
    )
    .await;
    assert!(events.as_array().unwrap().len() >= 1);

    // 11. delete_messaging_connector
    let _ = rpc_call(
        &client,
        &base,
        token,
        "delete_messaging_connector",
        json!({ "id": connector_id }),
    )
    .await;
    let list_final = rpc_call(&client, &base, token, "list_messaging_connectors", json!({})).await;
    assert_eq!(list_final.as_array().unwrap().len(), 0);

    server.abort();
}
