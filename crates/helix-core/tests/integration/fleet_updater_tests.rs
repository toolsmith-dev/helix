use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::updater::{
    AcpProviderUpdateCheck, AcpProviderUpdateResult, AcpProviderUpdateStatus,
    AcpProviderUpdateStrategy,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::SecretStore;
use helix_core::worker::{
    check_fleet_updates_with_timing, clamp_max_concurrency, run_fleet_update_with_timing,
    FleetNodeStage, FleetUpdateProgressEvent, FleetUpdateRequest, FleetUpdateTargetScope,
    FleetUpdateTiming, SshTransport, SshTunnelManager, SshWorkerConfig,
    FLEET_UPDATE_PROGRESS_EVENT,
};
use helix_core::worker_nodes::{
    create_worker_node, get_worker_node, UpsertWorkerNodeInput, WORKER_KIND_CONTAINER_PROFILE,
    WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn fast_timing() -> FleetUpdateTiming {
    FleetUpdateTiming {
        connect_timeout: Duration::from_secs(5),
        check_timeout: Duration::from_secs(5),
        server_update_timeout: Duration::from_secs(5),
        restart_initial_grace: Duration::from_millis(20),
        restart_poll_interval: Duration::from_millis(25),
        restart_poll_timeout: Duration::from_secs(3),
        provider_update_timeout: Duration::from_secs(5),
        health_request_timeout: Duration::from_secs(2),
    }
}

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn fleet_events(&self) -> Vec<FleetUpdateProgressEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == FLEET_UPDATE_PROGRESS_EVENT)
            .filter_map(|(_, val)| serde_json::from_value(val.clone()).ok())
            .collect()
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

struct MockSshTransport {
    opened: AtomicUsize,
    closed: AtomicUsize,
}

impl MockSshTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            opened: AtomicUsize::new(0),
            closed: AtomicUsize::new(0),
        })
    }
}

#[async_trait]
impl SshTransport for MockSshTransport {
    async fn open_tunnel(&self, _cfg: &SshWorkerConfig, _local_port: u16) -> Result<String, String> {
        let idx = self.opened.fetch_add(1, Ordering::SeqCst);
        Ok(format!("mock-tunnel-{}", idx))
    }

