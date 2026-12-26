use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::{init_memory_db, Db};
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server_with_db() -> (String, String, Db) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [42u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db.clone(), acp_manager);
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
    (base_url, token, db)
}

async fn start_test_server() -> (String, String) {
    let (base_url, token, _) = start_test_server_with_db().await;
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
        .header("X-Helix-Device-Id", "test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap();
    (status, body)
}

async fn rpc(client: &reqwest::Client, base_url: &str, token: &str, cmd: &str, args: Value) -> Value {
    let (status, body) = rpc_raw(client, base_url, token, cmd, args).await;
    assert!(status.is_success(), "RPC {} failed ({}): {}", cmd, status, body);
    body
}

#[tokio::test]
async fn secrets_rpc_never_exposes_plaintext() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    let info = rpc(&client, &base_url, &token, "get_secret_store_info", json!({})).await;
    assert_eq!(info["backend"], "ephemeral");

    let created = rpc(
        &client,
        &base_url,
        &token,
        "create_secret",
        json!({
            "name": "hermes-api-key",
            "value": "super-secret-xyz",
            "description": "Hermes gateway token"
        }),
    )
    .await;
    let created_str = created.to_string();
    assert!(!created_str.contains("super-secret-xyz"));
    assert_eq!(created["name"], "hermes-api-key");
    let secret_id = created["id"].as_str().unwrap().to_string();

    let listed = rpc(&client, &base_url, &token, "list_secrets", json!({})).await;
    assert!(!listed.to_string().contains("super-secret-xyz"));
    assert_eq!(listed.as_array().unwrap().len(), 1);

    let rotated = rpc(
        &client,
        &base_url,
        &token,
        "upsert_secret",
        json!({
            "name": "hermes-api-key",
            "value": "rotated-secret-999"
        }),
    )
    .await;
    assert!(!rotated.to_string().contains("rotated-secret-999"));
    assert_eq!(rotated["id"], secret_id);

    let updated = rpc(
        &client,
        &base_url,
        &token,
        "update_secret",
        json!({
            "id": secret_id,
            "description": "Rotated token"
        }),
    )
    .await;
    assert_eq!(updated["description"], "Rotated token");

    rpc(
        &client,
        &base_url,
        &token,
        "delete_secret",
        json!({ "id": secret_id }),
    )
    .await;

    let listed_after = rpc(&client, &base_url, &token, "list_secrets", json!({})).await;
    assert_eq!(listed_after.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn secrets_access_config_project_override_and_permission_rules_rpc() {
    let (base_url, token, db) = start_test_server_with_db().await;
    let client = reqwest::Client::new();

    // 1. Global SecretsAccessConfig defaults to enabled = false
    let initial_cfg = rpc(&client, &base_url, &token, "get_secrets_access_config", json!({})).await;
    assert_eq!(initial_cfg, json!({ "enabled": false }));

    // 2. save_secrets_access_config persists enabled = true and enabled = false
    let saved_on = rpc(
        &client,
        &base_url,
        &token,
        "save_secrets_access_config",
        json!({ "config": { "enabled": true } }),
    )
    .await;
    assert_eq!(saved_on, json!({ "enabled": true }));

    let fetched_on = rpc(&client, &base_url, &token, "get_secrets_access_config", json!({})).await;
    assert_eq!(fetched_on, json!({ "enabled": true }));

    let saved_off = rpc(
        &client,
        &base_url,
        &token,
        "save_secrets_access_config",
        json!({ "config": { "enabled": false } }),
    )
    .await;
    assert_eq!(saved_off, json!({ "enabled": false }));

    // 3. update_project_secrets_access sets enabled / disabled / null and rejects invalid modes
    let project = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Secrets RPC Project",
            "description": "",
            "instructions": "",
            "workingDir": ""
        }),
    )
    .await;
    let project_id = project["id"].as_str().unwrap().to_string();
    assert!(project["secrets_access_mode"].is_null());

    let proj_enabled = rpc(
        &client,
        &base_url,
        &token,
        "update_project_secrets_access",
        json!({
            "projectId": project_id,
            "secretsAccessMode": "enabled"
        }),
    )
    .await;
    assert_eq!(proj_enabled["secrets_access_mode"], "enabled");

    let proj_disabled = rpc(
        &client,
        &base_url,
        &token,
        "update_project_secrets_access",
        json!({
            "projectId": project_id,
            "secretsAccessMode": "disabled"
        }),
    )
    .await;
    assert_eq!(proj_disabled["secrets_access_mode"], "disabled");

    let proj_inherit = rpc(
        &client,
        &base_url,
        &token,
        "update_project_secrets_access",
        json!({
            "projectId": project_id,
            "secretsAccessMode": null
        }),
    )
    .await;
    assert!(proj_inherit["secrets_access_mode"].is_null());

    let (bad_status, bad_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_project_secrets_access",
        json!({
            "projectId": project_id,
            "secretsAccessMode": "always"
        }),
    )
    .await;
    assert!(
        !bad_status.is_success(),
        "Expected invalid secretsAccessMode to fail, got {} ({})",
        bad_status,
        bad_body
    );
    assert!(
        bad_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("Invalid secrets_access_mode"),
        "Unexpected error body: {}",
        bad_body
    );

    // 4. list_secret_permission_rules returns only secret:* rules
    let empty_rules = rpc(
        &client,
        &base_url,
        &token,
        "list_secret_permission_rules",
        json!({}),
    )
    .await;
    assert_eq!(empty_rules.as_array().unwrap().len(), 0);

    let now = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind("rule-secret-global")
    .bind("global")
    .bind(Option::<String>::None)
    .bind("secret:github_token")
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind("rule-secret-project")
    .bind("project")
    .bind(Some(&project_id))
    .bind("secret:deploy_key")
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind("rule-non-secret")
    .bind("global")
    .bind(Option::<String>::None)
    .bind("bash")
    .bind(now)
    .execute(&db)
    .await
    .unwrap();

    let secret_rules = rpc(
        &client,
        &base_url,
        &token,
        "list_secret_permission_rules",
        json!({}),
    )
    .await;
    let rules_arr = secret_rules.as_array().unwrap();
    assert_eq!(rules_arr.len(), 2);
    let rule_tools: Vec<&str> = rules_arr
        .iter()
        .map(|r| r["tool_name"].as_str().unwrap())
        .collect();
    assert!(rule_tools.contains(&"secret:github_token"));
    assert!(rule_tools.contains(&"secret:deploy_key"));
    assert!(!rule_tools.contains(&"bash"));

    // Deleting one secret permission rule via RPC removes it from list_secret_permission_rules
    rpc(
        &client,
        &base_url,
        &token,
        "delete_permission_rule",
        json!({ "id": "rule-secret-global" }),
    )
    .await;

    let remaining_rules = rpc(
        &client,
        &base_url,
        &token,
        "list_secret_permission_rules",
        json!({}),
    )
    .await;
    let remaining_arr = remaining_rules.as_array().unwrap();
    assert_eq!(remaining_arr.len(), 1);
    assert_eq!(remaining_arr[0]["id"], "rule-secret-project");
}
