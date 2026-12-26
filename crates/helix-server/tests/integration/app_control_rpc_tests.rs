use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

struct TestSink {
    tx: tokio::sync::mpsc::UnboundedSender<(String, Value)>,
}

impl EventSink for TestSink {
    fn emit(&self, event: &str, payload: Value) {
        let _ = self.tx.send((event.to_string(), payload));
    }
}

async fn start_test_server() -> (String, String, Arc<AcpSessionManager>) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db, Arc::clone(&acp_manager));
    let code = state.auth.generate_pairing_code().await.code;

    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let base_url = format!("http://{}", addr);
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "test-device",
            "deviceName": "Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, acp_manager)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "RPC {} failed: {}",
        cmd,
        resp.status()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn app_control_config_and_respond_rpc_endpoints() {
    let (base_url, token, acp_manager) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Default config is disabled (including workspaceActionsEnabled)
    let cfg = rpc(
        &client,
        &base_url,
        &token,
        "get_app_control_config",
        json!({}),
    )
    .await;
    assert_eq!(cfg["enabled"], false);
    assert_eq!(cfg["workspaceActionsEnabled"], false);

    // 2. Enable via update_app_control_config (legacy payload without workspaceActionsEnabled defaults to false)
    let updated = rpc(
        &client,
        &base_url,
        &token,
        "update_app_control_config",
        json!({ "config": { "enabled": true } }),
    )
    .await;
    assert_eq!(updated["enabled"], true);
    assert_eq!(updated["workspaceActionsEnabled"], false);

    let reloaded = rpc(
        &client,
        &base_url,
        &token,
        "get_app_control_config",
        json!({}),
    )
    .await;
    assert_eq!(reloaded["enabled"], true);
    assert_eq!(reloaded["workspaceActionsEnabled"], false);

    // 2b. Enable workspaceActionsEnabled and verify round-trip persistence
    let ws_enabled = rpc(
        &client,
        &base_url,
        &token,
        "update_app_control_config",
        json!({ "config": { "enabled": true, "workspaceActionsEnabled": true } }),
    )
    .await;
    assert_eq!(ws_enabled["enabled"], true);
    assert_eq!(ws_enabled["workspaceActionsEnabled"], true);

    let ws_reloaded = rpc(
        &client,
        &base_url,
        &token,
        "get_app_control_config",
        json!({}),
    )
    .await;
    assert_eq!(ws_reloaded["enabled"], true);
    assert_eq!(ws_reloaded["workspaceActionsEnabled"], true);

    // 2c. Disable workspaceActionsEnabled while keeping enabled=true
    let ws_disabled = rpc(
        &client,
        &base_url,
        &token,
        "update_app_control_config",
        json!({ "config": { "enabled": true, "workspaceActionsEnabled": false } }),
    )
    .await;
    assert_eq!(ws_disabled["enabled"], true);
    assert_eq!(ws_disabled["workspaceActionsEnabled"], false);

    let ws_disabled_reloaded = rpc(
        &client,
        &base_url,
        &token,
        "get_app_control_config",
        json!({}),
    )
    .await;
    assert_eq!(ws_disabled_reloaded["enabled"], true);
    assert_eq!(ws_disabled_reloaded["workspaceActionsEnabled"], false);

    // 3. Dispatch a request and resolve it via POST /api/rpc/respond_app_control
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let sink: Arc<dyn EventSink> = Arc::new(TestSink { tx });
    let mgr = Arc::clone(&acp_manager.app_control);

    let dispatch_handle = tokio::spawn(async move {
        mgr.dispatch(
            &sink,
            Some("sess-rpc-1".to_string()),
            "app_set_theme",
            json!({ "theme": "dark" }),
        )
        .await
    });

    let (event_name, payload) = rx.recv().await.expect("app-control-request event");
    assert_eq!(event_name, "app-control-request");
    let request_id = payload["requestId"].as_str().unwrap().to_string();

    let ack = rpc(
        &client,
        &base_url,
        &token,
        "respond_app_control",
        json!({
            "requestId": request_id,
            "ok": true,
            "result": { "theme": "dark", "requested": "dark" },
            "errorCode": null,
            "errorMessage": null
        }),
    )
    .await;
    assert_eq!(ack, Value::Null);

    let dispatch_res = dispatch_handle
        .await
        .unwrap()
        .expect("dispatch should succeed");
    assert_eq!(dispatch_res["theme"], "dark");

    // 4. Duplicate/unknown respond_app_control is idempotent
    let dup = rpc(
        &client,
        &base_url,
        &token,
        "respond_app_control",
        json!({
            "requestId": request_id,
            "ok": true,
            "result": null,
            "errorCode": null,
            "errorMessage": null
        }),
    )
    .await;
    assert_eq!(dup, Value::Null);
}
