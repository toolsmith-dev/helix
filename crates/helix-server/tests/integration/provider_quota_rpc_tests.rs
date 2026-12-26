use std::sync::Arc;

use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_memory_db;
use helix_core::provider_quota::{ProviderQuotaConfig, ProviderQuotaService};
use helix_core::service::{self, AcpSessionManager};
use helix_server::{build_router, ServerState};
use serde_json::{json, Value};
use tokio::net::TcpListener;

#[tokio::test]
async fn rpc_get_provider_quotas_and_agent_provider_quota() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "helix_quota_rpc_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let override_path = tmp_dir.join("quotas.json");

    std::fs::write(
        &override_path,
        json!({
            "providers": [
                {
                    "provider": "claude",
                    "label": "Claude",
                    "status": "ok",
                    "plan": "Max",
                    "source": "oauth_api",
                    "windows": [
                        {
                            "id": "five_hour",
                            "label": "5-hour window",
                            "usedPercent": 42.0,
                            "remainingPercent": 58.0,
                            "resetInSeconds": 5400
                        }
                    ],
                    "fetchedAt": "2026-12-22T12:00:00Z",
                    "cached": false
                }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let db = init_memory_db().await.unwrap();
    let token = "test-quota-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let agent = service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "claude-code-acp", "args": [] }).to_string(),
        None,
    )
    .await
    .unwrap();

    let mut acp_manager = AcpSessionManager::default();
    acp_manager.provider_quota = Arc::new(ProviderQuotaService::new(ProviderQuotaConfig {
        snapshot_override_file: Some(override_path),
        ..ProviderQuotaConfig::default()
    }));

    let state = ServerState::with_shared(db, Arc::new(acp_manager));
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. get_provider_quotas
    let resp = client
        .post(format!("{base}/api/rpc/get_provider_quotas"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-dev")
        .json(&json!({ "forceRefresh": false }))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let report: Value = resp.json().await.unwrap();
    assert_eq!(report["providers"][0]["provider"], "claude");
    assert_eq!(report["providers"][0]["primaryRemainingPercent"], 58.0);

    // 2. get_agent_provider_quota
    let resp2 = client
        .post(format!("{base}/api/rpc/get_agent_provider_quota"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-dev")
        .json(&json!({ "agentConnectionId": agent.id, "forceRefresh": false }))
        .send()
        .await
        .unwrap();
    assert!(resp2.status().is_success());
    let snap: Value = resp2.json().await.unwrap();
    assert_eq!(snap["provider"], "claude");
    assert_eq!(snap["plan"], "Max");

    server.abort();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
