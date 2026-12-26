use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [9u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db, acp_manager);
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
            "deviceId": "pr-filter-test-device",
            "deviceName": "PrFilterTest"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token)
}

async fn rpc_raw(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> (reqwest::StatusCode, Value) {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "pr-filter-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
async fn pr_filter_preferences_rpc_round_trip() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Initial view state is null and presets list is empty
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pr_view_state",
        json!({ "scopeKey": "inbox" }),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    assert!(body.is_null());

    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_pr_filter_presets",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "unexpected status {}: {}", status, body);
    assert_eq!(body.as_array().unwrap().len(), 0);

    // 2. Create preset
    let (status, created) = rpc_raw(
        &client,
        &base_url,
        &token,
        "create_pr_filter_preset",
        json!({
            "name": "Needs Review",
            "filters": {
                "queue": "to_review",
                "stateFilter": "open",
                "projectFilter": "all",
                "providerFilter": "github",
                "ciFilter": "passing",
                "reviewFilter": "pending",
                "authorFilter": "alice",
                "labelFilter": "backend",
                "search": "auth",
                "sortMode": "updated",
                "groupMode": "project",
                "density": "compact"
            }
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        created
    );
    let preset_id = created["id"].as_str().expect("preset id").to_string();
    assert_eq!(created["name"], "Needs Review");
    assert_eq!(created["filters"]["queue"], "to_review");
    assert_eq!(created["filters"]["providerFilter"], "github");
    assert_eq!(created["filters"]["density"], "compact");
    assert!(created["createdAt"].is_string());
    assert!(created["updatedAt"].is_string());

    // 3. Duplicate preset name rejected (case-insensitive)
    let (status, dup_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "create_pr_filter_preset",
        json!({
            "name": "needs review",
            "filters": {}
        }),
    )
    .await;
    assert!(!status.is_success());
    assert!(dup_body["error"]
        .as_str()
        .unwrap_or("")
        .contains("already exists"));

    // 4. Update preset
    let (status, updated) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_pr_filter_preset",
        json!({
            "id": preset_id,
            "name": "Urgent Reviews",
            "filters": {
                "queue": "needs_action",
                "ciFilter": "failing",
                "density": "comfortable"
            }
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        updated
    );
    assert_eq!(updated["name"], "Urgent Reviews");
    assert_eq!(updated["filters"]["queue"], "needs_action");
    assert_eq!(updated["filters"]["ciFilter"], "failing");
    assert_eq!(updated["filters"]["stateFilter"], "open");

    // 5. List presets returns the updated preset
    let (status, list_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "list_pr_filter_presets",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    let presets = list_body.as_array().unwrap();
    assert_eq!(presets.len(), 1);
    assert_eq!(presets[0]["id"], preset_id);
    assert_eq!(presets[0]["name"], "Urgent Reviews");

    // 6. Save view state referencing the preset
    let (status, saved_state) = rpc_raw(
        &client,
        &base_url,
        &token,
        "save_pr_view_state",
        json!({
            "scopeKey": "inbox",
            "filters": {
                "queue": "needs_action",
                "ciFilter": "failing",
                "search": "hotfix"
            },
            "activePresetId": preset_id
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "unexpected status {}: {}",
        status,
        saved_state
    );
    assert_eq!(saved_state["scopeKey"], "inbox");
    assert_eq!(saved_state["activePresetId"], preset_id);
    assert_eq!(saved_state["filters"]["search"], "hotfix");
    assert!(saved_state["updatedAt"].is_string());

    // 7. Delete preset and confirm view state activePresetId becomes null (ON DELETE SET NULL)
    let (status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "delete_pr_filter_preset",
        json!({ "id": preset_id }),
    )
    .await;
    assert!(status.is_success());

    let (status, reloaded_state) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_pr_view_state",
        json!({ "scopeKey": "inbox" }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(reloaded_state["scopeKey"], "inbox");
    assert!(reloaded_state["activePresetId"].is_null());
    assert_eq!(reloaded_state["filters"]["search"], "hotfix");

    // 8. Missing required args validation
    let (status, err_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "save_pr_view_state",
        json!({ "scopeKey": "inbox" }),
    )
    .await;
    assert!(!status.is_success());
    assert!(err_body["error"].as_str().unwrap_or("").contains("filters"));
}