    async fn launch_remote_server(
        &self,
        _cfg: &SshWorkerConfig,
        _worker_token: &str,
        _device_id: &str,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn close_tunnel(&self, _tunnel_id: &str) -> Result<(), String> {
        self.closed.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

async fn read_http_request(stream: &mut TcpStream) -> (String, String, String) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.unwrap_or(0);
        if n == 0 {
            break buf.len();
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let headers_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_length = headers_str
        .lines()
        .find_map(|l| {
            let lower = l.to_ascii_lowercase();
            if lower.starts_with("content-length:") {
                lower
                    .split_once(':')
                    .and_then(|(_, v)| v.trim().parse::<usize>().ok())
            } else {
                None
            }
        })
        .unwrap_or(0);

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let first_line = headers_str.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let body = String::from_utf8_lossy(&buf[header_end..]).to_string();
    (method, path, body)
}

async fn write_http_json(stream: &mut TcpStream, status: u16, reason: &str, body: &Value) {
    let bytes = serde_json::to_vec(body).unwrap();
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        bytes.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.write_all(&bytes).await;
    let _ = stream.flush().await;
}

fn make_provider_check(
    preset_id: &str,
    label: &str,
    installed: &str,
    latest: &str,
    update_available: bool,
    can_auto_update: bool,
    strategy: AcpProviderUpdateStrategy,
) -> AcpProviderUpdateCheck {
    AcpProviderUpdateCheck {
        preset_id: preset_id.to_string(),
        label: label.to_string(),
        command: preset_id.to_string(),
        source: "binary".to_string(),
        installed_version: Some(installed.to_string()),
        installed_raw_version: Some(installed.to_string()),
        latest_version: Some(latest.to_string()),
        status: if !can_auto_update {
            AcpProviderUpdateStatus::ManualOnly
        } else if update_available {
            AcpProviderUpdateStatus::UpdateAvailable
        } else {
            AcpProviderUpdateStatus::UpToDate
        },
        update_available,
        can_auto_update,
        strategy,
        update_command_preview: None,
        release_url: None,
        manual_instructions: None,
        error: None,
        checked_at: Utc::now().to_rfc3339(),
    }
}

#[test]
fn dto_serialization_matches_spec_casing_and_concurrency_clamping() {
    assert_eq!(clamp_max_concurrency(None), 3);
    assert_eq!(clamp_max_concurrency(Some(0)), 1);
    assert_eq!(clamp_max_concurrency(Some(5)), 5);
    assert_eq!(clamp_max_concurrency(Some(99)), 8);

    let req: FleetUpdateRequest = serde_json::from_value(json!({
        "nodeIds": ["n1", "n2"],
        "scope": "providers_only",
        "presetIds": ["claude-code"],
        "maxConcurrency": 4
    }))
    .unwrap();
    assert_eq!(req.scope, FleetUpdateTargetScope::ProvidersOnly);
    assert_eq!(req.max_concurrency, Some(4));
    assert_eq!(req.node_ids.unwrap(), vec!["n1", "n2"]);

    let evt = FleetUpdateProgressEvent {
        run_id: "run-1".to_string(),
        node_id: "node-1".to_string(),
        node_name: "Build Box".to_string(),
        stage: FleetNodeStage::UpdatingProviders,
        percent: Some(80),
        message: Some("Updating Claude Code".to_string()),
        current_provider: Some("claude-code".to_string()),
        error: None,
    };
    let val = serde_json::to_value(&evt).unwrap();
    assert_eq!(val["runId"], "run-1");
    assert_eq!(val["nodeId"], "node-1");
    assert_eq!(val["nodeName"], "Build Box");
    assert_eq!(val["stage"], "updating_providers");
    assert_eq!(val["currentProvider"], "claude-code");
    assert!(val.get("error").is_none());
}

#[tokio::test]
async fn check_fleet_updates_skips_ineligible_and_aggregates_remote_and_ssh_nodes() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    // Mock Peer A (remote_helix): supports server update + ACP provider update check.
    let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_a = listener_a.local_addr().unwrap();
    let server_a = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener_a.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (_method, path, _body) = read_http_request(&mut stream).await;
                match path.as_str() {
                    "/api/worker/capabilities" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-a",
                                "os": "linux",
                                "arch": "x86_64",
                                "version": "0.1.90",
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": "0.1.90",
                                "latestVersion": "0.1.91",
                                "updateAvailable": true,
                                "platform": "linux-x64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        let providers = vec![make_provider_check(
                            "claude-code",
                            "Claude Code",
                            "1.0.0",
                            "1.1.0",
                            true,
                            true,
                            AcpProviderUpdateStrategy::NpmGlobal,
                        )];
                        write_http_json(&mut stream, 200, "OK", &json!(providers)).await;
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({"error": "not found"}))
                            .await;
                    }
                }
            });
        }
    });

    // Mock Peer B (ssh_remote, older peer lacking check_acp_provider_updates).
    let listener_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_b = listener_b.local_addr().unwrap().port();
    let server_b = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener_b.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (_method, path, _body) = read_http_request(&mut stream).await;
                match path.as_str() {
                    "/api/health" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "status": "ok",
                                "environmentId": "env-b",
                                "os": "linux",
                                "arch": "aarch64",
                                "version": "0.1.85"
                            }),
                        )
                        .await;
                    }
                    "/api/worker/capabilities" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-b",
                                "os": "linux",
                                "arch": "aarch64",
                                "version": "0.1.85",
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": "0.1.85",
                                "latestVersion": "0.1.85",
                                "updateAvailable": false,
                                "platform": "linux-arm64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        write_http_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            &json!({"error": "Unknown RPC command: check_acp_provider_updates"}),
                        )
                        .await;
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({"error": "not found"}))
                            .await;
                    }
                }
            });
        }
    });

    let node_a = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Alpha Remote".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", addr_a),
            auth_token: Some("tok-a".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let node_b = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Beta SSH".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            url: String::new(),
            config_json: json!({
                "destination": "dev@beta.local",
                "remotePort": 7878,
                "autoStartServer": false
            })
            .to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let node_container = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Gamma Container".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let node_disabled = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Delta Disabled".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9".to_string(),
            auth_token: Some("tok-d".to_string()),
            enabled: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let node_unpaired = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Epsilon Unpaired".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:9".to_string(),
            auth_token: None,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mock_ssh = MockSshTransport::new();
    let ssh_mgr = SshTunnelManager::with_transport(
        mock_ssh.clone(),
        Duration::from_millis(10),
        Duration::from_secs(2),
        Duration::from_secs(1),
    )
    .with_local_port_override(port_b);

    let statuses = check_fleet_updates_with_timing(&db, &store, &ssh_mgr, None, fast_timing())
        .await
        .unwrap();
    assert_eq!(statuses.len(), 5);

    let find = |id: &str| statuses.iter().find(|s| s.node_id == id).unwrap();

    let st_a = find(&node_a.id);
    assert!(st_a.online);
    assert!(st_a.eligible);
    assert!(st_a.error.is_none());
    let srv_a = st_a.server_update.as_ref().unwrap();
    assert!(srv_a.update_available);
    assert_eq!(srv_a.latest_version.as_deref(), Some("0.1.91"));
    assert_eq!(st_a.providers.len(), 1);
    assert_eq!(st_a.providers[0].preset_id, "claude-code");

    let st_b = find(&node_b.id);
    assert!(st_b.online);
    assert!(st_b.eligible);
    assert!(st_b.error.is_none());
    assert!(!st_b.server_update.as_ref().unwrap().update_available);
    assert!(st_b.providers.is_empty());
    assert_eq!(mock_ssh.opened.load(Ordering::SeqCst), 1);
    assert_eq!(mock_ssh.closed.load(Ordering::SeqCst), 1);

    let st_c = find(&node_container.id);
    assert!(!st_c.eligible);
    assert!(!st_c.online);
    assert!(st_c
        .skip_reason
        .as_deref()
        .unwrap()
        .contains("Container profiles"));

    let st_d = find(&node_disabled.id);
    assert!(!st_d.eligible);
    assert!(st_d.skip_reason.as_deref().unwrap().contains("disabled"));

    let st_e = find(&node_unpaired.id);
    assert!(!st_e.eligible);
    assert!(st_e.skip_reason.as_deref().unwrap().contains("not paired"));

    server_a.abort();
    server_b.abort();
}

