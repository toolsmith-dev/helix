use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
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
            "deviceId": "theme-test-device",
            "deviceName": "Theme Test"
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

async fn rpc(client: &reqwest::Client, base_url: &str, token: &str, cmd: &str, args: Value) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "theme-test-device")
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
async fn custom_themes_rpc_get_and_save_round_trip() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    let initial = rpc(&client, &base_url, &token, "get_custom_themes", json!({})).await;
    assert_eq!(initial, json!([]));

    let payload = json!({
        "themes": [
            {
                "id": "custom-matrix01",
                "name": "Matrix Terminal",
                "polarity": "dark",
                "basePresetId": "helix-oled",
                "overrides": {
                    "background": "#040804",
                    "primary": "135 100% 50%",
                    "unknown": "#ff00ff"
                },
                "backgroundImage": {
                    "enabled": true,
                    "assetId": "bg-asset-001",
                    "fileName": "suit.png",
                    "opacity": 0.45,
                    "blurPx": 4,
                    "fit": "cover",
                    "position": "center"
                },
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z"
            }
        ]
    });

    let saved = rpc(&client, &base_url, &token, "save_custom_themes", payload).await;
    let arr = saved.as_array().expect("saved array");
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], "custom-matrix01");
    assert_eq!(arr[0]["name"], "Matrix Terminal");
    assert_eq!(arr[0]["overrides"]["primary"], "135 100% 50%");
    assert!(arr[0]["overrides"].get("unknown").is_none());
    assert_eq!(arr[0]["backgroundImage"]["enabled"], true);
    assert_eq!(arr[0]["backgroundImage"]["assetId"], "bg-asset-001");
    assert_eq!(arr[0]["backgroundImage"]["fileName"], "suit.png");
    assert_eq!(arr[0]["backgroundImage"]["opacity"], 0.45);
    assert_eq!(arr[0]["backgroundImage"]["blurPx"], 4);

    let reloaded = rpc(&client, &base_url, &token, "get_custom_themes", json!({})).await;
    assert_eq!(reloaded, saved);
}

#[tokio::test]
async fn generate_custom_theme_rpc_validates_prompt_and_reports_no_agent() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Empty prompt returns actionable error
    let empty_resp = client
        .post(format!("{}/api/rpc/generate_custom_theme", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "theme-test-device")
        .json(&json!({
            "input": {
                "prompt": "   ",
                "basePresetId": "helix-oled",
                "preferredPolarity": "dark"
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(!empty_resp.status().is_success());
    let empty_body = empty_resp.text().await.unwrap();
    assert!(
        empty_body.contains("Describe the theme"),
        "Unexpected empty prompt error body: {}",
        empty_body
    );

    // Valid prompt with no configured agent returns clear no-agent error
    let no_agent_resp = client
        .post(format!("{}/api/rpc/generate_custom_theme", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "theme-test-device")
        .json(&json!({
            "input": {
                "prompt": "make it Matrix themed",
                "basePresetId": "helix-oled",
                "preferredPolarity": "dark",
                "agentConnectionId": null
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(!no_agent_resp.status().is_success());
    let no_agent_body = no_agent_resp.text().await.unwrap();
    assert!(
        no_agent_body.contains("No agent connection configured"),
        "Unexpected no-agent error body: {}",
        no_agent_body
    );
}
