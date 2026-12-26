use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let unique = format!(
            "{}-{}",
            prefix,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [7u8; 32],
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
            "deviceId": "skills-test-device",
            "deviceName": "Skills Test"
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
        .header("X-Helix-Device-Id", "skills-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "RPC {} failed with {}: {}",
        cmd,
        resp.status(),
        resp.text().await.unwrap_or_default()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn agent_skills_rpc_requires_auth_and_round_trips() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Unauthenticated request is rejected
    let unauth = client
        .post(format!("{}/api/rpc/list_agent_skills", base_url))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Create a project pointing at a temp working directory
    let temp_proj = TempDir::new("helix-rpc-skills");
    let project = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Skills RPC Project",
            "description": "Test project",
            "instructions": "",
            "workingDir": temp_proj.path.to_string_lossy()
        }),
    )
    .await;
    let project_id = project["id"].as_str().unwrap().to_string();

    // Save a project-scoped agent skill via RPC
    let saved = rpc(
        &client,
        &base_url,
        &token,
        "save_agent_skill",
        json!({
            "input": {
                "scope": "project",
                "projectId": project_id,
                "name": "rpc-audit",
                "description": "Audit API handlers for auth and validation",
                "body": "# RPC Audit\n\nCheck all handlers.",
                "license": "Apache-2.0",
                "paths": ["crates/helix-server/**"],
                "disableModelInvocation": false
            }
        }),
    )
    .await;
    assert_eq!(saved["skillKey"], "project:agents:rpc-audit");
    assert_eq!(saved["name"], "rpc-audit");
    assert_eq!(saved["isWritable"], true);
    assert_eq!(saved["enabled"], true);
    assert!(saved["body"].as_str().unwrap().contains("# RPC Audit"));

    // List agent skills for the project
    let listed = rpc(
        &client,
        &base_url,
        &token,
        "list_agent_skills",
        json!({ "projectId": project_id }),
    )
    .await;
    let arr = listed.as_array().expect("skills array");
    let found = arr
        .iter()
        .find(|s| s["skillKey"] == "project:agents:rpc-audit")
        .expect("saved skill in list");
    assert!(found.get("body").is_none());

    // Disable the skill
    rpc(
        &client,
        &base_url,
        &token,
        "set_agent_skill_enabled",
        json!({
            "skillKey": "project:agents:rpc-audit",
            "enabled": false,
            "projectId": project_id
        }),
    )
    .await;

    // Fetch single skill with body and verify enabled=false
    let fetched = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_skill",
        json!({
            "skillKey": "project:agents:rpc-audit",
            "projectId": project_id
        }),
    )
    .await;
    assert_eq!(fetched["enabled"], false);
    assert!(fetched["body"].as_str().unwrap().contains("Check all handlers."));

    // Delete the skill
    rpc(
        &client,
        &base_url,
        &token,
        "delete_agent_skill",
        json!({
            "scope": "project",
            "name": "rpc-audit",
            "projectId": project_id
        }),
    )
    .await;

    // Confirm deleted from disk and list
    assert!(!temp_proj.path.join(".agents/skills/rpc-audit").exists());
    let listed_after = rpc(
        &client,
        &base_url,
        &token,
        "list_agent_skills",
        json!({ "projectId": project_id }),
    )
    .await;
    assert!(!listed_after
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["skillKey"] == "project:agents:rpc-audit"));

    // Catalog injection setting defaults to false and toggles cleanly via RPC
    let default_enabled = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_skills_catalog_injection_enabled",
        json!({}),
    )
    .await;
    assert_eq!(default_enabled, json!(false));

    rpc(
        &client,
        &base_url,
        &token,
        "set_agent_skills_catalog_injection_enabled",
        json!({ "enabled": true }),
    )
    .await;
    let enabled_after = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_skills_catalog_injection_enabled",
        json!({}),
    )
    .await;
    assert_eq!(enabled_after, json!(true));

    rpc(
        &client,
        &base_url,
        &token,
        "set_agent_skills_catalog_injection_enabled",
        json!({ "enabled": false }),
    )
    .await;
    let disabled_after = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_skills_catalog_injection_enabled",
        json!({}),
    )
    .await;
    assert_eq!(disabled_after, json!(false));
}
