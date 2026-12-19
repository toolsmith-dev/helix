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
        [99u8; 32],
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
            "deviceId": "mem-rpc-device",
            "deviceName": "Test"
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
) -> reqwest::Response {
    client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "mem-rpc-device")
        .json(&args)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn memory_rpc_redacts_api_key_exposes_context_and_scopes_pin() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Create a vault secret and reference it via {{secret:<name>}}
    let secret_resp = rpc(
        &client,
        &base_url,
        &token,
        "upsert_secret",
        json!({
            "name": "my-hindsight-key",
            "value": "hs-secret-xyz-123",
            "description": "Hindsight test key"
        }),
    )
    .await;
    assert!(secret_resp.status().is_success());

    // Save config referencing that vault secret
    let upd_resp = rpc(
        &client,
        &base_url,
        &token,
        "update_memory_config",
        json!({
            "config": {
                "provider": "hindsight",
                "retrievalMode": "mcp",
                "autoRetain": false,
                "autoRetainEveryNTurns": 10,
                "maxRecallItems": 5,
                "hindsightBaseUrl": "http://192.168.1.50:8888",
                "hindsightApiKeyRef": "{{secret:my-hindsight-key}}",
                "hindsightDefaultBank": "omp",
                "hindsightScoping": "tagged",
                "hindsightRecallBudget": "low",
                "hindsightRecallMaxTokens": 1024,
                "hindsightTimeouts": { "requestSecs": 15, "recallSecs": 60, "retainSecs": 60, "reflectSecs": 120 }
            }
        }),
    )
    .await;
    assert!(upd_resp.status().is_success());
    let upd_val: Value = upd_resp.json().await.unwrap();
    assert_eq!(upd_val["hasHindsightApiKey"], true);
    assert_eq!(upd_val["hindsightApiKeyRef"], "{{secret:my-hindsight-key}}");
    assert!(!upd_val.to_string().contains("hs-secret-xyz-123"));

    // get_memory_config returns the vault ref and never leaks the secret
    let get_val: Value = rpc(&client, &base_url, &token, "get_memory_config", json!({}))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(get_val["hasHindsightApiKey"], true);
    assert_eq!(get_val["hindsightApiKeyRef"], "{{secret:my-hindsight-key}}");
    assert!(!get_val.to_string().contains("hs-secret-xyz-123"));

    // get_memory_context reports Hindsight capabilities (supportsPin=false, supportsClear=false)
    let ctx: Value = rpc(
        &client,
        &base_url,
        &token,
        "get_memory_context",
        json!({ "scope": { "scope": "global" } }),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(ctx["provider"], "hindsight");
    assert_eq!(ctx["capabilities"]["supportsPin"], false);
    assert_eq!(ctx["capabilities"]["supportsClear"], false);
    assert_eq!(ctx["sharedBank"], true);

    // Switch back to local, retain a global memory, pin it via scoped set_memory_pinned
    let _ = rpc(
        &client,
        &base_url,
        &token,
        "update_memory_config",
        json!({
            "config": {
                "provider": "local",
                "retrievalMode": "mcp",
                "hindsightBaseUrl": "http://192.168.1.50:8888",
                "hindsightDefaultBank": "omp"
            }
        }),
    )
    .await;
    let retained: Value = rpc(
        &client,
        &base_url,
        &token,
        "retain_memory",
        json!({
            "scope": { "scope": "global" },
            "content": "RPC test memory",
            "tags": ["rpc"]
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let mem_id = retained["id"].as_str().unwrap();

    let pinned: Value = rpc(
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
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(pinned["pinned"], true);

    // Invalid project override provider rejected
    let proj: Value = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({ "name": "TestProj", "description": "", "instructions": "", "workingDir": "" }),
    )
    .await
    .json()
    .await
    .unwrap();
    let bad_override = rpc(
        &client,
        &base_url,
        &token,
        "update_project_memory",
        json!({
            "projectId": proj["id"],
            "memoryProvider": "bogus-provider",
            "memoryBankId": null
        }),
    )
    .await;
    assert!(!bad_override.status().is_success());

    // Agent memory status RPC works
    let agent: Value = rpc(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "Claude",
            "transport": "stdio",
            "config": "{\"command\":\"npx\",\"args\":[\"-y\",\"@agentclientprotocol/claude-agent-acp\"],\"memory\":{\"owner\":\"off\"}}"
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let status: Value = rpc(
        &client,
        &base_url,
        &token,
        "get_agent_memory_status",
        json!({ "agentConnectionId": agent["id"] }),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(status["owner"], "off");
    assert_eq!(status["effective"], "off");
}
