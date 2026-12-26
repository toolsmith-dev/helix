use std::collections::HashMap;
use std::sync::Arc;

use reqwest::StatusCode;
use serde_json::{json, Value};

use helix_core::auth::{
    seed_preauthorized_device_with_scopes, SCOPE_RPC_FULL, SCOPE_WORKER_EXEC, SCOPE_WORKER_READ,
};
use helix_core::db::init_memory_db;
use helix_core::service;
use helix_core::theme_ai::CustomThemeRecord;
use helix_core::ui_preferences::{
    get_ui_appearance, get_ui_settings, save_ui_appearance, save_ui_settings, UiAppearanceSettings,
    UiSettings,
};
use helix_core::worker::{
    get_synced_default_agent_preferences, WorkerSettingsSyncPayload, WorkerSettingsSyncResult,
    WORKER_SETTINGS_SYNC_SCHEMA_VERSION,
};
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};

async fn spawn_test_server(
    state: Arc<ServerState>,
) -> (
    String,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state, None);
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, rx).await;
    });
    (format!("http://{}", addr), tx, handle)
}

#[tokio::test]
async fn worker_sync_settings_endpoint_enforces_worker_exec_scope_and_applies_payload() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());

    let read_token = "tok-worker-read-only";
    let read_dev = "dev-worker-read";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        read_dev,
        "Read Only Device",
        read_token,
        SCOPE_WORKER_READ,
    )
    .await
    .unwrap();

    let exec_token = "tok-worker-exec";
    let exec_dev = "dev-worker-exec";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        exec_dev,
        "Worker Exec Device",
        exec_token,
        SCOPE_WORKER_EXEC,
    )
    .await
    .unwrap();

    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;
    let client = reqwest::Client::new();

    let mut ui = UiSettings::default();
    ui.compact_messages = true;
    ui.default_use_worktree = true;

    let payload = WorkerSettingsSyncPayload {
        schema_version: WORKER_SETTINGS_SYNC_SCHEMA_VERSION,
        ui_settings: Some(ui.clone()),
        ui_appearance: None,
        custom_themes: None,
        feature_flags: None,
        default_agent_preferences: None,
        exported_at: "2026-12-22T19:00:00Z".to_string(),
    };

    // 1. Unauthenticated -> 401
    let resp_unauth = client
        .post(format!("{}/api/worker/sync-settings", peer_url))
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. SCOPE_WORKER_READ -> 403
    let resp_read = client
        .post(format!("{}/api/worker/sync-settings", peer_url))
        .header("Authorization", format!("Bearer {}", read_token))
        .header("X-Helix-Device-Id", read_dev)
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_read.status(), StatusCode::FORBIDDEN);

    // 3. SCOPE_WORKER_EXEC -> 200 OK & persisted
    let resp_exec = client
        .post(format!("{}/api/worker/sync-settings", peer_url))
        .header("Authorization", format!("Bearer {}", exec_token))
        .header("X-Helix-Device-Id", exec_dev)
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_exec.status(), StatusCode::OK);
    let body: WorkerSettingsSyncResult = resp_exec.json().await.unwrap();
    assert!(body.ok);
    assert_eq!(body.applied_domains, vec!["uiSettings".to_string()]);
    assert_eq!(get_ui_settings(&peer_db).await, ui);

    let _ = peer_shutdown.send(());
    let _ = peer_handle.await;
}

