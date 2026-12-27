use helix_core::db::init_memory_db;
use helix_core::worker_nodes::{
    create_worker_node, probe_worker_node_with_ssh_and_cache, RemoteWorkerTelemetry,
    UpsertWorkerNodeInput, WorkerTelemetryCache, WORKER_KIND_REMOTE_HELIX,
};
use helix_server::{build_router, start_server_on, ServerState};
use serde_json::{json, Value};
use tokio::net::TcpListener;

#[tokio::test]
async fn worker_telemetry_endpoint_and_capabilities_roundtrip() {
    // 1. Start a real in-process peer helix-server on an ephemeral localhost port.
    let peer_db = init_memory_db().await.expect("peer db");
    let peer_state = ServerState::new(peer_db);
    let peer_pairing = peer_state.auth.generate_pairing_code().await;

    let peer_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind peer");
    let peer_addr = peer_listener.local_addr().unwrap();
    let peer_router = build_router(peer_state.clone(), None);
    let (peer_tx, peer_rx) = tokio::sync::oneshot::channel::<()>();
    let peer_handle = tokio::spawn(async move {
        let _ = start_server_on(peer_listener, peer_router, peer_rx).await;
    });

    let client = reqwest::Client::new();
    let peer_base = format!("http://{}", peer_addr);

    // 2. Unauthenticated request to /api/worker/telemetry is rejected with 401.
    let unauth_resp = client
        .get(format!("{}/api/worker/telemetry", peer_base))
        .send()
        .await
        .expect("send unauth");
    assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. Pair a coordinator device with the peer via /api/auth/pair.
    let pair_resp = client
        .post(format!("{}/api/auth/pair", peer_base))
        .json(&json!({
            "code": peer_pairing.code,
            "deviceId": "coord-tel-test",
            "deviceName": "Coordinator"
        }))
        .send()
        .await
        .expect("pair");
    assert_eq!(pair_resp.status(), reqwest::StatusCode::OK);
    let pair_json: Value = pair_resp.json().await.expect("pair json");
    let peer_token = pair_json["token"].as_str().expect("token").to_string();

    // 4. Authenticated GET /api/worker/telemetry returns valid RemoteWorkerTelemetry.
    let tel_resp = client
        .get(format!("{}/api/worker/telemetry", peer_base))
        .header("Authorization", format!("Bearer {}", peer_token))
        .header("X-Helix-Device-Id", "coord-tel-test")
        .send()
        .await
        .expect("get telemetry");
    assert_eq!(tel_resp.status(), reqwest::StatusCode::OK);
    let telemetry: RemoteWorkerTelemetry = tel_resp.json().await.expect("parse telemetry");
    assert!(telemetry.ram_total_bytes > 0);
    assert!(!telemetry.collected_at.is_empty());

    // 5. Coordinator probes peer -> /api/worker/capabilities returns telemetry in 1 round-trip
    //    and populates WorkerTelemetryCache.
    let coord_db = init_memory_db().await.expect("coord db");
    let coord_state = ServerState::new(coord_db.clone());
    let node = create_worker_node(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Peer Linux".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_base.clone(),
            auth_token: Some(peer_token),
            device_id: Some("coord-tel-test".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create node");

    let cache = WorkerTelemetryCache::new();
    let probe = probe_worker_node_with_ssh_and_cache(
        &coord_db,
        &coord_state.acp_manager.secret_store,
        &node.id,
        &coord_state.acp_manager.ssh_tunnels,
        Some(&cache),
    )
    .await
    .expect("probe");
    assert!(probe.online, "probe error: {:?}", probe.error);
    assert!(probe.telemetry.is_some());
    assert!(cache.get(&node.id).is_some());

    // 6. Start coordinator HTTP server and verify POST /api/rpc/get_worker_nodes_telemetry.
    let coord_pairing = coord_state.auth.generate_pairing_code().await;
    let coord_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind coord");
    let coord_addr = coord_listener.local_addr().unwrap();
    let coord_router = build_router(coord_state.clone(), None);
    let (coord_tx, coord_rx) = tokio::sync::oneshot::channel::<()>();
    let coord_handle = tokio::spawn(async move {
        let _ = start_server_on(coord_listener, coord_router, coord_rx).await;
    });

    let coord_base = format!("http://{}", coord_addr);
    let coord_pair: Value = client
        .post(format!("{}/api/auth/pair", coord_base))
        .json(&json!({
            "code": coord_pairing.code,
            "deviceId": "ui-client",
            "deviceName": "UI"
        }))
        .send()
        .await
        .expect("coord pair")
        .json()
        .await
        .expect("coord pair json");
    let coord_token = coord_pair["token"].as_str().expect("coord token");

    let rpc_resp = client
        .post(format!("{}/api/rpc/get_worker_nodes_telemetry", coord_base))
        .header("Authorization", format!("Bearer {}", coord_token))
        .header("X-Helix-Device-Id", "ui-client")
        .json(&json!({ "refresh": true }))
        .send()
        .await
        .expect("rpc");
    assert_eq!(rpc_resp.status(), reqwest::StatusCode::OK);
    let statuses: Vec<Value> = rpc_resp.json().await.expect("parse statuses");
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0]["nodeId"], node.id);
    assert_eq!(statuses[0]["online"], true);
    assert!(statuses[0]["telemetry"]["ramTotalBytes"].as_u64().unwrap_or(0) > 0);

    let _ = coord_tx.send(());
    let _ = coord_handle.await;
    let _ = peer_tx.send(());
    let _ = peer_handle.await;
}
