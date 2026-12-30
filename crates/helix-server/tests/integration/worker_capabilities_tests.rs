use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service;
use helix_core::worker_nodes::{create_worker_node, probe_worker_node, UpsertWorkerNodeInput};
use helix_server::{build_router, start_server_on, ServerState};

#[tokio::test]
async fn coordinator_pairs_and_probes_peer_helix_server_capabilities() {
    // 1. Start a real in-process peer helix-server on an ephemeral localhost port.
    let peer_db = init_memory_db().await.unwrap();
    service::create_agent_connection(
        &peer_db,
        "Peer Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"echo"}"#.to_string(),
        None,
    )
    .await
    .unwrap();

    let peer_state = ServerState::new(peer_db);
    let pairing = peer_state.auth.generate_pairing_code().await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(peer_state.clone(), None);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();

    let server_handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, shutdown_rx).await;
    });

    // 2. On the coordinator DB, create a worker_node using the peer's pairing code.
    let coord_db = init_memory_db().await.unwrap();
    let coord_store = SecretStore::ephemeral();
    let peer_url = format!("http://{}", addr);

    let node = create_worker_node(
        &coord_db,
        &coord_store,
        UpsertWorkerNodeInput {
            name: "Local Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url,
            auth_token: None,
            device_id: None,
            pairing_code: Some(pairing.code),
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["test".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert!(node.has_token);
    assert_eq!(node.os.as_deref(), Some(std::env::consts::OS));

    // 3. Probe the peer's /api/worker/capabilities endpoint using the paired token.
    let probe = probe_worker_node(&coord_db, &coord_store, &node.id)
        .await
        .unwrap();
    assert!(probe.online, "expected peer to be online: {:?}", probe.error);
    let caps = probe.capabilities.expect("expected capabilities payload");
    assert_eq!(caps.os, std::env::consts::OS);
    assert_eq!(caps.arch, std::env::consts::ARCH);
    assert_eq!(caps.agents.len(), 1);
    assert_eq!(caps.agents[0].name, "Peer Agent");

    let _ = shutdown_tx.send(());
    let _ = server_handle.await;
}

#[tokio::test]
async fn coordinator_lists_peer_agent_connections_including_kind_and_default() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_omp = service::create_agent_connection_with_kind(
        &peer_db,
        "Peer OMP".to_string(),
        "stdio".to_string(),
        r#"{"command":"omp"}"#.to_string(),
        None,
        Some("omp".to_string()),
    )
    .await
    .unwrap();
    let peer_custom = service::create_agent_connection_with_kind(
        &peer_db,
        "Peer Custom".to_string(),
        "stdio".to_string(),
        r#"{"command":"custom-agent"}"#.to_string(),
        None,
        Some("custom-kind".to_string()),
    )
    .await
    .unwrap();

    let peer_state = ServerState::new(peer_db);
    let pairing = peer_state.auth.generate_pairing_code().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(peer_state.clone(), None);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let server_handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, shutdown_rx).await;
    });

    let coord_db = init_memory_db().await.unwrap();
    let coord_store = SecretStore::ephemeral();
    let node = create_worker_node(
        &coord_db,
        &coord_store,
        UpsertWorkerNodeInput {
            name: "Local Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://{}", addr),
            auth_token: None,
            device_id: None,
            pairing_code: Some(pairing.code),
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let agents = helix_core::worker_nodes::list_worker_agent_connections(
        &coord_db,
        &coord_store,
        &node.id,
    )
    .await
    .unwrap();
    let _ = shutdown_tx.send(());
    let _ = server_handle.await;

    assert_eq!(agents.len(), 2);
    let omp = agents
        .iter()
        .find(|a| a.id == peer_omp.id)
        .expect("peer omp agent listed");
    assert_eq!(omp.name, "Peer OMP");
    assert_eq!(omp.kind.as_deref(), Some("omp"));
    assert!(omp.is_default);
    let custom = agents
        .iter()
        .find(|a| a.id == peer_custom.id)
        .expect("peer custom agent listed");
    assert_eq!(custom.name, "Peer Custom");
    assert_eq!(custom.kind.as_deref(), Some("custom-kind"));
    assert!(!custom.is_default);
}

#[tokio::test]
async fn coordinator_list_worker_agent_connections_rpc_roundtrips() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_omp = service::create_agent_connection_with_kind(
        &peer_db,
        "Peer OMP".to_string(),
        "stdio".to_string(),
        r#"{"command":"omp"}"#.to_string(),
        None,
        Some("omp".to_string()),
    )
    .await
    .unwrap();
    let peer_state = ServerState::new(peer_db);
    let pairing = peer_state.auth.generate_pairing_code().await;
    let peer_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peer_addr = peer_listener.local_addr().unwrap();
    let peer_router = build_router(peer_state.clone(), None);
    let (peer_shutdown_tx, peer_shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let peer_handle = tokio::spawn(async move {
        let _ = start_server_on(peer_listener, peer_router, peer_shutdown_rx).await;
    });

    let coord_state = ServerState::new(init_memory_db().await.unwrap());
    let node = create_worker_node(
        &coord_state.db,
        &coord_state.acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Local Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://{}", peer_addr),
            auth_token: None,
            device_id: None,
            pairing_code: Some(pairing.code),
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let coord_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let coord_addr = coord_listener.local_addr().unwrap();
    let coord_router = build_router(coord_state.clone(), None);
    let (coord_shutdown_tx, coord_shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let coord_handle = tokio::spawn(async move {
        let _ = start_server_on(coord_listener, coord_router, coord_shutdown_rx).await;
    });

    let client = reqwest::Client::new();
    let coord_base = format!("http://{}", coord_addr);
    let device_id = "coord-worker-list-device";
    let code = coord_state.auth.generate_pairing_code().await.code;
    let pair_resp: serde_json::Value = client
        .post(format!("{}/api/auth/pair", coord_base))
        .json(&serde_json::json!({
            "code": code,
            "deviceId": device_id,
            "deviceName": "Coordinator Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    let rpc_resp = client
        .post(format!("{}/api/rpc/list_worker_agent_connections", coord_base))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", device_id)
        .json(&serde_json::json!({ "nodeId": node.id }))
        .send()
        .await
        .unwrap();
    assert!(rpc_resp.status().is_success());
    let listed: serde_json::Value = rpc_resp.json().await.unwrap();

    let _ = coord_shutdown_tx.send(());
    let _ = peer_shutdown_tx.send(());
    let _ = coord_handle.await;
    let _ = peer_handle.await;

    let agents = listed.as_array().expect("agent summary array");
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["id"], peer_omp.id);
    assert_eq!(agents[0]["name"], "Peer OMP");
    assert_eq!(agents[0]["kind"], "omp");
    assert_eq!(agents[0]["isDefault"], true);
}
