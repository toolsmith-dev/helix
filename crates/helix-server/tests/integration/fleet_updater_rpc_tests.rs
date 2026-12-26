use helix_core::db::init_memory_db;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_CONTAINER_PROFILE,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};

#[tokio::test]
async fn fleet_updater_rpcs_are_exposed_and_handle_container_nodes() {
    let db = init_memory_db().await.unwrap();
    let state = ServerState::new(db);
    let pairing = state.auth.generate_pairing_code().await;
    let paired = state
        .auth
        .pair_device(
            &state.db,
            &pairing.code,
            "dev-fleet-test",
            "Fleet Test Client",
        )
        .await
        .unwrap();

    let node = create_worker_node(
        &state.db,
        &state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Ephemeral Docker".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state.clone(), None);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let server_handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, shutdown_rx).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{}", addr);

    let check_resp = client
        .post(format!("{}/api/rpc/check_fleet_updates", base))
        .header("Authorization", format!("Bearer {}", paired.token))
        .header("X-Helix-Device-Id", &paired.device_id)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(check_resp.status(), reqwest::StatusCode::OK);
    let body: Value = check_resp.json().await.unwrap();
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["nodeId"], node.id);
    assert_eq!(arr[0]["eligible"], false);
    assert!(arr[0]["skipReason"]
        .as_str()
        .unwrap()
        .contains("Container profiles"));

    let run_resp = client
        .post(format!("{}/api/rpc/run_fleet_update", base))
        .header("Authorization", format!("Bearer {}", paired.token))
        .header("X-Helix-Device-Id", &paired.device_id)
        .json(&json!({
            "request": {
                "nodeIds": [node.id],
                "scope": "all"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_resp.status(), reqwest::StatusCode::OK);
    let run_body: Value = run_resp.json().await.unwrap();
    assert_eq!(run_body["totalNodes"], 1);
    assert_eq!(run_body["skippedNodes"], 1);
    assert_eq!(run_body["failedNodes"], 0);
    assert_eq!(run_body["nodes"][0]["stage"], "skipped");

    let _ = shutdown_tx.send(());
    let _ = server_handle.await;
}
