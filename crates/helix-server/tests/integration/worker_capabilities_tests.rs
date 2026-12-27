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
