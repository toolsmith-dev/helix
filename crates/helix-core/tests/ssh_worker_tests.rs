use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    select_worker_executor_for_task, SshRemoteWorkerExecutor, WorkerExecContext, WorkerExecutor,
};
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_task, update_teamwork_task, upsert_teamwork_tasks,
    TeamworkRunConfig, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};
use helix_core::worker::{
    build_ssh_launch_args, build_ssh_remote_launch_command, build_ssh_tunnel_args,
    shell_single_quote, SshTransport, SshTunnelManager, SshWorkerConfig,
    DEFAULT_SSH_REMOTE_BINARY, DEFAULT_SSH_REMOTE_PORT,
};
use helix_core::worker_nodes::{
    create_worker_node, get_worker_node, probe_worker_node_with_ssh_manager,
    UpsertWorkerNodeInput, WORKER_KIND_SSH_REMOTE,
};
use serde_json::json;
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Default)]
struct MockSshTransport {
    opened: Mutex<Vec<(SshWorkerConfig, u16)>>,
    launched: Mutex<Vec<(SshWorkerConfig, String, String)>>,
    closed: Mutex<Vec<String>>,
    next_id: AtomicUsize,
    on_launch_ready: Option<Arc<AtomicBool>>,
    launch_error: Mutex<Option<String>>,
}

impl MockSshTransport {
    fn new(on_launch_ready: Option<Arc<AtomicBool>>) -> Self {
        Self {
            opened: Mutex::new(Vec::new()),
            launched: Mutex::new(Vec::new()),
            closed: Mutex::new(Vec::new()),
            next_id: AtomicUsize::new(1),
            on_launch_ready,
            launch_error: Mutex::new(None),
        }
    }
}

#[async_trait]
impl SshTransport for MockSshTransport {
    async fn open_tunnel(&self, cfg: &SshWorkerConfig, local_port: u16) -> Result<String, String> {
        self.opened.lock().unwrap().push((cfg.clone(), local_port));
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        Ok(format!("mock-tunnel-{}", id))
    }