#[tokio::test]
async fn coordinator_rpc_sync_settings_to_worker_node_and_propagate_skills_toggle_e2e() {
    // Coordinator server
    let coord_db = init_memory_db().await.unwrap();
    let coord_state = ServerState::new(coord_db.clone());
    let coord_token = "tok-coord-rpc";
    let coord_dev = "dev-coord-rpc";
    seed_preauthorized_device_with_scopes(
        &coord_db,
        coord_dev,
        "Coordinator UI",
        coord_token,
        SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    // Peer worker server
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let peer_token = "tok-peer-exec";
    let peer_dev = "dev-peer-exec";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        peer_dev,
        "Coordinator Peer",
        peer_token,
        &format!("{},{}", SCOPE_WORKER_EXEC, SCOPE_WORKER_READ),
    )
    .await
    .unwrap();

    let (coord_url, coord_shutdown, coord_handle) = spawn_test_server(coord_state.clone()).await;
    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;

    // Seed preferences & default agent on coordinator
    let mut ui = UiSettings::default();
    ui.compact_messages = true;
    ui.expand_file_diffs_by_default = true;
    save_ui_settings(&coord_db, ui.clone(), None).await.unwrap();

    let mut appearance = UiAppearanceSettings::default();
    appearance.color_mode = "light".to_string();
    appearance.corner_radius = "rounded".to_string();
    save_ui_appearance(&coord_db, appearance.clone(), None)
        .await
        .unwrap();

    let theme = CustomThemeRecord {
        id: "custom-rpc-theme".to_string(),
        name: "RPC Theme".to_string(),
        polarity: "dark".to_string(),
        base_preset_id: "tron-grid".to_string(),
        overrides: HashMap::from([("--bg-app".to_string(), "#111111".to_string())]),
        glass: None,
        background_image: None,
        created_at: "2026-12-22T19:00:00Z".to_string(),
        updated_at: "2026-12-22T19:00:00Z".to_string(),
    };
    service::save_custom_themes(&coord_db, vec![theme.clone()], None)
        .await
        .unwrap();
    service::set_agent_skills_catalog_injection_enabled(&coord_db, true)
        .await
        .unwrap();

    let coord_agent = service::create_agent_connection(
        &coord_db,
        "Codex".to_string(),
        "stdio".to_string(),
        json!({ "command": "/coord/bin/codex", "env": { "OPENAI_API_KEY": "sk-secret" } })
            .to_string(),
        Some(json!({ "model": "gpt-5.2", "api_key": "sk-should-drop" }).to_string()),
    )
    .await
    .unwrap();
    service::set_default_agent_connection(&coord_db, coord_agent.id.clone())
        .await
        .unwrap();

    // Register peer as a worker node on coordinator
    let node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(peer_token.to_string()),
            device_id: Some(peer_dev.to_string()),
            propagate_skills: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::new();

    // 1. Toggle propagate_skills via RPC
    let toggle_resp = client
        .post(format!(
            "{}/api/rpc/set_worker_node_propagate_skills",
            coord_url
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", coord_dev)
        .json(&json!({ "id": node.id, "propagateSkills": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(toggle_resp.status(), StatusCode::OK);
    let toggled_node: Value = toggle_resp.json().await.unwrap();
    assert_eq!(toggled_node["propagateSkills"], json!(true));

    // 2. Preview sync payload via RPC
    let preview_resp = client
        .post(format!(
            "{}/api/rpc/get_worker_settings_sync_payload",
            coord_url
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", coord_dev)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(preview_resp.status(), StatusCode::OK);
    let preview_val: Value = preview_resp.json().await.unwrap();
    assert_eq!(
        preview_val["defaultAgentPreferences"]["defaultConfigOptions"]["model"],
        json!("gpt-5.2")
    );
    assert!(preview_val["defaultAgentPreferences"]["defaultConfigOptions"]
        .get("api_key")
        .is_none());

    // 3. Push settings to worker node via RPC
    let sync_resp = client
        .post(format!(
            "{}/api/rpc/sync_settings_to_worker_node",
            coord_url
        ))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", coord_dev)
        .json(&json!({ "nodeId": node.id }))
        .send()
        .await
        .unwrap();
    assert_eq!(sync_resp.status(), StatusCode::OK);
    let sync_res: WorkerSettingsSyncResult = sync_resp.json().await.unwrap();
    assert!(sync_res.ok);
    assert_eq!(sync_res.node_id.as_deref(), Some(node.id.as_str()));
    assert_eq!(sync_res.node_name.as_deref(), Some("Remote Peer"));

    // Verify peer DB received all safe settings
    assert_eq!(get_ui_settings(&peer_db).await, ui);
    assert_eq!(get_ui_appearance(&peer_db).await, appearance);
    assert_eq!(service::get_custom_themes(&peer_db).await.len(), 1);
    assert!(service::get_agent_skills_catalog_injection_enabled(&peer_db).await);
    let synced_agent = get_synced_default_agent_preferences(&peer_db)
        .await
        .unwrap();
    assert_eq!(synced_agent.default_agent_name.as_deref(), Some("Codex"));
    assert_eq!(
        synced_agent.default_config_options.get("model").map(String::as_str),
        Some("gpt-5.2")
    );

    let _ = coord_shutdown.send(());
    let _ = peer_shutdown.send(());
    let _ = coord_handle.await;
    let _ = peer_handle.await;
}

#[tokio::test]
async fn worker_start_task_rejects_malicious_propagated_skills_with_bad_request() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let exec_token = "tok-peer-exec-skills";
    let exec_dev = "dev-peer-exec-skills";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        exec_dev,
        "Coordinator",
        exec_token,
        SCOPE_WORKER_EXEC,
    )
    .await
    .unwrap();

    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;
    let client = reqwest::Client::new();

    let resp = client
        .post(format!("{}/api/worker/tasks", peer_url))
        .header("Authorization", format!("Bearer {}", exec_token))
        .header("X-Helix-Device-Id", exec_dev)
        .json(&json!({
            "title": "Malicious Skills Test",
            "prompt": "Hello",
            "workingDir": "/tmp",
            "useWorktree": false,
            "propagatedSkills": [{
                "name": "ok-skill",
                "scope": "project",
                "description": "test",
                "files": [
                    {
                        "relativePath": "SKILL.md",
                        "contentBase64": "LS0tCm5hbWU6IG9rLXNraWxsCmRlc2NyaXB0aW9uOiBoaQotLS0KYm9keQo="
                    },
                    {
                        "relativePath": "scripts/../../escape.sh",
                        "contentBase64": "ZWNobyBoaQo="
                    }
                ]
            }]
        }))
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body: Value = resp.json().await.unwrap();
    assert!(body["error"]
        .as_str()
        .unwrap_or("")
        .contains("path traversal"));

    let _ = peer_shutdown.send(());
    let _ = peer_handle.await;
}

#[tokio::test]
async fn coordinator_sync_settings_reports_unauthorized_missing_token_offline_and_unsupported_kind_errors()
{
    let coord_db = init_memory_db().await.unwrap();
    let coord_state = ServerState::new(coord_db.clone());
    let coord_token = "tok-coord-err";
    let coord_dev = "dev-coord-err";
    seed_preauthorized_device_with_scopes(
        &coord_db,
        coord_dev,
        "Coordinator UI",
        coord_token,
        SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let read_token = "tok-peer-read-only";
    let read_dev = "dev-peer-read-only";
    seed_preauthorized_device_with_scopes(
        &peer_db,
        read_dev,
        "Read Only Coordinator",
        read_token,
        SCOPE_WORKER_READ,
    )
    .await
    .unwrap();

    let (coord_url, coord_shutdown, coord_handle) = spawn_test_server(coord_state.clone()).await;
    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;

    // Grab an ephemeral port and drop the listener so connecting to it reliably fails (offline worker)
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);

    let container_node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Container Profile".to_string(),
            kind: "container_profile".to_string(),
            url: "".to_string(),
            config_json: json!({ "runtime": "docker", "image": "helix:latest" }).to_string(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let no_token_node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Unpaired Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let offline_node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Offline Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}", dead_port),
            auth_token: Some("tok-offline".to_string()),
            device_id: Some("dev-offline".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let readonly_node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "ReadOnly Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some(read_token.to_string()),
            device_id: Some(read_dev.to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let bad_token_node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Invalid Token Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url.clone(),
            auth_token: Some("tok-wrong".to_string()),
            device_id: Some(read_dev.to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::new();
    let cases = [
        (&container_node.id, "only supported for"),
        (&no_token_node.id, "no auth token configured"),
        (&offline_node.id, "Failed to connect to worker node"),
        (&readonly_node.id, "HTTP 403"),
        (&bad_token_node.id, "HTTP 401"),
    ];

    for (node_id, expected_substr) in cases {
        let resp = client
            .post(format!(
                "{}/api/rpc/sync_settings_to_worker_node",
                coord_url
            ))
            .header("Authorization", format!("Bearer {}", coord_token))
            .header("X-Helix-Device-Id", coord_dev)
            .json(&json!({ "nodeId": node_id }))
            .send()
            .await
            .unwrap();
        assert!(
            !resp.status().is_success(),
            "expected failure for node {} (expected '{}')",
            node_id,
            expected_substr
        );
        let body: Value = resp.json().await.unwrap();
        let err = body["error"].as_str().unwrap_or("");
        assert!(
            err.contains(expected_substr),
            "expected error containing '{}', got '{}'",
            expected_substr,
            err
        );
    }

    let _ = coord_shutdown.send(());
    let _ = peer_shutdown.send(());
    let _ = coord_handle.await;
    let _ = peer_handle.await;
}
