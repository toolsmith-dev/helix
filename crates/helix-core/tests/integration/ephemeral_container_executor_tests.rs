use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use futures::SinkExt;
use helix_core::auth::{seed_preauthorized_device, verify_device_token};
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    select_worker_executor_for_task, EphemeralContainerExecutor, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_task, update_teamwork_task, upsert_teamwork_tasks, TeamworkRun, TeamworkRunConfig,
    TeamworkTask, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use helix_core::worker::{
    build_run_args, parse_mapped_port, ActiveWorkerContainer, ContainerLaunchRequest,
    ContainerProfileConfig, ContainerRuntime, StartedContainer,
};
use helix_core::worker_nodes::{
    set_coordinator_advertise_url, UpsertProjectNodeMappingInput, UpsertWorkerNodeInput,
    WORKER_KIND_CONTAINER_PROFILE,
};
use serde_json::json;
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message as WsMessage;

#[derive(Default)]
struct MockContainerRuntime {
    started_requests: Mutex<Vec<ContainerLaunchRequest>>,
    removed_containers: Mutex<Vec<(String, String)>>,
    base_url_to_return: Mutex<String>,
    container_id_to_return: Mutex<String>,
    start_error: Mutex<Option<String>>,
}

impl MockContainerRuntime {
    fn new(container_id: &str, base_url: &str) -> Self {
        Self {
            started_requests: Mutex::new(Vec::new()),
            removed_containers: Mutex::new(Vec::new()),
            base_url_to_return: Mutex::new(base_url.to_string()),
            container_id_to_return: Mutex::new(container_id.to_string()),
            start_error: Mutex::new(None),
        }
    }

    fn started(&self) -> Vec<ContainerLaunchRequest> {
        self.started_requests.lock().unwrap().clone()
    }

    fn removed(&self) -> Vec<(String, String)> {
        self.removed_containers.lock().unwrap().clone()
    }
}

#[async_trait]
impl ContainerRuntime for MockContainerRuntime {
    async fn start(&self, req: &ContainerLaunchRequest) -> Result<StartedContainer, String> {
        self.started_requests.lock().unwrap().push(req.clone());
        if let Some(err) = self.start_error.lock().unwrap().clone() {
            return Err(err);
        }
        Ok(StartedContainer {
            container_id: self.container_id_to_return.lock().unwrap().clone(),
            base_url: self.base_url_to_return.lock().unwrap().clone(),
        })
    }

    async fn remove(&self, runtime: &str, container_id: &str) -> Result<(), String> {
        self.removed_containers
            .lock()
            .unwrap()
            .push((runtime.to_string(), container_id.to_string()));
        Ok(())
    }
}

