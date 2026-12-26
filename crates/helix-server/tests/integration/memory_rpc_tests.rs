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
        [77u8; 32],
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
            "deviceId": "mem-rpc-device",
            "deviceName": "Memory RPC Test"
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
        .header("X-Helix-Device-Id", "mem-rpc-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap();
    (status, body)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let (status, body) = rpc_raw(client, base_url, token, cmd, args).await;
    assert!(status.is_success(), "RPC {} failed ({}): {}", cmd, status, body);
    body
}

#[tokio::test]
async fn memory_rpc_never_leaks_plaintext_api_key_and_exposes_context_and_agent_status() {
    let (base_url, token, _db) = start_test_server_with_db().await;
    let client = reqwest::Client::new();

    // 1. Updating memory config with a plaintext Hindsight key auto-migrates to vault ref
    let updated = rpc(
        &client,
        &base_url,
        &token,
        "update_memory_config",
        json!({
            "config": {
                "provider": "hindsight",
                "retrievalMode": "both",
                "autoRetain": true,
                "autoRetainEveryNTurns": 5,
                "maxRecallItems": 6,
                "hindsightBaseUrl": "http://127.0.0.1:8888",
                "hindsightApiKey": "hs-super-secret-plaintext-key",
                "hindsightDefaultBank": "helix-shared",
                "hindsightScoping": "tagged",
                "hindsightRecallBudget": "mid",
                "hindsightRecallMaxTokens": 2048
            }
        }),
    )
    .await;
    assert!(!updated.to_string().contains("hs-super-secret-plaintext-key"));
    assert_eq!(updated["hindsightApiKey"], "{{secret:hindsight-api-key}}");

    let fetched = rpc(&client, &base_url, &token, "get_memory_config", json!({})).await;
    assert!(!fetched.to_string().contains("hs-super-secret-plaintext-key"));
    assert_eq!(fetched["hindsightApiKey"], "{{secret:hindsight-api-key}}");

    // 2. get_memory_context reflects Hindsight tagged scoping and project overrides (including none)
    let project = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Alpha Repo",
            "description": "",
            "instructions": "",
            "workingDir": ""
        }),
    )
    .await;
    let project_id = project["id"].as_str().unwrap().to_string();

    let ctx_tagged = rpc(
        &client,
        &base_url,
        &token,
        "get_memory_context",
        json!({
            "scope": { "scope": "project", "projectId": project_id }
        }),
    )
    .await;
    assert_eq!(ctx_tagged["provider"], "hindsight");
    assert_eq!(ctx_tagged["enabled"], true);
    assert_eq!(ctx_tagged["bankId"], "helix-shared");
    assert_eq!(ctx_tagged["tags"], json!(["project:alpha-repo"]));
    assert_eq!(ctx_tagged["tagsMatch"], "any");
    assert_eq!(ctx_tagged["capabilities"]["supportsClear"], false);

    // Override project to disabled ("none")
    rpc(
        &client,
        &base_url,
        &token,
        "update_project_memory",
        json!({
            "projectId": project_id,
            "memoryProvider": "none",
            "memoryBankId": null
        }),
    )
    .await;
    let ctx_disabled = rpc(
        &client,
        &base_url,
        &token,
        "get_memory_context",
        json!({
            "scope": { "scope": "project", "projectId": project_id }
        }),
    )
    .await;
    assert_eq!(ctx_disabled["provider"], "none");
    assert_eq!(ctx_disabled["enabled"], false);

    // 3. get_agent_memory_status returns agent kind, configured owner, and effective owner
    let agent = rpc(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "Oh My Pi",
            "transport": "stdio",
            "config": json!({
                "command": "omp",
                "args": ["--acp"],
                "env": { "HINDSIGHT_API_URL": "http://localhost:8888" },
                "memory": { "owner": "auto" }
            }).to_string()
        }),
    )
    .await;
    let agent_id = agent["id"].as_str().unwrap().to_string();
    let status = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_memory_status",
        json!({ "agentId": agent_id }),
    )
    .await;
    assert_eq!(status["agentKind"], "omp");
    assert_eq!(status["configuredOwner"], "auto");
    assert_eq!(status["nativeMemoryDetected"], true);
    assert_eq!(status["effectiveOwner"], "agent");
    assert_eq!(status["helixMemoryActive"], false);
}

#[tokio::test]
async fn memory_rpc_scoped_set_memory_pinned_enforces_scope_isolation() {
    let (base_url, token, _db) = start_test_server_with_db().await;
    let client = reqwest::Client::new();

    // Ensure local SQLite provider
    rpc(
        &client,
        &base_url,
        &token,
        "update_memory_config",
        json!({
            "config": {
                "provider": "local",
                "retrievalMode": "mcp"
            }
        }),
    )
    .await;

    let proj_a = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Proj A",
            "description": "",
            "instructions": "",
            "workingDir": ""
        }),
    )
    .await;
    let proj_b = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Proj B",
            "description": "",
            "instructions": "",
            "workingDir": ""
        }),
    )
    .await;
    let pid_a = proj_a["id"].as_str().unwrap().to_string();
    let pid_b = proj_b["id"].as_str().unwrap().to_string();

    let retained = rpc(
        &client,
        &base_url,
        &token,
        "retain_memory",
        json!({
            "scope": { "scope": "project", "projectId": pid_a },
            "content": "Project A only secret fact",
            "tags": ["a"],
            "pinned": false
        }),
    )
    .await;
    let mem_id = retained["id"].as_str().unwrap().to_string();

    // Trying to pin Project A's memory using Project B's scope must fail
    let (wrong_status, _wrong_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "set_memory_pinned",
        json!({
            "scope": { "scope": "project", "projectId": pid_b },
            "id": mem_id,
            "pinned": true
        }),
    )
    .await;
    assert!(!wrong_status.is_success());

    // Trying to pin Project A's memory using global scope must also fail
    let (global_status, _global_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "set_memory_pinned",
        json!({
            "scope": { "scope": "global" },
            "id": mem_id,
            "pinned": true
        }),
    )
    .await;
    assert!(!global_status.is_success());

    // Pinning with the matching Project A scope succeeds
    let pinned = rpc(
        &client,
        &base_url,
        &token,
        "set_memory_pinned",
        json!({
            "scope": { "scope": "project", "projectId": pid_a },
            "id": mem_id,
            "pinned": true
        }),
    )
    .await;
    assert_eq!(pinned["pinned"], true);
}