#[tokio::test]
async fn run_fleet_update_full_lifecycle_server_restart_handoff_and_providers() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();
    let ssh_mgr = SshTunnelManager::default();

    let upgraded = Arc::new(AtomicBool::new(false));
    let health_attempts = Arc::new(AtomicUsize::new(0));
    let provider_updated = Arc::new(AtomicBool::new(false));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let upgraded_srv = upgraded.clone();
    let health_srv = health_attempts.clone();
    let prov_srv = provider_updated.clone();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let upgraded = upgraded_srv.clone();
            let health_attempts = health_srv.clone();
            let provider_updated = prov_srv.clone();
            tokio::spawn(async move {
                let (_method, path, body) = read_http_request(&mut stream).await;
                let is_upgraded = upgraded.load(Ordering::SeqCst);
                match path.as_str() {
                    "/api/worker/capabilities" => {
                        let ver = if is_upgraded { "0.1.91" } else { "0.1.90" };
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-peer-1",
                                "os": "linux",
                                "arch": "x86_64",
                                "version": ver,
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": if is_upgraded { "0.1.91" } else { "0.1.90" },
                                "latestVersion": "0.1.91",
                                "updateAvailable": !is_upgraded,
                                "platform": "linux-x64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/apply_server_update" => {
                        // Simulate peer exiting abruptly mid-response (EOF restart handoff).
                        upgraded.store(true, Ordering::SeqCst);
                        drop(stream);
                    }
                    "/api/health" => {
                        let n = health_attempts.fetch_add(1, Ordering::SeqCst);
                        if n < 2 {
                            write_http_json(
                                &mut stream,
                                503,
                                "Service Unavailable",
                                &json!({"status": "restarting"}),
                            )
                            .await;
                        } else {
                            write_http_json(
                                &mut stream,
                                200,
                                "OK",
                                &json!({
                                    "status": "ok",
                                    "environmentId": "env-peer-1",
                                    "version": "0.1.91"
                                }),
                            )
                            .await;
                        }
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        if !is_upgraded {
                            write_http_json(
                                &mut stream,
                                404,
                                "Not Found",
                                &json!({"error": "Unknown RPC command: check_acp_provider_updates"}),
                            )
                            .await;
                        } else {
                            let providers = vec![
                                make_provider_check(
                                    "gemini-cli",
                                    "Gemini CLI",
                                    "0.1.0",
                                    "0.2.0",
                                    true,
                                    true,
                                    AcpProviderUpdateStrategy::NpmGlobal,
                                ),
                                make_provider_check(
                                    "antigravity",
                                    "Antigravity",
                                    "1.0.0",
                                    "1.0.0",
                                    false,
                                    false,
                                    AcpProviderUpdateStrategy::ManualOnly,
                                ),
                            ];
                            write_http_json(&mut stream, 200, "OK", &json!(providers)).await;
                        }
                    }
                    "/api/rpc/update_acp_provider" => {
                        let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                        let preset_id = parsed["presetId"].as_str().unwrap_or("");
                        assert_eq!(preset_id, "gemini-cli");
                        provider_updated.store(true, Ordering::SeqCst);
                        let res = AcpProviderUpdateResult {
                            preset_id: "gemini-cli".to_string(),
                            label: "Gemini CLI".to_string(),
                            ok: true,
                            previous_version: Some("0.1.0".to_string()),
                            new_version: Some("0.2.0".to_string()),
                            strategy: AcpProviderUpdateStrategy::NpmGlobal,
                            stdout: "updated".to_string(),
                            stderr: String::new(),
                            error: None,
                            finished_at: Utc::now().to_rfc3339(),
                        };
                        write_http_json(&mut stream, 200, "OK", &json!(res)).await;
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({"error": "not found"}))
                            .await;
                    }
                }
            });
        }
    });

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Worker One".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", addr),
            auth_token: Some("tok-1".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let sink = RecordingSink::new();
    let result = run_fleet_update_with_timing(
        &db,
        &store,
        &ssh_mgr,
        FleetUpdateRequest {
            node_ids: Some(vec![node.id.clone()]),
            scope: FleetUpdateTargetScope::All,
            preset_ids: None,
            max_concurrency: Some(2),
        },
        Some(sink.clone()),
        fast_timing(),
    )
    .await
    .unwrap();

    assert_eq!(result.total_nodes, 1);
    assert_eq!(result.succeeded_nodes, 1);
    assert_eq!(result.failed_nodes, 0);
    assert!(provider_updated.load(Ordering::SeqCst));

    let outcome = &result.nodes[0];
    assert_eq!(outcome.stage, FleetNodeStage::Completed);
    assert!(outcome.ok);
    assert!(outcome.server_updated);
    assert_eq!(outcome.previous_server_version.as_deref(), Some("0.1.90"));
    assert_eq!(outcome.new_server_version.as_deref(), Some("0.1.91"));
    assert_eq!(outcome.provider_results.len(), 1);
    assert_eq!(outcome.provider_results[0].preset_id, "gemini-cli");
    assert!(outcome.provider_results[0].ok);

    // Verify DB was updated with new version and TOFU-pinned environment_id.
    let updated_node = get_worker_node(&db, &node.id).await.unwrap();
    assert_eq!(updated_node.version.as_deref(), Some("0.1.91"));
    assert_eq!(updated_node.environment_id.as_deref(), Some("env-peer-1"));

    // Verify full stage progression was emitted via EventSink.
    let stages: Vec<FleetNodeStage> = sink.fleet_events().into_iter().map(|e| e.stage).collect();
    assert!(stages.contains(&FleetNodeStage::Queued));
    assert!(stages.contains(&FleetNodeStage::Connecting));
    assert!(stages.contains(&FleetNodeStage::Checking));
    assert!(stages.contains(&FleetNodeStage::UpdatingServer));
    assert!(stages.contains(&FleetNodeStage::Restarting));
    assert!(stages.contains(&FleetNodeStage::VerifyingServer));
    assert!(stages.contains(&FleetNodeStage::UpdatingProviders));
    assert_eq!(stages.last(), Some(&FleetNodeStage::Completed));

    server.abort();
}

