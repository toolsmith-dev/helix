use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::broadcast;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_core::ui_preferences::UI_PREFERENCES_UPDATED_EVENT;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String, broadcast::Receiver<String>) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db, acp_manager);
    let rx = state.events_tx.subscribe();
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
            "deviceId": "ui-prefs-test-device",
            "deviceName": "UiPrefsTest"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, rx)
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
        .header("X-Helix-Device-Id", "ui-prefs-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body)
}

async fn next_event(rx: &mut broadcast::Receiver<String>) -> Value {
    let raw = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("timed out waiting for event")
        .expect("event channel closed");
    serde_json::from_str(&raw).expect("valid event json")
}

#[tokio::test]
async fn ui_preferences_and_pinned_sessions_rpc_round_trip_and_events() {
    let (base_url, token, mut rx) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Initial snapshot has defaults and all hasSaved* = false
    let (status, snapshot) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_ui_preferences",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "status {}: {}", status, snapshot);
    assert_eq!(snapshot["hasSavedSettings"], false);
    assert_eq!(snapshot["hasSavedAppearance"], false);
    assert_eq!(snapshot["hasSavedCustomThemes"], false);
    assert_eq!(snapshot["hasSavedPinnedSessions"], false);
    assert_eq!(snapshot["settings"]["contextTransferDefault"], "ask");
    assert_eq!(snapshot["appearance"]["darkPreset"], "tron-grid");
    assert_eq!(snapshot["pinnedSessionIds"], json!([]));

    // 2. Update UI settings (with out-of-range volume and invalid preset to verify sanitization)
    let (status, saved_settings) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_ui_settings",
        json!({
            "settings": {
                "compactMessages": true,
                "contextTransferDefault": "recent",
                "soundAlertPreset": "bogus",
                "soundAlertVolume": 2.5
            }
        }),
    )
    .await;
    assert!(status.is_success(), "status {}: {}", status, saved_settings);
    assert_eq!(saved_settings["compactMessages"], true);
    assert_eq!(saved_settings["contextTransferDefault"], "recent");
    assert_eq!(saved_settings["soundAlertPreset"], "crisp-ping");
    assert_eq!(saved_settings["soundAlertVolume"], 1.0);

    let ev = next_event(&mut rx).await;
    assert_eq!(ev["event"], UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(ev["payload"]["kind"], "settings");
    assert_eq!(ev["payload"]["settings"]["compactMessages"], true);

    let (status, fetched_settings) =
        rpc_raw(&client, &base_url, &token, "get_ui_settings", json!({})).await;
    assert!(status.is_success());
    assert_eq!(fetched_settings, saved_settings);

    // 3. Update UI appearance
    let (status, saved_appearance) = rpc_raw(
        &client,
        &base_url,
        &token,
        "update_ui_appearance",
        json!({
            "appearance": {
                "colorMode": "system",
                "darkPreset": "tokyo-night",
                "lightPreset": "catppuccin-latte",
                "accentColor": "custom",
                "customAccentHex": "#FF5500",
                "fontSize": "comfortable",
                "cornerRadius": "rounded"
            }
        }),
    )
    .await;
    assert!(
        status.is_success(),
        "status {}: {}",
        status,
        saved_appearance
    );
    assert_eq!(saved_appearance["colorMode"], "system");
    assert_eq!(saved_appearance["darkPreset"], "tokyo-night");
    assert_eq!(saved_appearance["customAccentHex"], "#ff5500");

    let ev = next_event(&mut rx).await;
    assert_eq!(ev["event"], UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(ev["payload"]["kind"], "appearance");
    assert_eq!(ev["payload"]["appearance"]["darkPreset"], "tokyo-night");

    let (status, fetched_appearance) =
        rpc_raw(&client, &base_url, &token, "get_ui_appearance", json!({})).await;
    assert!(status.is_success());
    assert_eq!(fetched_appearance, saved_appearance);

    // 4. Save custom themes emits ui-preferences-updated event too
    let (status, saved_themes) = rpc_raw(
        &client,
        &base_url,
        &token,
        "save_custom_themes",
        json!({
            "themes": [{
                "id": "custom-rpc01",
                "name": "RPC Sync Theme",
                "polarity": "dark",
                "basePresetId": "nord",
                "overrides": { "primary": "#3b82f6" },
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z"
            }]
        }),
    )
    .await;
    assert!(status.is_success(), "status {}: {}", status, saved_themes);
    let ev = next_event(&mut rx).await;
    assert_eq!(ev["event"], UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(ev["payload"]["kind"], "custom_themes");
    assert_eq!(ev["payload"]["customThemes"][0]["id"], "custom-rpc01");

    // 5. Pinned sessions: set, toggle, validation
    let (status, bad_toggle) = rpc_raw(
        &client,
        &base_url,
        &token,
        "toggle_pin_session",
        json!({ "sessionId": "   " }),
    )
    .await;
    assert!(!status.is_success());
    assert!(bad_toggle["error"]
        .as_str()
        .unwrap_or("")
        .contains("empty"));

    let (status, pinned) = rpc_raw(
        &client,
        &base_url,
        &token,
        "set_pinned_sessions",
        json!({ "sessionIds": ["s1", "s2", "s1", ""] }),
    )
    .await;
    assert!(status.is_success(), "status {}: {}", status, pinned);
    assert_eq!(pinned, json!(["s1", "s2"]));

    let ev = next_event(&mut rx).await;
    assert_eq!(ev["event"], UI_PREFERENCES_UPDATED_EVENT);
    assert_eq!(ev["payload"]["kind"], "pinned_sessions");
    assert_eq!(ev["payload"]["pinnedSessionIds"], json!(["s1", "s2"]));

    let (status, toggled) = rpc_raw(
        &client,
        &base_url,
        &token,
        "toggle_pin_session",
        json!({ "sessionId": "s3" }),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(toggled, json!(["s3", "s1", "s2"]));
    let ev = next_event(&mut rx).await;
    assert_eq!(ev["payload"]["pinnedSessionIds"], json!(["s3", "s1", "s2"]));

    let (status, fetched_pinned) =
        rpc_raw(&client, &base_url, &token, "get_pinned_sessions", json!({})).await;
    assert!(status.is_success());
    assert_eq!(fetched_pinned, json!(["s3", "s1", "s2"]));

    // 6. Snapshot reflects all 4 saved domains
    let (status, final_snapshot) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_ui_preferences",
        json!({}),
    )
    .await;
    assert!(status.is_success());
    assert_eq!(final_snapshot["hasSavedSettings"], true);
    assert_eq!(final_snapshot["hasSavedAppearance"], true);
    assert_eq!(final_snapshot["hasSavedCustomThemes"], true);
    assert_eq!(final_snapshot["hasSavedPinnedSessions"], true);
    assert_eq!(final_snapshot["pinnedSessionIds"], json!(["s3", "s1", "s2"]));
}