async fn seed_container_run_and_task(
    db: &helix_core::db::Db,
    node_id: &str,
) -> (String, TeamworkRun, TeamworkTask) {
    let project = service::create_project(
        db,
        "Container Test Project".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(
        db,
        Some(project.id.clone()),
        "Coordinator Session".to_string(),
        None,
    )
    .await
    .unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let cfg = TeamworkRunConfig::default();
    let cfg_json = serde_json::to_string(&cfg).unwrap();
    query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
    )
    .bind(&run_id)
    .bind(&session.id)
    .bind("Run tests in container")
    .bind(&cfg_json)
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
            title: "Container verification".to_string(),
            description: "Verify inside ephemeral container".to_string(),
            acceptance_criteria: "Tests pass".to_string(),
            assigned_role: "tester".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
        }],
    )
    .await
    .unwrap();

    let task = update_teamwork_task(
        db,
        None,
        tasks[0].id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(Some(node_id.to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&task.id)
        .execute(db)
        .await
        .unwrap();
    let task = get_teamwork_task(db, &task.id).await.unwrap();

    let run = helix_core::teamwork::get_teamwork_run(db, &run_id)
        .await
        .unwrap();
    (project.id, run, task)
}

#[test]
fn container_profile_config_parses_validates_and_builds_cli_args() {
    let raw = json!({
        "runtime": "podman",
        "image": "helix-worker:latest",
        "env": { "RUST_LOG": "info", "FOO": "bar" },
        "volumes": ["/host/cache:/root/.cargo"],
        "network": "helix-net",
        "port": 7900,
        "extraArgs": ["--cpus=2", "--memory=4g"],
        "workingDir": "/workspace"
    })
    .to_string();

    let cfg = ContainerProfileConfig::from_json(&raw).unwrap();
    assert_eq!(cfg.runtime, "podman");
    assert_eq!(cfg.image, "helix-worker:latest");
    assert_eq!(cfg.port, 7900);
    assert_eq!(cfg.network.as_deref(), Some("helix-net"));
    assert_eq!(cfg.volumes, vec!["/host/cache:/root/.cargo"]);
    assert_eq!(cfg.extra_args, vec!["--cpus=2", "--memory=4g"]);

    // Reject missing image
    let missing_img = ContainerProfileConfig::from_json(r#"{"runtime":"docker"}"#).unwrap_err();
    assert!(missing_img.contains("image"));

    // Reject unsupported runtime
    let bad_rt =
        ContainerProfileConfig::from_json(r#"{"runtime":"lxc","image":"helix-worker:latest"}"#)
            .unwrap_err();
    assert!(bad_rt.contains("Unsupported container runtime"));

    // Verify CLI run args
    let req = ContainerLaunchRequest {
        runtime: cfg.runtime.clone(),
        image: cfg.image.clone(),
        container_name: "helix-worker-test".to_string(),
        internal_port: cfg.port,
        env: cfg.env.clone(),
        volumes: cfg.volumes.clone(),
        network: cfg.network.clone(),
        extra_args: cfg.extra_args.clone(),
        command: vec![
            "helix-server".to_string(),
            "--host".to_string(),
            "0.0.0.0".to_string(),
            "--port".to_string(),
            "7900".to_string(),
        ],
    };
    let args = build_run_args(&req);
    assert!(args.windows(2).any(|w| w == ["-p", "127.0.0.1:0:7900"]));
    assert!(args.windows(2).any(|w| w == ["--network", "helix-net"]));
    assert!(args.windows(2).any(|w| w == ["-e", "FOO=bar"]));
    assert!(args.windows(2).any(|w| w == ["-e", "RUST_LOG=info"]));
    assert!(args
        .windows(2)
        .any(|w| w == ["-v", "/host/cache:/root/.cargo"]));
    assert!(args.contains(&"--cpus=2".to_string()));
    assert!(args.contains(&"helix-worker:latest".to_string()));

    // Host network omits -p
    let mut host_req = req.clone();
    host_req.network = Some("host".to_string());
    let host_args = build_run_args(&host_req);
    assert!(!host_args.contains(&"-p".to_string()));

    // Port mapping parser
    assert_eq!(parse_mapped_port("127.0.0.1:49152\n").unwrap(), 49152);
    assert_eq!(
        parse_mapped_port("0.0.0.0:55555\n[::]:55555\n").unwrap(),
        55555
    );
    assert_eq!(parse_mapped_port("[::]:40000").unwrap(), 40000);
    assert!(parse_mapped_port("").is_err());
}

#[tokio::test]
async fn seed_preauthorized_device_authenticates_ephemeral_token() {
    let db = init_memory_db().await.unwrap();
    seed_preauthorized_device(&db, "ephemeral-dev-1", "Ephemeral Coord", "secret-tok-123")
        .await
        .unwrap();

    assert!(verify_device_token(&db, "secret-tok-123", "ephemeral-dev-1")
        .await
        .unwrap());
    assert!(!verify_device_token(&db, "wrong-tok", "ephemeral-dev-1")
        .await
        .unwrap());
    assert!(!verify_device_token(&db, "secret-tok-123", "wrong-dev")
        .await
        .unwrap());
}

/// Minimal mock peer server that handles:
/// - `GET /api/health` (fails `fail_health_count` times with 503, then returns 200 OK)
/// - `GET /api/events` (WebSocket upgrade broadcasting worker events)
/// - `POST /api/worker/tasks` (marks coordinator task completed, emits `worker:finished`, returns 202)
async fn spawn_mock_container_peer(
    db: helix_core::db::Db,
    task_id: String,
    fail_health_count: usize,
) -> (String, Arc<AtomicUsize>, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{}", addr);

    let health_calls = Arc::new(AtomicUsize::new(0));
    let seen_auth_headers = Arc::new(Mutex::new(Vec::<String>::new()));
    let (ws_tx, _) = broadcast::channel::<String>(32);

    let health_calls_srv = health_calls.clone();
    let seen_auth_srv = seen_auth_headers.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let db = db.clone();
            let task_id = task_id.clone();
            let health_calls = health_calls_srv.clone();
            let seen_auth = seen_auth_srv.clone();
            let ws_tx = ws_tx.clone();

            tokio::spawn(async move {
                // Peek the HTTP request line + headers
                let mut buf = vec![0u8; 8192];
                let Ok(n) = stream.peek(&mut buf).await else {
                    return;
                };
                let preview = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = preview.lines().next().unwrap_or("");

                if first_line.starts_with("GET /api/events") {
                    if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                        let mut rx = ws_tx.subscribe();
                        while let Ok(msg) = rx.recv().await {
                            if ws.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    return;
                }

                // Read full HTTP request
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let Ok(read_n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if read_n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..read_n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let headers_str = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in headers_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                    if k.eq_ignore_ascii_case("authorization") {
                                        seen_auth.lock().unwrap().push(v.trim().to_string());
                                    }
                                }
                            }
                        }
                    }
                    if let Some(hend) = header_end {
                        if req_buf.len() >= hend + content_length {
                            break;
                        }
                    }
                }

                let req_text = String::from_utf8_lossy(&req_buf);
                let req_line = req_text.lines().next().unwrap_or("");

                if req_line.starts_with("GET /api/health") {
                    let attempt = health_calls.fetch_add(1, Ordering::SeqCst);
                    if attempt < fail_health_count {
                        let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"{"status":"ok","os":"linux","arch":"x86_64","version":"0.1.0"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                    return;
                }

                if req_line.starts_with("POST /api/worker/tasks") {
                    let hend = header_end.unwrap_or(req_buf.len());
                    let body_bytes = &req_buf[hend..];
                    let spec: serde_json::Value =
                        serde_json::from_slice(body_bytes).unwrap_or_default();
                    let remote_task_id = spec
                        .get("remoteTaskId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("rt-mock")
                        .to_string();

                    let resp_body = json!({
                        "remoteTaskId": remote_task_id,
                        "status": "accepted"
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;

                    // Simulate MCP report_task_result + WS events
                    let _ = query(
                        "UPDATE teamwork_tasks SET status = 'completed', result_summary = 'Container tests passed', updated_at = ? WHERE id = ?",
                    )
                    .bind(&Utc::now())
                    .bind(&task_id)
                    .execute(&db)
                    .await;

                    let chunk_evt = json!({
                        "event": "worker:chunk",
                        "payload": {
                            "remoteTaskId": remote_task_id,
                            "kind": "text",
                            "delta": "All container tests passed!"
                        }
                    })
                    .to_string();
                    let _ = ws_tx.send(chunk_evt);

                    let fin_evt = json!({
                        "event": "worker:finished",
                        "payload": {
                            "remoteTaskId": remote_task_id,
                            "status": "completed",
                            "durationMs": 42
                        }
                    })
                    .to_string();
                    let _ = ws_tx.send(fin_evt);
                    return;
                }

                let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    (base_url, health_calls, seen_auth_headers)
}

#[tokio::test]
async fn ephemeral_container_executor_launches_polls_health_delegates_and_cleans_up() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());
    set_coordinator_advertise_url(&db, Some("http://127.0.0.1:7878".to_string()))
        .await
        .unwrap();

    let profile_json = json!({
        "runtime": "podman",
        "image": "helix-worker:test",
        "env": { "RUST_LOG": "debug" },
        "volumes": ["/tmp/cache:/cache"],
        "network": "bridge",
        "port": 7878,
        "extraArgs": ["--cpus=2"]
    })
    .to_string();

    let node = service::create_worker_node(
        &db,
        &acp_manager,
        UpsertWorkerNodeInput {
            name: "Ephemeral Linux".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".to_string(), "container".to_string()],
            default_agent_connection_id: None,
            config_json: profile_json,
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let (project_id, run, task) = seed_container_run_and_task(&db, &node.id).await;

    // Use sync_strategy = "none" so we don't need a real git repo in temp_dir
    service::upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id,
            node_id: node.id.clone(),
            remote_working_dir: "/workspace".to_string(),
            sync_strategy: "none".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();

    // First 2 /api/health calls return 503, 3rd returns 200 OK
    let (peer_url, health_calls, seen_auth) =
        spawn_mock_container_peer(db.clone(), task.id.clone(), 2).await;
    let runtime = Arc::new(MockContainerRuntime::new("mock-cid-1", &peer_url));

    let executor = EphemeralContainerExecutor::with_runtime(
        node.id.clone(),
        runtime.clone(),
        Duration::from_millis(20),
        Duration::from_secs(5),
    );

    let outcome = executor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run: run.clone(),
            cfg: TeamworkRunConfig::default(),
            task: task.clone(),
        })
        .await;

    assert_eq!(outcome.status, "completed");
    assert!(outcome.error.is_none());

    // Verify container was launched with expected profile + ephemeral credentials
    let started = runtime.started();
    assert_eq!(started.len(), 1);
    let req = &started[0];
    assert_eq!(req.runtime, "podman");
    assert_eq!(req.image, "helix-worker:test");
    assert_eq!(req.env.get("RUST_LOG").map(String::as_str), Some("debug"));
    let ephemeral_tok = req.env.get("HELIX_WORKER_TOKEN").cloned().unwrap();
    assert!(!ephemeral_tok.is_empty());
    assert!(req.env.contains_key("HELIX_WORKER_DEVICE_ID"));
    assert_eq!(req.volumes, vec!["/tmp/cache:/cache"]);
    assert_eq!(req.network.as_deref(), Some("bridge"));
    assert_eq!(req.extra_args, vec!["--cpus=2"]);

    // Verify health endpoint was polled 3 times (2x 503 + 1x 200)
    assert_eq!(health_calls.load(Ordering::SeqCst), 3);

    // Verify RemoteHelixWorkerExecutor authenticated with the ephemeral token
    let auths = seen_auth.lock().unwrap().clone();
    assert!(auths
        .iter()
        .any(|h| h == &format!("Bearer {}", ephemeral_tok)));

    // Verify resolved_os was persisted from /api/health
    let final_task = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(final_task.resolved_os.as_deref(), Some("linux"));

    // Verify guaranteed container cleanup occurred
    assert_eq!(
        runtime.removed(),
        vec![("podman".to_string(), "mock-cid-1".to_string())]
    );
    assert!(acp_manager.active_worker_containers.lock().await.is_empty());
}

#[tokio::test]
async fn ephemeral_container_executor_cleans_up_on_health_timeout_and_delegation_error() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let node = service::create_worker_node(
        &db,
        &acp_manager,
        UpsertWorkerNodeInput {
            name: "Failing Container".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: json!({
                "runtime": "docker",
                "image": "helix-worker:latest",
            })
            .to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Case 1: Health endpoint always returns 503 -> timeout -> container MUST be removed
    let (_project_id, run, task) = seed_container_run_and_task(&db, &node.id).await;
    let (unhealthy_url, _, _) = spawn_mock_container_peer(db.clone(), task.id.clone(), 999).await;
    let runtime1 = Arc::new(MockContainerRuntime::new("cid-unhealthy", &unhealthy_url));
    let exec1 = EphemeralContainerExecutor::with_runtime(
        node.id.clone(),
        runtime1.clone(),
        Duration::from_millis(20),
        Duration::from_millis(90),
    );
    let outcome1 = exec1
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run: run.clone(),
            cfg: TeamworkRunConfig::default(),
            task: task.clone(),
        })
        .await;
    assert_eq!(outcome1.status, "failed");
    assert!(outcome1
        .error
        .as_deref()
        .unwrap_or("")
        .contains("failed health check"));
    assert_eq!(
        runtime1.removed(),
        vec![("docker".to_string(), "cid-unhealthy".to_string())]
    );

    // Case 2: Health succeeds, but delegation fails (mock peer does not accept push-bundle upload) -> container MUST be removed
    let (_project_id2, run2, task2) = seed_container_run_and_task(&db, &node.id).await;
    let (healthy_url, _, _) = spawn_mock_container_peer(db.clone(), task2.id.clone(), 0).await;
    let runtime2 = Arc::new(MockContainerRuntime::new("cid-deleg-err", &healthy_url));
    let exec2 = EphemeralContainerExecutor::with_runtime(
        node.id.clone(),
        runtime2.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
    );
    let outcome2 = exec2
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run: run2,
            cfg: TeamworkRunConfig::default(),
            task: task2,
        })
        .await;
    assert_eq!(outcome2.status, "failed");
    assert!(
        !outcome2.error.as_deref().unwrap_or("").is_empty(),
        "expected delegation error, got None"
    );
    assert_eq!(
        runtime2.removed(),
        vec![("docker".to_string(), "cid-deleg-err".to_string())]
    );
}

#[tokio::test]
async fn ephemeral_container_executor_cancel_removes_container_and_selector_routes_kind() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let node = service::create_worker_node(
        &db,
        &acp_manager,
        UpsertWorkerNodeInput {
            name: "Cancelable Container".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: json!({
                "runtime": "docker",
                "image": "helix-worker:latest",
            })
            .to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let (_project_id, run, task) = seed_container_run_and_task(&db, &node.id).await;

    // Verify select_worker_executor_for_task resolves without panic for container_profile
    let _selected = select_worker_executor_for_task(&db, &task, &TeamworkRunConfig::default()).await;

    // Mint a task token and register an active container to verify cancel cleans up both
    let token = acp_manager.task_tokens.mint(&run.id, &task.id, None).await;
    assert!(acp_manager
        .task_tokens
        .verify_for_task(&token, &run.id, &task.id)
        .await);

    acp_manager.active_worker_containers.lock().await.insert(
        task.id.clone(),
        ActiveWorkerContainer {
            runtime: "docker".to_string(),
            container_id: "cid-cancel-me".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            token: "ephemeral-tok".to_string(),
            device_id: "ephemeral-dev".to_string(),
        },
    );

    let runtime = Arc::new(MockContainerRuntime::new("cid-cancel-me", "http://127.0.0.1:1"));
    let exec = EphemeralContainerExecutor::with_runtime(
        node.id.clone(),
        runtime.clone(),
        Duration::from_millis(20),
        Duration::from_secs(1),
    );
    exec.cancel(&db, &acp_manager, &task.id).await.unwrap();

    assert_eq!(
        runtime.removed(),
        vec![("docker".to_string(), "cid-cancel-me".to_string())]
    );
    assert!(acp_manager.active_worker_containers.lock().await.is_empty());
    assert!(!acp_manager
        .task_tokens
        .verify_for_task(&token, &run.id, &task.id)
        .await);
}
