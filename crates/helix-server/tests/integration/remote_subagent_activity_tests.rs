use std::sync::Arc;

use axum::extract::Path as AxumPath;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;

use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::worker::RemoteDelegationSnapshot;
use helix_core::worker_nodes::{create_worker_node, UpsertWorkerNodeInput};
use helix_server::{build_router, start_server_on, ServerState};

#[tokio::test]
async fn worker_subagent_activity_endpoint_enforces_auth_and_returns_snapshot() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db);
    let pairing = peer_state.auth.generate_pairing_code().await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(peer_state.clone(), None);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let server_handle = tokio::spawn(async move {
        let _ = start_server_on(listener, router, shutdown_rx).await;
    });

    let base_url = format!("http://{}", addr);
    let client = reqwest::Client::new();

    // Unauthenticated request must be rejected with 401.
    let unauth = client
        .get(format!(
            "{}/api/worker/subagent-activity/11111111-1111-1111-1111-111111111111",
            base_url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Pair via worker_nodes::create_worker_node to obtain a valid worker bearer token.
    let coord_db = init_memory_db().await.unwrap();
    let coord_store = SecretStore::ephemeral();
    let node = create_worker_node(
        &coord_db,
        &coord_store,
        UpsertWorkerNodeInput {
            name: "Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: base_url.clone(),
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
    let token = helix_core::worker_nodes::get_worker_node_token(&coord_db, &coord_store, &node.id)
        .await
        .unwrap()
        .expect("paired worker token");

    let mut req = client
        .get(format!(
            "{}/api/worker/subagent-activity/11111111-1111-1111-1111-111111111111",
            base_url
        ))
        .header("Authorization", format!("Bearer {}", token));
    if let Some(dev_id) = node.device_id.as_deref() {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let authed = req.send().await.unwrap();
    assert_eq!(authed.status(), reqwest::StatusCode::OK);
    let body: service::SubagentActivitySnapshot = authed.json().await.unwrap();
    assert_eq!(body.conversation_id, "11111111-1111-1111-1111-111111111111");

    let _ = shutdown_tx.send(());
    let _ = server_handle.await;
}

#[tokio::test]
async fn read_subagent_activity_with_remote_proxies_to_delegated_worker_node() {
    // 1. Start a mock remote peer HTTP server serving subagent activity for a remote-only conv ID.
    let expected_conv_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    let expected_token = "peer-secret-token";

    let mock_router = Router::new().route(
        "/api/worker/subagent-activity/{conversation_id}",
        get(
            move |headers: HeaderMap, AxumPath(conv_id): AxumPath<String>| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth != format!("Bearer {}", expected_token) {
                    return (
                        axum::http::StatusCode::UNAUTHORIZED,
                        Json(json!({ "error": "unauthorized" })),
                    );
                }
                (
                    axum::http::StatusCode::OK,
                    Json(json!({
                        "conversationId": conv_id,
                        "status": "completed",
                        "entries": [
                            {
                                "stepIndex": 0,
                                "kind": "response",
                                "status": "DONE",
                                "timestamp": "2026-12-23T13:20:00Z",
                                "title": "Response",
                                "text": "Implemented #28 on Linux worker"
                            }
                        ]
                    })),
                )
            },
        ),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    // 2. Configure coordinator DB, AcpSessionManager, and paired remote_helix node.
    let coord_db = init_memory_db().await.unwrap();
    let secret_store = Arc::new(SecretStore::ephemeral());
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(Arc::clone(
        &secret_store,
    )));

    let node = create_worker_node(
        &coord_db,
        secret_store.as_ref(),
        UpsertWorkerNodeInput {
            name: "Linux".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://{}", addr),
            auth_token: Some(expected_token.to_string()),
            device_id: Some("dev-coord-1".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Register a delegated session in the in-memory RemoteDelegationTracker.
    acp_manager
        .remote_delegations
        .upsert(RemoteDelegationSnapshot {
            remote_task_id: "rt-1".to_string(),
            parent_session_id: "parent-sess-1".to_string(),
            session_id: "child-sess-1".to_string(),
            node_id: node.id.clone(),
            node_name: node.name.clone(),
            node_kind: node.kind.clone(),
            title: "Please implement both of these (Linux)".to_string(),
            status: "running".to_string(),
            error: None,
            keep_alive: false,
            remote_session_id: Some("remote-sess-1".to_string()),
            remote_working_dir: Some("/home/dev/helix".to_string()),
            output: String::new(),
            started_at: "2026-12-23T13:00:00Z".to_string(),
            updated_at: "2026-12-23T13:05:00Z".to_string(),
        })
        .await;

    assert_eq!(
        acp_manager
            .remote_delegations
            .find_node_id_for_session("child-sess-1")
            .await
            .as_deref(),
        Some(node.id.as_str())
    );
    assert_eq!(
        acp_manager
            .remote_delegations
            .find_node_id_for_session("parent-sess-1")
            .await
            .as_deref(),
        Some(node.id.as_str())
    );

    // 3. Proxy read via session_id should fetch the remote worker's subagent transcript.
    let snap = service::read_subagent_activity_with_remote(
        &coord_db,
        &acp_manager,
        expected_conv_id.to_string(),
        Some("child-sess-1".to_string()),
    )
    .await
    .unwrap();

    assert_eq!(snap.conversation_id, expected_conv_id);
    assert_eq!(snap.status, "completed");
    assert_eq!(snap.entries.len(), 1);
    assert_eq!(snap.entries[0].text, "Implemented #28 on Linux worker");

    let _ = shutdown_tx.send(());
    let _ = server_handle.await;
}