#[tokio::test]
async fn run_fleet_update_aborts_on_environment_id_mismatch_and_isolates_failures() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();
    let ssh_mgr = SshTunnelManager::default();

    // Peer 1: returns mismatched environment_id.
    let l1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a1 = l1.local_addr().unwrap();
    let s1 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = l1.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (_m, path, _b) = read_http_request(&mut stream).await;
                if path == "/api/worker/capabilities" {
                    write_http_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "environmentId": "env-hijacked-999",
                            "os": "linux",
                            "arch": "x86_64",
                            "version": "0.1.90",
                            "gitAvailable": true,
                            "agents": []
                        }),
                    )
                    .await;
                }
            });
        }
    });

    // Peer 2: server up to date, 2 providers outdated (first fails, second succeeds).
    let l2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a2 = l2.local_addr().unwrap();
    let s2 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = l2.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (_m, path, body) = read_http_request(&mut stream).await;
                match path.as_str() {
                    "/api/worker/capabilities" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-2",
                                "os": "linux",
                                "arch": "x86_64",
                                "version": "0.1.91",
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": "0.1.91",
                                "latestVersion": "0.1.91",
                                "updateAvailable": false,
                                "platform": "linux-x64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        let providers = vec![
                            make_provider_check(
                                "claude-code",
                                "Claude Code",
                                "1.0.0",
                                "1.1.0",
                                true,
                                true,
                                AcpProviderUpdateStrategy::NpmGlobal,
                            ),
                            make_provider_check(
                                "codex",
                                "Codex",
                                "0.1.0",
                                "0.2.0",
                                true,
                                true,
                                AcpProviderUpdateStrategy::NpmGlobal,
                            ),
                        ];
                        write_http_json(&mut stream, 200, "OK", &json!(providers)).await;
                    }
                    "/api/rpc/update_acp_provider" => {
                        let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                        let preset_id = parsed["presetId"].as_str().unwrap_or("");
                        if preset_id == "claude-code" {
                            let res = AcpProviderUpdateResult {
                                preset_id: "claude-code".to_string(),
                                label: "Claude Code".to_string(),
                                ok: false,
                                previous_version: Some("1.0.0".to_string()),
                                new_version: None,
                                strategy: AcpProviderUpdateStrategy::NpmGlobal,
                                stdout: String::new(),
                                stderr: "npm ERR!".to_string(),
                                error: Some("npm exited with code 1".to_string()),
                                finished_at: Utc::now().to_rfc3339(),
                            };
                            write_http_json(&mut stream, 200, "OK", &json!(res)).await;
                        } else {
                            let res = AcpProviderUpdateResult {
                                preset_id: "codex".to_string(),
                                label: "Codex".to_string(),
                                ok: true,
                                previous_version: Some("0.1.0".to_string()),
                                new_version: Some("0.2.0".to_string()),
                                strategy: AcpProviderUpdateStrategy::NpmGlobal,
                                stdout: "ok".to_string(),
                                stderr: String::new(),
                                error: None,
                                finished_at: Utc::now().to_rfc3339(),
                            };
                            write_http_json(&mut stream, 200, "OK", &json!(res)).await;
                        }
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({})).await;
                    }
                }
            });
        }
    });

    // Peer 3: completely up to date.
    let l3 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a3 = l3.local_addr().unwrap();
    let s3 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = l3.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (_m, path, _b) = read_http_request(&mut stream).await;
                match path.as_str() {
                    "/api/worker/capabilities" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-3",
                                "os": "macos",
                                "arch": "aarch64",
                                "version": "0.1.91",
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": "0.1.91",
                                "latestVersion": "0.1.91",
                                "updateAvailable": false,
                                "platform": "macos-arm64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        write_http_json(&mut stream, 200, "OK", &json!([])).await;
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({})).await;
                    }
                }
            });
        }
    });

    let n1 = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Pinned Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", a1),
            auth_token: Some("tok-1".to_string()),
            environment_id: Some("env-expected-1".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let n2 = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Partial Fail Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", a2),
            auth_token: Some("tok-2".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let n3 = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "UpToDate Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", a3),
            auth_token: Some("tok-3".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let res = run_fleet_update_with_timing(
        &db,
        &store,
        &ssh_mgr,
        FleetUpdateRequest {
            node_ids: None,
            scope: FleetUpdateTargetScope::All,
            preset_ids: None,
            max_concurrency: Some(3),
        },
        None,
        fast_timing(),
    )
    .await
    .unwrap();

    assert_eq!(res.total_nodes, 3);
    assert_eq!(res.up_to_date_nodes, 1);
    assert_eq!(res.failed_nodes, 2);

    let o1 = res.nodes.iter().find(|n| n.node_id == n1.id).unwrap();
    assert_eq!(o1.stage, FleetNodeStage::Failed);
    assert!(o1.error.as_deref().unwrap().contains("environment_id mismatch"));

    let o2 = res.nodes.iter().find(|n| n.node_id == n2.id).unwrap();
    assert_eq!(o2.stage, FleetNodeStage::Failed);
    assert_eq!(o2.provider_results.len(), 2);
    assert!(!o2.provider_results[0].ok);
    assert!(o2.provider_results[1].ok);

    let o3 = res.nodes.iter().find(|n| n.node_id == n3.id).unwrap();
    assert_eq!(o3.stage, FleetNodeStage::UpToDate);
    assert!(o3.ok);

    s1.abort();
    s2.abort();
    s3.abort();
}

#[tokio::test]
async fn run_fleet_update_respects_scopes_and_skips_in_flight_locked_node() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();
    let ssh_mgr = SshTunnelManager::default();

    let server_apply_calls = Arc::new(AtomicUsize::new(0));
    let provider_update_calls = Arc::new(AtomicUsize::new(0));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let srv_calls = server_apply_calls.clone();
    let prov_calls = provider_update_calls.clone();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let srv_calls = srv_calls.clone();
            let prov_calls = prov_calls.clone();
            tokio::spawn(async move {
                let (_m, path, _b) = read_http_request(&mut stream).await;
                match path.as_str() {
                    "/api/worker/capabilities" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "environmentId": "env-scope",
                                "os": "linux",
                                "arch": "x86_64",
                                "version": "0.1.90",
                                "gitAvailable": true,
                                "agents": []
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/check_server_update" => {
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({
                                "currentVersion": "0.1.90",
                                "latestVersion": "0.1.91",
                                "updateAvailable": true,
                                "platform": "linux-x64",
                                "selfUpdateSupported": true
                            }),
                        )
                        .await;
                    }
                    "/api/rpc/apply_server_update" => {
                        srv_calls.fetch_add(1, Ordering::SeqCst);
                        write_http_json(
                            &mut stream,
                            200,
                            "OK",
                            &json!({"updated": false, "version": "0.1.90"}),
                        )
                        .await;
                    }
                    "/api/rpc/check_acp_provider_updates" => {
                        let providers = vec![make_provider_check(
                            "opencode",
                            "OpenCode",
                            "1.0.0",
                            "1.2.0",
                            true,
                            true,
                            AcpProviderUpdateStrategy::SelfUpdateCli,
                        )];
                        write_http_json(&mut stream, 200, "OK", &json!(providers)).await;
                    }
                    "/api/rpc/update_acp_provider" => {
                        // Small delay so a concurrent second run hits the per-node lock.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        prov_calls.fetch_add(1, Ordering::SeqCst);
                        let res = AcpProviderUpdateResult {
                            preset_id: "opencode".to_string(),
                            label: "OpenCode".to_string(),
                            ok: true,
                            previous_version: Some("1.0.0".to_string()),
                            new_version: Some("1.2.0".to_string()),
                            strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
                            stdout: "ok".to_string(),
                            stderr: String::new(),
                            error: None,
                            finished_at: Utc::now().to_rfc3339(),
                        };
                        write_http_json(&mut stream, 200, "OK", &json!(res)).await;
                    }
                    _ => {
                        write_http_json(&mut stream, 404, "Not Found", &json!({})).await;
                    }
                }
            });
        }
    });

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Scoped Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://{}", addr),
            auth_token: Some("tok-s".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Launch two concurrent ProvidersOnly runs targeting the same node.
    let run1 = run_fleet_update_with_timing(
        &db,
        &store,
        &ssh_mgr,
        FleetUpdateRequest {
            node_ids: Some(vec![node.id.clone()]),
            scope: FleetUpdateTargetScope::ProvidersOnly,
            preset_ids: None,
            max_concurrency: Some(1),
        },
        None,
        fast_timing(),
    );

    let db2 = db.clone();
    let node_id2 = node.id.clone();
    let store_ref = &store;
    let ssh_ref = &ssh_mgr;
    let run2 = async {
        tokio::time::sleep(Duration::from_millis(40)).await;
        run_fleet_update_with_timing(
            &db2,
            store_ref,
            ssh_ref,
            FleetUpdateRequest {
                node_ids: Some(vec![node_id2]),
                scope: FleetUpdateTargetScope::ProvidersOnly,
                preset_ids: None,
                max_concurrency: Some(1),
            },
            None,
            fast_timing(),
        )
        .await
    };

    let (r1, r2) = tokio::join!(run1, run2);
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();

    assert_eq!(server_apply_calls.load(Ordering::SeqCst), 0);
    assert_eq!(provider_update_calls.load(Ordering::SeqCst), 1);

    let stages = [r1.nodes[0].stage, r2.nodes[0].stage];
    assert!(stages.contains(&FleetNodeStage::Completed));
    assert!(stages.contains(&FleetNodeStage::Skipped));
    let skipped = if r1.nodes[0].stage == FleetNodeStage::Skipped {
        &r1.nodes[0]
    } else {
        &r2.nodes[0]
    };
    assert!(skipped
        .skip_reason
        .as_deref()
        .unwrap()
        .contains("already in progress"));

    server.abort();
}
