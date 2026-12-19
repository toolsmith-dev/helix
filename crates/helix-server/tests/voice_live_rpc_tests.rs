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
            "deviceId": "voice-live-test-device",
            "deviceName": "Voice Live Test"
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
        .header("X-Helix-Device-Id", "voice-live-test-device")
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
async fn voice_live_rpc_config_key_status_and_tools() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Default config
    let cfg = rpc(&client, &base_url, &token, "get_voice_live_config", json!({})).await;
    assert_eq!(cfg["provider"], "gemini");
    assert_eq!(cfg["idleTimeoutSeconds"], 300);
    assert_eq!(cfg["inputMode"], "continuous");

    // 2. Save config with custom secret name and store secret
    let saved = rpc(
        &client,
        &base_url,
        &token,
        "save_voice_live_config",
        json!({
            "config": {
                "provider": "openai",
                "model": "gpt-realtime",
                "voice": "shimmer",
                "geminiSecretName": "RPC_TEST_GEMINI_KEY",
                "openaiSecretName": "RPC_TEST_OPENAI_KEY",
                "proactiveEvents": {
                    "permissions": true,
                    "questions": true,
                    "completions": false,
                    "errors": true,
                    "toolChatter": false
                },
                "idleTimeoutSeconds": 180,
                "inputMode": "push_to_talk"
            }
        }),
    )
    .await;
    assert_eq!(saved["provider"], "openai");
    assert_eq!(saved["voice"], "shimmer");
    assert_eq!(saved["idleTimeoutSeconds"], 180);
    assert_eq!(saved["inputMode"], "push_to_talk");

    rpc(
        &client,
        &base_url,
        &token,
        "create_secret",
        json!({
            "name": "RPC_TEST_OPENAI_KEY",
            "value": "sk-rpc-secret-do-not-leak",
            "description": "OpenAI key for voice live RPC test"
        }),
    )
    .await;

    let key_status = rpc(
        &client,
        &base_url,
        &token,
        "get_voice_live_key_status",
        json!({}),
    )
    .await;
    assert_eq!(key_status["openai"]["configured"], true);
    assert_eq!(key_status["openai"]["source"], "secret_store");
    assert!(!key_status.to_string().contains("sk-rpc-secret-do-not-leak"));

    // 3. Execute workspace controller tools over RPC
    let created = rpc(
        &client,
        &base_url,
        &token,
        "execute_voice_live_tool",
        json!({
            "toolName": "create_session",
            "arguments": { "title": "Voice RPC Session" }
        }),
    )
    .await;
    assert_eq!(created["ok"], true);
    let session_id = created["data"]["session"]["id"].as_str().unwrap().to_string();

    // Unconfirmed delete_session returns confirmationRequired: true
    let del_blocked = rpc(
        &client,
        &base_url,
        &token,
        "execute_voice_live_tool",
        json!({
            "toolName": "delete_session",
            "arguments": { "sessionId": session_id }
        }),
    )
    .await;
    assert_eq!(del_blocked["ok"], false);
    assert_eq!(del_blocked["confirmationRequired"], true);

    // Confirmed delete_session succeeds
    let del_ok = rpc(
        &client,
        &base_url,
        &token,
        "execute_voice_live_tool",
        json!({
            "toolName": "delete_session",
            "arguments": { "sessionId": session_id, "confirmed": true }
        }),
    )
    .await;
    assert_eq!(del_ok["ok"], true);
    assert_eq!(del_ok["confirmationRequired"], false);
    assert_eq!(del_ok["data"]["deleted"], true);
}