    async fn launch_remote_server(
        &self,
        cfg: &SshWorkerConfig,
        worker_token: &str,
        device_id: &str,
    ) -> Result<(), String> {
        self.launched.lock().unwrap().push((
            cfg.clone(),
            worker_token.to_string(),
            device_id.to_string(),
        ));
        if let Some(err) = self.launch_error.lock().unwrap().clone() {
            return Err(err);
        }
        if let Some(ref flag) = self.on_launch_ready {
            flag.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    async fn close_tunnel(&self, tunnel_id: &str) -> Result<(), String> {
        self.closed.lock().unwrap().push(tunnel_id.to_string());
        Ok(())
    }
}

/// Spawn a lightweight loopback HTTP server serving `/api/health` and `/api/worker/capabilities`.
async fn spawn_mock_ssh_peer(
    ready: Arc<AtomicBool>,
    env_id: Arc<Mutex<String>>,
) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ready = ready.clone();
            let env_id = env_id.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let is_ready = ready.load(Ordering::SeqCst);
                let current_env = env_id.lock().unwrap().clone();

                let (status, body) = if !is_ready {
                    ("503 Service Unavailable", json!({ "ok": false }).to_string())
                } else if first_line.starts_with("GET /api/worker/capabilities") {
                    (
                        "200 OK",
                        json!({
                            "environmentId": current_env,
                            "os": "linux",
                            "arch": "x86_64",
                            "version": "0.1.0",
                            "gitAvailable": true,
                            "agents": [
                                {
                                    "id": "ag-ssh-1",
                                    "name": "Remote Claude",
                                    "transport": "stdio",
                                    "isDefault": true
                                }
                            ]
                        })
                        .to_string(),
                    )
                } else if first_line.starts_with("GET /api/health") {
                    (
                        "200 OK",
                        json!({
                            "ok": true,
                            "environmentId": current_env,
                            "os": "linux",
                            "arch": "x86_64",
                            "version": "0.1.0"
                        })
                        .to_string(),
                    )
                } else {
                    ("404 Not Found", json!({ "error": "not found" }).to_string())
                };

                let resp = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    (port, handle)
}

#[test]
fn ssh_worker_config_parsing_defaults_and_roundtrip() {
    let minimal = SshWorkerConfig::from_json(r#"{"destination":"dev@build-box"}"#).unwrap();
    assert_eq!(minimal.destination, "dev@build-box");
    assert_eq!(minimal.port, None);
    assert_eq!(minimal.identity_file, None);
    assert_eq!(minimal.remote_binary, DEFAULT_SSH_REMOTE_BINARY);
    assert_eq!(minimal.remote_port, DEFAULT_SSH_REMOTE_PORT);
    assert!(minimal.auto_start_server);

    let full_json = json!({
        "destination": "ubuntu@10.0.0.42",
        "port": 2222,
        "identityFile": "~/.ssh/id_ed25519",
        "remoteBinary": "/usr/local/bin/helix-server",
        "remotePort": 7901,
        "remoteDbPath": "/var/lib/helix/worker.db",
        "workingDir": "/home/ubuntu/repo",
        "sshOptions": ["StrictHostKeyChecking=accept-new", "Compression=yes"],
        "autoStartServer": false
    })
    .to_string();

    let parsed = SshWorkerConfig::from_json(&full_json).unwrap();
    assert_eq!(parsed.destination, "ubuntu@10.0.0.42");
    assert_eq!(parsed.port, Some(2222));
    assert_eq!(parsed.identity_file.as_deref(), Some("~/.ssh/id_ed25519"));
    assert_eq!(parsed.remote_binary, "/usr/local/bin/helix-server");
    assert_eq!(parsed.remote_port, 7901);
    assert_eq!(
        parsed.remote_db_path.as_deref(),
        Some("/var/lib/helix/worker.db")
    );
    assert_eq!(parsed.working_dir.as_deref(), Some("/home/ubuntu/repo"));
    assert_eq!(
        parsed.ssh_options,
        vec![
            "StrictHostKeyChecking=accept-new".to_string(),
            "Compression=yes".to_string()
        ]
    );
    assert!(!parsed.auto_start_server);

    let serialized = serde_json::to_string(&parsed).unwrap();
    let roundtrip = SshWorkerConfig::from_json(&serialized).unwrap();
    assert_eq!(roundtrip, parsed);
}

#[test]
fn ssh_worker_config_rejects_shell_and_option_injection() {
    assert!(SshWorkerConfig::from_json(r#"{"destination":""}"#).is_err());
    assert!(SshWorkerConfig::from_json(r#"{"destination":"-oProxyCommand=id"}"#).is_err());
    assert!(SshWorkerConfig::from_json(r#"{"destination":"user@host; rm -rf /"}"#).is_err());
    assert!(SshWorkerConfig::from_json(r#"{"destination":"user@host$(whoami)"}"#).is_err());
    assert!(
        SshWorkerConfig::from_json(r#"{"destination":"user@host","port":0}"#).is_err()
    );
    assert!(
        SshWorkerConfig::from_json(r#"{"destination":"user@host","identityFile":"-i/etc/passwd"}"#)
            .is_err()
    );
    assert!(SshWorkerConfig::from_json(
        r#"{"destination":"user@host","remoteBinary":"helix-server; touch /tmp/pwn"}"#
    )
    .is_err());
    assert!(SshWorkerConfig::from_json(
        r#"{"destination":"user@host","sshOptions":["ProxyCommand=sh -c id"]}"#
    )
    .is_err());
    assert!(SshWorkerConfig::from_json(
        r#"{"destination":"user@host","sshOptions":["LocalCommand=id"]}"#
    )
    .is_err());
    assert!(SshWorkerConfig::from_json(
        r#"{"destination":"user@host","sshOptions":["PermitLocalCommand=yes"]}"#
    )
    .is_err());
}

#[test]
fn build_ssh_tunnel_args_and_launch_args_construct_safe_argv() {
    let cfg = SshWorkerConfig {
        destination: "worker-alias".to_string(),
        port: Some(2200),
        identity_file: Some("/keys/worker_ed25519".to_string()),
        remote_binary: "/opt/helix/helix-server".to_string(),
        remote_port: 7902,
        remote_db_path: Some("/var/tmp/helix-ssh.db".to_string()),
        working_dir: Some("/srv/app".to_string()),
        ssh_options: vec!["StrictHostKeyChecking=accept-new".to_string()],
        auto_start_server: true,
    };

    let tunnel_args = build_ssh_tunnel_args(&cfg, 45123).unwrap();
    assert!(tunnel_args.contains(&"-N".to_string()));
    assert!(tunnel_args.contains(&"-T".to_string()));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-p", "2200"]));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-i", "/keys/worker_ed25519"]));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-o", "BatchMode=yes"]));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-o", "ExitOnForwardFailure=yes"]));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-o", "StrictHostKeyChecking=accept-new"]));
    assert!(tunnel_args
        .windows(2)
        .any(|w| w == ["-L", "127.0.0.1:45123:127.0.0.1:7902"]));
    // `--` must immediately precede destination
    let len = tunnel_args.len();
    assert_eq!(tunnel_args[len - 2], "--");
    assert_eq!(tunnel_args[len - 1], "worker-alias");

    let launch_cmd =
        build_ssh_remote_launch_command(&cfg, "tok_abc123", "helix-ssh-dev1").unwrap();
    assert!(launch_cmd.contains("HELIX_HOST=127.0.0.1"));
    assert!(launch_cmd.contains("HELIX_PORT=7902"));
    assert!(launch_cmd.contains("HELIX_WORKER_TOKEN='tok_abc123'"));
    assert!(launch_cmd.contains("HELIX_WORKER_DEVICE_ID='helix-ssh-dev1'"));
    assert!(launch_cmd.contains("'/opt/helix/helix-server'"));
    assert!(launch_cmd.contains("--db '/var/tmp/helix-ssh.db'"));

    let launch_args = build_ssh_launch_args(&cfg, "tok_abc123", "helix-ssh-dev1").unwrap();
    let llen = launch_args.len();
    assert_eq!(launch_args[llen - 3], "--");
    assert_eq!(launch_args[llen - 2], "worker-alias");
    assert_eq!(launch_args[llen - 1], launch_cmd);

    assert_eq!(shell_single_quote("a'b"), "'a'\\''b'");
}

#[tokio::test]
async fn ssh_tunnel_manager_reuses_existing_server_and_tears_down_cleanly() {
    let ready = Arc::new(AtomicBool::new(true));
    let env_id = Arc::new(Mutex::new("env-ssh-existing".to_string()));
    let (port, server_handle) = spawn_mock_ssh_peer(ready, env_id).await;

    let transport = Arc::new(MockSshTransport::new(None));
    let manager = SshTunnelManager::with_transport(
        transport.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
        Duration::from_millis(300),
    )
    .with_local_port_override(port);

    let cfg = SshWorkerConfig::from_json(r#"{"destination":"dev@linux-box"}"#).unwrap();

    let h1 = manager
        .ensure_tunnel(
            "task-1",
            &cfg,
            Some("existing-tok".to_string()),
            Some("dev-1".to_string()),
        )
        .await
        .unwrap();
    assert_eq!(h1.base_url, format!("http://127.0.0.1:{}", port));
    assert_eq!(h1.token, "existing-tok");
    assert_eq!(h1.environment_id.as_deref(), Some("env-ssh-existing"));
    assert_eq!(h1.os.as_deref(), Some("linux"));
    assert_eq!(transport.opened.lock().unwrap().len(), 1);
    // Server was already running, so launch_remote_server must NOT be called.
    assert!(transport.launched.lock().unwrap().is_empty());

    // Calling ensure_tunnel again with the same key reuses the cached healthy handle.
    let h2 = manager
        .ensure_tunnel("task-1", &cfg, None, None)
        .await
        .unwrap();
    assert_eq!(h2.tunnel_id, h1.tunnel_id);
    assert_eq!(transport.opened.lock().unwrap().len(), 1);

    // Tear down cleanly.
    manager.close_tunnel("task-1").await.unwrap();
    assert!(manager.get_active("task-1").await.is_none());
    assert_eq!(transport.closed.lock().unwrap().as_slice(), &[h1.tunnel_id]);

    server_handle.abort();
}

#[tokio::test]
async fn ssh_tunnel_manager_auto_launches_remote_server_and_closes_on_error() {
    let ready = Arc::new(AtomicBool::new(false));
    let env_id = Arc::new(Mutex::new("env-ssh-autostart".to_string()));
    let (port, server_handle) = spawn_mock_ssh_peer(ready.clone(), env_id).await;

    let transport = Arc::new(MockSshTransport::new(Some(ready.clone())));
    let manager = SshTunnelManager::with_transport(
        transport.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
        Duration::from_millis(80),
    )
    .with_local_port_override(port);

    let cfg = SshWorkerConfig::from_json(r#"{"destination":"dev@cold-box"}"#).unwrap();

    let handle = manager
        .ensure_tunnel("task-cold", &cfg, None, None)
        .await
        .unwrap();
    assert_eq!(handle.environment_id.as_deref(), Some("env-ssh-autostart"));
    assert!(!handle.token.is_empty());
    assert_eq!(transport.launched.lock().unwrap().len(), 1);
    let (_, seeded_tok, seeded_dev) = &transport.launched.lock().unwrap()[0];
    assert_eq!(seeded_tok, &handle.token);
    assert_eq!(seeded_dev, &handle.device_id);

    manager.close_tunnel("task-cold").await.unwrap();
    assert_eq!(transport.closed.lock().unwrap().len(), 1);

    // Now test auto_start_server = false when server is not ready: must fail AND close tunnel.
    ready.store(false, Ordering::SeqCst);
    let cfg_no_start = SshWorkerConfig::from_json(
        r#"{"destination":"dev@cold-box","autoStartServer":false}"#,
    )
    .unwrap();
    let err = manager
        .ensure_tunnel("task-nostart", &cfg_no_start, None, None)
        .await
        .unwrap_err();
    assert!(err.contains("autoStartServer is disabled"));
    assert_eq!(transport.closed.lock().unwrap().len(), 2);

    server_handle.abort();
}

#[tokio::test]
async fn worker_node_crud_and_probe_for_ssh_remote_pins_and_verifies_environment_id() {
    let db = init_memory_db().await.unwrap();
    let secret_store = SecretStore::ephemeral();

    // Invalid SSH config must be rejected at create time.
    let bad = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Bad SSH".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            config_json: r#"{"destination":"-oProxyCommand=id"}"#.to_string(),
            ..Default::default()
        },
    )
    .await;
    assert!(bad.is_err());

    let node = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Proxmox Linux".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            config_json: json!({
                "destination": "root@10.0.0.50",
                "port": 22,
                "remotePort": 7878
            })
            .to_string(),
            labels: vec!["linux".to_string(), "ssh".to_string()],
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(node.kind, WORKER_KIND_SSH_REMOTE);
    assert_eq!(node.environment_id, None);

    let ready = Arc::new(AtomicBool::new(true));
    let env_id = Arc::new(Mutex::new("env-proxmox-1".to_string()));
    let (port, server_handle) = spawn_mock_ssh_peer(ready, env_id.clone()).await;

    let transport = Arc::new(MockSshTransport::new(None));
    let ssh_manager = SshTunnelManager::with_transport(
        transport.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
        Duration::from_millis(200),
    )
    .with_local_port_override(port);

    // First probe pins environment_id via TOFU and updates OS/arch/version, then closes tunnel.
    let probe1 = probe_worker_node_with_ssh_manager(&db, &secret_store, &node.id, &ssh_manager)
        .await
        .unwrap();
    assert!(probe1.online, "expected online, got error: {:?}", probe1.error);
    assert_eq!(probe1.node.environment_id.as_deref(), Some("env-proxmox-1"));
    assert_eq!(probe1.node.os.as_deref(), Some("linux"));
    assert_eq!(probe1.capabilities.as_ref().unwrap().agents.len(), 1);
    assert_eq!(transport.closed.lock().unwrap().len(), 1);

    let persisted = get_worker_node(&db, &node.id).await.unwrap();
    assert_eq!(persisted.environment_id.as_deref(), Some("env-proxmox-1"));

    // Second probe with a DIFFERENT environment_id must fail fast and still close tunnel.
    *env_id.lock().unwrap() = "env-proxmox-ROGUE".to_string();
    let probe2 = probe_worker_node_with_ssh_manager(&db, &secret_store, &node.id, &ssh_manager)
        .await
        .unwrap();
    assert!(!probe2.online);
    assert!(probe2
        .error
        .as_deref()
        .unwrap_or("")
        .contains("environment_id mismatch"));
    assert_eq!(transport.closed.lock().unwrap().len(), 2);

    server_handle.abort();
}

#[tokio::test]
async fn ssh_remote_executor_rejects_environment_id_mismatch_and_closes_tunnel() {
    let db = init_memory_db().await.unwrap();
    let acp_manager = Arc::new(AcpSessionManager::default());

    let node = create_worker_node(
        &db,
        &acp_manager.secret_store,
        UpsertWorkerNodeInput {
            name: "Pinned SSH Node".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            environment_id: Some("env-expected-123".to_string()),
            config_json: json!({
                "destination": "dev@ssh-host",
                "remotePort": 7878
            })
            .to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "SSH Test Project".to_string(),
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
        &db,
        Some(project.id.clone()),
        "Coord".to_string(),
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
    .bind("Run SSH task")
    .bind(&cfg_json)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let tasks = upsert_teamwork_tasks(
        &db,
        None,
        run_id.clone(),
        vec![UpsertTeamworkTaskInput {
            task_key: "T1".to_string(),
            title: "SSH Task".to_string(),
            description: "Test".to_string(),
            acceptance_criteria: "Tests pass".to_string(),
            assigned_role: "implementer".to_string(),
            agent_connection_id: None,
            depends_on: vec![],
            use_worktree: false,
            rework_target_task_key: None,
        }],
    )
    .await
    .unwrap();
    let task = update_teamwork_task(
        &db,
        None,
        tasks[0].id.clone(),
        UpdateTeamworkTaskPatch {
            target_node_id: Some(Some(node.id.clone())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Verify selector picks an executor without error for ssh_remote.
    let _selected = select_worker_executor_for_task(&db, &task, &cfg).await;

    let ready = Arc::new(AtomicBool::new(true));
    let env_id = Arc::new(Mutex::new("env-WRONG-999".to_string()));
    let (port, server_handle) = spawn_mock_ssh_peer(ready, env_id).await;

    let transport = Arc::new(MockSshTransport::new(None));
    let ssh_manager = Arc::new(
        SshTunnelManager::with_transport(
            transport.clone(),
            Duration::from_millis(20),
            Duration::from_secs(2),
            Duration::from_millis(200),
        )
        .with_local_port_override(port),
    );

    let executor = SshRemoteWorkerExecutor::with_tunnel_manager(node.id.clone(), ssh_manager);
    let run = get_teamwork_run(&db, &run_id).await.unwrap();

    let outcome = executor
        .execute(WorkerExecContext {
            sink: None,
            db: db.clone(),
            acp_manager: acp_manager.clone(),
            run,
            cfg,
            task: task.clone(),
        })
        .await;

    assert_eq!(outcome.status, "failed");
    assert!(outcome
        .error
        .as_deref()
        .unwrap_or("")
        .contains("environment_id mismatch"));
    assert_eq!(transport.closed.lock().unwrap().len(), 1);

    let updated_task = get_teamwork_task(&db, &task.id).await.unwrap();
    assert_eq!(updated_task.status, "failed");

    server_handle.abort();
}
