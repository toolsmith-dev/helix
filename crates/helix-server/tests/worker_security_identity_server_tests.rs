use std::sync::Arc;

use chrono::Utc;
use futures::SinkExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;

use helix_core::auth::{
    seed_preauthorized_device_with_scopes, SCOPE_RPC_FULL, SCOPE_WORKER_EXEC, SCOPE_WORKER_READ,
};
use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{RemoteHelixWorkerExecutor, WorkerExecContext, WorkerExecutor};
use helix_core::teamwork::{
    get_teamwork_run, update_teamwork_task, upsert_teamwork_tasks, TeamworkRun, TeamworkRunConfig,
    TeamworkTask, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use helix_core::worker_nodes::{
    create_worker_node, get_worker_node, probe_worker_node, set_coordinator_advertise_url,
    upsert_project_node_mapping, UpsertProjectNodeMappingInput, UpsertWorkerNodeInput,
    PERMISSION_MODE_READ_ONLY,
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

async fn seed_run_and_task(
    db: &helix_core::db::Db,
    session_id: &str,
    cfg: &TeamworkRunConfig,
    target_node_id: Option<String>,
) -> (TeamworkRun, TeamworkTask) {
    let run_id = format!("run-{}", Utc::now().timestamp_nanos_opt().unwrap_or(0));
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(session_id)
    .bind("Goal")
    .bind(serde_json::to_string(cfg).unwrap())
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "Test task".to_string(),
            description: "Do something".to_string(),
            assigned_role: "implementer".to_string(),
            depends_on: vec![],
            acceptance_criteria: String::new(),
            agent_connection_id: None,
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    let task = update_teamwork_task(
        db,
        None,
        tasks[0].id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(target_node_id),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let run = get_teamwork_run(db, &run_id).await.unwrap();
    (run, task)
}

#[tokio::test]
async fn health_and_capabilities_expose_stable_environment_id_and_probe_detects_mismatch() {
    let peer_db = init_memory_db().await.unwrap();
    let peer_state = ServerState::new(peer_db.clone());
    let pairing = peer_state.auth.generate_pairing_code().await;
    let (peer_url, peer_shutdown, peer_handle) = spawn_test_server(peer_state.clone()).await;

    let client = reqwest::Client::new();
    let h1: Value = client
        .get(format!("{}/api/health", peer_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let h2: Value = client
        .get(format!("{}/api/health", peer_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let env_id_1 = h1["environmentId"].as_str().expect("health environmentId");
    let env_id_2 = h2["environmentId"].as_str().expect("health environmentId");
    assert_eq!(env_id_1, env_id_2);

    // Pair coordinator with peer -> environment_id is pinned automatically
    let coord_db = init_memory_db().await.unwrap();
    let coord_store = SecretStore::ephemeral();
    let node = create_worker_node(
        &coord_db,
        &coord_store,
        UpsertWorkerNodeInput {
            name: "Pinned Peer".to_string(),
            kind: "remote_helix".to_string(),
            url: peer_url.clone(),
            pairing_code: Some(pairing.code),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(node.environment_id.as_deref(), Some(env_id_1));

    // Probe succeeds while environment_id matches
    let probe_ok = probe_worker_node(&coord_db, &coord_store, &node.id)
        .await
        .unwrap();
    assert!(probe_ok.online, "probe should succeed: {:?}", probe_ok.error);
    assert_eq!(
        probe_ok
            .capabilities
            .as_ref()
            .and_then(|c| c.environment_id.as_deref()),
        Some(env_id_1)
    );

    // Simulate a host swap: peer DB now has a DIFFERENT server_environment_id
    service::set_app_setting(&peer_db, "server_environment_id", "00000000-0000-4000-8000-00000000dead")
        .await
        .unwrap();

    // Probe MUST fail fast on environment_id mismatch and NOT overwrite pinned id
    let probe_mismatch = probe_worker_node(&coord_db, &coord_store, &node.id)
        .await
        .unwrap();
    assert!(!probe_mismatch.online);
    assert!(probe_mismatch
        .error
        .as_deref()
        .unwrap_or("")
        .contains("environment_id mismatch"));
    let still_pinned = get_worker_node(&coord_db, &node.id).await.unwrap();
    assert_eq!(still_pinned.environment_id.as_deref(), Some(env_id_1));

    // Dispatch via RemoteHelixWorkerExecutor MUST also fail fast on mismatch
    set_coordinator_advertise_url(&coord_db, Some("http://127.0.0.1:7878".to_string()))
        .await
        .unwrap();
    let proj = service::create_project(
        &coord_db,
        "Test".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    upsert_project_node_mapping(
        &coord_db,
        UpsertProjectNodeMappingInput {
            project_id: proj.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/tmp/repo".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();
    let sess = service::create_session(&coord_db, Some(proj.id.clone()), "Parent".to_string(), None)
        .await
        .unwrap();
    let cfg = TeamworkRunConfig::default();
    let (run, task) = seed_run_and_task(&coord_db, &sess.id, &cfg, Some(node.id.clone())).await;

    let acp_mgr = Arc::new(AcpSessionManager::with_secret_store(Arc::new(coord_store)));
    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());
    let outcome = exec
        .execute(WorkerExecContext {
            sink: None,
            db: coord_db.clone(),
            acp_manager: acp_mgr,
            run,
            cfg,
            task,
        })
        .await;
    assert_eq!(outcome.status, "failed");
    assert!(outcome
        .error
        .as_deref()
        .unwrap_or("")
        .contains("environment_id mismatch"));

    let _ = peer_shutdown.send(());
    let _ = peer_handle.await;
}

#[tokio::test]
async fn ws_ticket_is_single_use_and_scoped_tokens_are_enforced() {
    let db = init_memory_db().await.unwrap();
    seed_preauthorized_device_with_scopes(&db, "dev-read", "Reader", "tok-read", SCOPE_WORKER_READ)
        .await
        .unwrap();
    seed_preauthorized_device_with_scopes(&db, "dev-exec", "Executor", "tok-exec", SCOPE_WORKER_EXEC)
        .await
        .unwrap();
    seed_preauthorized_device_with_scopes(&db, "dev-full", "Admin", "tok-full", SCOPE_RPC_FULL)
        .await
        .unwrap();

    let state = ServerState::new(db);
    let (base_url, shutdown_tx, handle) = spawn_test_server(state.clone()).await;
    let client = reqwest::Client::new();

    // 1. worker:read -> allowed on /api/worker/capabilities & /api/auth/ws-ticket, forbidden on /api/worker/tasks & /api/devices & /api/rpc/*
    let r_caps = client
        .get(format!("{}/api/worker/capabilities", base_url))
        .header("Authorization", "Bearer tok-read")
        .header("X-Helix-Device-Id", "dev-read")
        .send()
        .await
        .unwrap();
    assert_eq!(r_caps.status(), StatusCode::OK);

    let r_tasks = client
        .post(format!("{}/api/worker/tasks", base_url))
        .header("Authorization", "Bearer tok-read")
        .header("X-Helix-Device-Id", "dev-read")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_tasks.status(), StatusCode::FORBIDDEN);

    let r_rpc = client
        .post(format!("{}/api/rpc/list_projects", base_url))
        .header("Authorization", "Bearer tok-read")
        .header("X-Helix-Device-Id", "dev-read")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_rpc.status(), StatusCode::FORBIDDEN);

    // 2. worker:exec -> allowed on /api/worker/capabilities and /api/worker/tasks (gets 400 validation, not 403), forbidden on /api/devices
    let e_devices = client
        .get(format!("{}/api/devices", base_url))
        .header("Authorization", "Bearer tok-exec")
        .header("X-Helix-Device-Id", "dev-exec")
        .send()
        .await
        .unwrap();
    assert_eq!(e_devices.status(), StatusCode::FORBIDDEN);

    let e_tasks = client
        .post(format!("{}/api/worker/tasks", base_url))
        .header("Authorization", "Bearer tok-exec")
        .header("X-Helix-Device-Id", "dev-exec")
        .json(&json!({
            "runId": "r1",
            "taskKey": "T1",
            "title": "Test",
            "prompt": "",
            "workingDir": "",
            "coordinatorMcpUrl": "http://127.0.0.1:1",
            "coordinatorMcpToken": "t"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(e_tasks.status(), StatusCode::BAD_REQUEST);

    // 3. rpc:full -> allowed on /api/devices
    let f_devices = client
        .get(format!("{}/api/devices", base_url))
        .header("Authorization", "Bearer tok-full")
        .header("X-Helix-Device-Id", "dev-full")
        .send()
        .await
        .unwrap();
    assert_eq!(f_devices.status(), StatusCode::OK);

    // 4. POST /api/auth/ws-ticket -> single-use WS upgrade at /api/events?ticket=...
    let ticket_resp: Value = client
        .post(format!("{}/api/auth/ws-ticket", base_url))
        .header("Authorization", "Bearer tok-read")
        .header("X-Helix-Device-Id", "dev-read")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ticket = ticket_resp["ticket"].as_str().expect("ticket string");
    assert!(ticket.starts_with("hwt_"));

    let ws_base = base_url.replacen("http://", "ws://", 1);
    let ws_url = format!("{}/api/events?ticket={}", ws_base, ticket);

    // First upgrade succeeds
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect("first WS upgrade with ticket should succeed");
    let _ = ws_stream.close(None).await;

    // Second upgrade with the SAME ticket MUST fail (single-use)
    let second_res = tokio_tungstenite::connect_async(&ws_url).await;
    assert!(
        second_res.is_err(),
        "reusing a single-use WS ticket must be rejected"
    );

    // Backwards-compatible legacy query auth (?token=...&deviceId=...) still works
    let legacy_ws_url = format!("{}/api/events?token=tok-read&deviceId=dev-read", ws_base);
    let (mut legacy_stream, _) = tokio_tungstenite::connect_async(&legacy_ws_url)
        .await
        .expect("legacy bearer query WS upgrade should still succeed");
    let _ = legacy_stream.close(None).await;

    let _ = shutdown_tx.send(());
    let _ = handle.await;
}

#[tokio::test]
async fn remote_dispatch_enforces_worker_node_max_permission_mode_ceiling() {
    use axum::extract::ws::WebSocketUpgrade;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};

    let captured_spec: Arc<AsyncMutex<Option<Value>>> = Arc::new(AsyncMutex::new(None));
    let captured_for_route = captured_spec.clone();

    let app = Router::new()
        .route(
            "/api/health",
            get(|| async {
                Json(json!({
                    "status": "ok",
                    "environmentId": "env-ceiling-test",
                    "os": "linux",
                    "arch": "x86_64",
                    "version": "0.1.0"
                }))
            }),
        )
        .route(
            "/api/auth/ws-ticket",
            post(|| async {
                Json(json!({
                    "ticket": "hwt_mock_ticket",
                    "expiresAt": "2099-01-01T00:00:00Z"
                }))
            }),
        )
        .route(
            "/api/events",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket| async move {
                    // Close cleanly shortly after dispatch
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    let _ = socket.close().await;
                })
                .into_response()
            }),
        )
        .route(
            "/api/worker/tasks",
            post(move |Json(body): Json<Value>| {
                let slot = captured_for_route.clone();
                async move {
                    *slot.lock().await = Some(body);
                    (
                        StatusCode::ACCEPTED,
                        Json(json!({ "remoteTaskId": "rt-1", "status": "accepted" })),
                    )
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let srv_handle = tokio::spawn(async move {
        let _ = start_server_on(listener, app, rx).await;
    });

    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();
    set_coordinator_advertise_url(&db, Some("http://127.0.0.1:7878".to_string()))
        .await
        .unwrap();

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Read-Only Worker".to_string(),
            kind: "remote_helix".to_string(),
            url: format!("http://{}", addr),
            auth_token: Some("tok-1".to_string()),
            device_id: Some("dev-1".to_string()),
            max_permission_mode: Some(PERMISSION_MODE_READ_ONLY.to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let proj = service::create_project(
        &db,
        "Ceiling Project".to_string(),
        String::new(),
        String::new(),
        ".".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: proj.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/tmp/repo".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();
    let sess = service::create_session(&db, Some(proj.id.clone()), "Parent".to_string(), None)
        .await
        .unwrap();
    let cfg = TeamworkRunConfig {
        auto_approve_workers: true,
        ..Default::default()
    };
    let (run, task) = seed_run_and_task(&db, &sess.id, &cfg, Some(node.id.clone())).await;

    let acp_mgr = Arc::new(AcpSessionManager::with_secret_store(Arc::new(store)));
    let exec = RemoteHelixWorkerExecutor::new(node.id.clone());
    let _ = exec
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_mgr,
            run,
            cfg,
            task,
        })
        .await;

    let spec = captured_spec
        .lock()
        .await
        .clone()
        .expect("expected POST /api/worker/tasks to be dispatched");
    assert_eq!(
        spec["autoApprove"].as_bool(),
        Some(false),
        "autoApprove must be clamped to false when maxPermissionMode is read_only"
    );
    assert_eq!(
        spec["maxPermissionMode"].as_str(),
        Some(PERMISSION_MODE_READ_ONLY)
    );

    // Also verify TOFU pinned environment_id on dispatch!
    let updated_node = get_worker_node(&db, &node.id).await.unwrap();
    assert_eq!(
        updated_node.environment_id.as_deref(),
        Some("env-ceiling-test")
    );

    let _ = tx.send(());
    let _ = srv_handle.await;
}
