use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use helix_core::db::init_memory_db;
use helix_core::secrets::SecretStore;
use helix_core::service;
use helix_core::worker::{SshTransport, SshTunnelManager, SshWorkerConfig};
use helix_core::worker_nodes::{
    create_worker_node, delete_project_node_mapping, delete_worker_node,
    get_local_worker_capabilities, get_worker_node, get_worker_node_token,
    list_project_node_mappings, list_worker_agent_connections,
    list_worker_agent_connections_with_ssh_manager, list_worker_nodes,
    probe_worker_agent_config_options, probe_worker_agent_config_options_with_ssh_manager,
    update_worker_node, upsert_project_node_mapping, UpsertProjectNodeMappingInput,
    UpsertWorkerNodeInput, WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_REMOTE_HELIX,
    WORKER_KIND_SSH_REMOTE,
};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[tokio::test]
async fn worker_node_crud_and_encrypted_token_lifecycle() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let created = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Mac Mini".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://100.64.0.10:7420/".to_string(),
            auth_token: Some("tok-secret-123".to_string()),
            device_id: Some("dev-1".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["macOS".to_string(), " arm64 ".to_string(), "macos".to_string()],
            default_agent_connection_id: None,
            config_json: "{}".to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(created.name, "Mac Mini");
    assert_eq!(created.url, "http://100.64.0.10:7420");
    assert!(created.has_token);
    assert_eq!(created.labels, vec!["macos", "arm64"]);

    let decrypted = get_worker_node_token(&db, &store, &created.id)
        .await
        .unwrap();
    assert_eq!(decrypted.as_deref(), Some("tok-secret-123"));

    // Updating without providing a new token preserves the existing encrypted token.
    let updated = update_worker_node(
        &db,
        &store,
        &created.id,
        UpsertWorkerNodeInput {
            name: "Mac Mini M4".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://100.64.0.10:7420".to_string(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["macos".to_string(), "xcode".to_string()],
            default_agent_connection_id: Some("remote-ag-1".to_string()),
            config_json: r#"{"maxConcurrency":2}"#.to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(updated.name, "Mac Mini M4");
    assert!(updated.has_token);
    assert_eq!(updated.default_agent_connection_id.as_deref(), Some("remote-ag-1"));
    assert_eq!(
        get_worker_node_token(&db, &store, &created.id)
            .await
            .unwrap()
            .as_deref(),
        Some("tok-secret-123")
    );

    let list = list_worker_nodes(&db).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, created.id);

    delete_worker_node(&db, &created.id).await.unwrap();
    assert!(list_worker_nodes(&db).await.unwrap().is_empty());
    assert!(get_worker_node(&db, &created.id).await.is_err());
}

#[tokio::test]
async fn project_node_mappings_upsert_and_cascade_delete() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let project = service::create_project(
        &db,
        "Helix".to_string(),
        "".to_string(),
        "".to_string(),
        "C:\\dev\\helix-acp".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Ubuntu CI".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://100.64.0.11:7420".to_string(),
            auth_token: Some("tok-ubuntu".to_string()),
            device_id: Some("dev-ubuntu".to_string()),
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

    let m1 = upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/home/dev/helix-acp".to_string(),
            sync_strategy: "git_remote".to_string(),
            remote_agent_connection_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(m1.remote_working_dir, "/home/dev/helix-acp");
    assert_eq!(m1.sync_strategy, "git_remote");

    // Upserting the same (project_id, node_id) updates in place.
    let m2 = upsert_project_node_mapping(
        &db,
        UpsertProjectNodeMappingInput {
            project_id: project.id.clone(),
            node_id: node.id.clone(),
            remote_working_dir: "/srv/helix-acp".to_string(),
            sync_strategy: "git_bundle".to_string(),
            remote_agent_connection_id: Some("ag-linux".to_string()),
        },
    )
    .await
    .unwrap();
    assert_eq!(m2.id, m1.id);
    assert_eq!(m2.remote_working_dir, "/srv/helix-acp");
    assert_eq!(m2.sync_strategy, "git_bundle");

    let by_node = list_project_node_mappings(&db, None, Some(&node.id))
        .await
        .unwrap();
    assert_eq!(by_node.len(), 1);

    delete_project_node_mapping(&db, &m2.id).await.unwrap();
    assert!(list_project_node_mappings(&db, Some(&project.id), None)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn local_worker_capabilities_reports_os_and_agents() {
    let db = init_memory_db().await.unwrap();
    service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        r#"{"command":"claude"}"#.to_string(),
        None,
    )
    .await
    .unwrap();

    let caps = get_local_worker_capabilities(&db).await.unwrap();
    assert_eq!(caps.os, std::env::consts::OS);
    assert_eq!(caps.arch, std::env::consts::ARCH);
    assert_eq!(caps.agents.len(), 1);
    assert_eq!(caps.agents[0].name, "Claude Code");
}

#[derive(Default)]
struct CapturedHttpRequest {
    request_line: String,
    headers: Vec<(String, String)>,
    body: String,
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> CapturedHttpRequest {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        let n = stream.read(&mut tmp).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let header_str = String::from_utf8_lossy(&buf[..pos]);
                for line in header_str.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_length = v.trim().parse::<usize>().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(end) = header_end {
            if buf.len() >= end + content_length {
                break;
            }
        }
    }

    let end = header_end.unwrap_or(buf.len());
    let header_str = String::from_utf8_lossy(&buf[..end]);
    let mut lines = header_str.lines();
    let request_line = lines.next().unwrap_or_default().to_string();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    let body = String::from_utf8_lossy(&buf[end..]).to_string();

    CapturedHttpRequest {
        request_line,
        headers,
        body,
    }
}

#[tokio::test]
async fn probe_worker_agent_config_options_proxies_rpc_with_auth_headers() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let captured = Arc::new(Mutex::new(None::<CapturedHttpRequest>));
    let captured_srv = captured.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let req = read_http_request(&mut stream).await;
        *captured_srv.lock().unwrap() = Some(req);
        let body = json!([
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "claude-sonnet-4",
                "options": [
                    { "value": "claude-sonnet-4", "name": "Claude Sonnet 4" },
                    { "value": "claude-opus-4", "name": "Claude Opus 4" }
                ]
            }
        ])
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
    });

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Linux Remote".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}/", port),
            auth_token: Some("tok-probe-secret".to_string()),
            device_id: Some("dev-probe-1".to_string()),
            pairing_code: None,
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

    let options = probe_worker_agent_config_options(
        &db,
        &store,
        &node.id,
        "remote-claude-1",
        Some("/srv/repo"),
    )
    .await
    .unwrap();

    server.await.unwrap();

    assert_eq!(options.len(), 1);
    assert_eq!(options[0].id, "model");
    assert_eq!(options[0].current_value, "claude-sonnet-4");
    assert_eq!(options[0].options.len(), 2);

    let req = captured.lock().unwrap().take().expect("request captured");
    assert!(req
        .request_line
        .starts_with("POST /api/rpc/probe_agent_config_options "));
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "authorization" && v == "Bearer tok-probe-secret"));
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "x-helix-device-id" && v == "dev-probe-1"));

    let parsed_body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
    assert_eq!(parsed_body["agentConnectionId"], "remote-claude-1");
    assert_eq!(parsed_body["workingDir"], "/srv/repo");
}

#[tokio::test]
async fn probe_worker_agent_config_options_rejects_container_profile_and_reports_errors() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let container_node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Ephemeral Docker".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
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

    let err = probe_worker_agent_config_options(
        &db,
        &store,
        &container_node.id,
        "ag-1",
        None,
    )
    .await
    .unwrap_err();
    assert!(err.contains("remote_helix"));
    assert!(err.contains("ssh_remote"));
    assert!(err.contains("container_profile"));

    // Remote HTTP 400 error returns clear error message from peer payload.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let _ = read_http_request(&mut stream).await;
        let body = json!({ "error": "Agent connection not found" }).to_string();
        let resp = format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
    });

    let remote_node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Error Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}", port),
            auth_token: Some("tok-1".to_string()),
            device_id: None,
            pairing_code: None,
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

    let http_err = probe_worker_agent_config_options(
        &db,
        &store,
        &remote_node.id,
        "missing-agent",
        None,
    )
    .await
    .unwrap_err();
    server.await.unwrap();
    assert!(http_err.contains("400"));
    assert!(http_err.contains("Agent connection not found"));

    // Empty agent_connection_id is rejected before contacting peer.
    let empty_err = probe_worker_agent_config_options(&db, &store, &remote_node.id, "   ", None)
        .await
        .unwrap_err();
    assert!(empty_err.contains("Agent connection ID cannot be empty"));
}

#[derive(Default)]
struct MockProbeSshTransport {
    opened: Mutex<Vec<u16>>,
    closed: Mutex<Vec<String>>,
    next_id: AtomicUsize,
}

#[async_trait]
impl SshTransport for MockProbeSshTransport {
    async fn open_tunnel(&self, _cfg: &SshWorkerConfig, local_port: u16) -> Result<String, String> {
        self.opened.lock().unwrap().push(local_port);
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(format!("mock-ssh-tunnel-{}", id))
    }

    async fn launch_remote_server(
        &self,
        _cfg: &SshWorkerConfig,
        _worker_token: &str,
        _device_id: &str,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn close_tunnel(&self, tunnel_id: &str) -> Result<(), String> {
        self.closed.lock().unwrap().push(tunnel_id.to_string());
        Ok(())
    }
}

#[tokio::test]
async fn probe_worker_agent_config_options_ssh_remote_opens_and_closes_tunnel() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let req = read_http_request(&mut stream).await;
                let (status, body) = if req.request_line.starts_with("GET /api/health") {
                    ("200 OK", json!({ "ok": true }).to_string())
                } else if req
                    .request_line
                    .starts_with("POST /api/rpc/probe_agent_config_options")
                {
                    (
                        "200 OK",
                        json!([
                            {
                                "id": "reasoning_effort",
                                "name": "Reasoning Effort",
                                "type": "select",
                                "currentValue": "medium",
                                "options": [
                                    { "value": "low", "name": "Low" },
                                    { "value": "medium", "name": "Medium" },
                                    { "value": "high", "name": "High" }
                                ]
                            }
                        ])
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

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "SSH Dev Box".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            url: String::new(),
            auth_token: Some("tok-ssh-1".to_string()),
            device_id: Some("dev-ssh-1".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: json!({
                "destination": "ubuntu@devbox.internal",
                "remotePort": 7878,
            })
            .to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let transport = Arc::new(MockProbeSshTransport::default());
    let ssh_manager = SshTunnelManager::with_transport(
        transport.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
        Duration::from_millis(300),
    )
    .with_local_port_override(port);

    let options = probe_worker_agent_config_options_with_ssh_manager(
        &db,
        &store,
        &node.id,
        "ssh-agent-1",
        None,
        &ssh_manager,
    )
    .await
    .unwrap();

    server.abort();

    assert_eq!(options.len(), 1);
    assert_eq!(options[0].id, "reasoning_effort");
    assert_eq!(options[0].current_value, "medium");
    assert_eq!(transport.opened.lock().unwrap().len(), 1);
    assert_eq!(transport.closed.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn list_worker_agent_connections_proxies_peer_rpc_with_auth_headers() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let captured = Arc::new(Mutex::new(None::<CapturedHttpRequest>));
    let captured_srv = captured.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let req = read_http_request(&mut stream).await;
        *captured_srv.lock().unwrap() = Some(req);
        let body = json!([
            {
                "id": "remote-omp-1",
                "name": "Oh My Pi",
                "transport": "stdio",
                "config": "{}",
                "isDefault": true,
                "defaultConfigOptions": "{}",
                "createdAt": "2026-01-01T00:00:00Z",
                "agentKind": "OMP"
            },
            {
                "id": "remote-claude-2",
                "name": "Claude Code",
                "transport": "stdio",
                "config": "{}",
                "isDefault": false,
                "defaultConfigOptions": "{}",
                "createdAt": "2026-01-01T00:00:00Z",
                "agentKind": null
            }
        ])
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
    });

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Linux Remote".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}/", port),
            auth_token: Some("tok-list-secret".to_string()),
            device_id: Some("dev-list-1".to_string()),
            pairing_code: None,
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

    let agents = list_worker_agent_connections(&db, &store, &node.id)
        .await
        .unwrap();
    server.await.unwrap();

    assert_eq!(agents.len(), 2);
    assert_eq!(agents[0].id, "remote-omp-1");
    assert_eq!(agents[0].name, "Oh My Pi");
    assert_eq!(agents[0].kind.as_deref(), Some("omp"));
    assert!(agents[0].is_default);
    assert_eq!(agents[1].id, "remote-claude-2");
    assert_eq!(agents[1].name, "Claude Code");
    assert_eq!(agents[1].kind, None);
    assert!(!agents[1].is_default);

    let req = captured.lock().unwrap().take().expect("request captured");
    assert!(req
        .request_line
        .starts_with("POST /api/rpc/list_agent_connections "));
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "authorization" && v == "Bearer tok-list-secret"));
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "x-helix-device-id" && v == "dev-list-1"));
}

#[tokio::test]
async fn list_worker_agent_connections_rejects_container_profile_and_reports_errors() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let container_node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Ephemeral Docker".to_string(),
            kind: WORKER_KIND_CONTAINER_PROFILE.to_string(),
            url: String::new(),
            auth_token: None,
            device_id: None,
            pairing_code: None,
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

    let err = list_worker_agent_connections(&db, &store, &container_node.id)
        .await
        .unwrap_err();
    assert!(err.contains("remote_helix"));
    assert!(err.contains("ssh_remote"));
    assert!(err.contains("container_profile"));

    // Peer HTTP error payload is surfaced with node/status detail.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let _ = read_http_request(&mut stream).await;
        let body = json!({ "error": "Unauthorized worker token" }).to_string();
        let resp = format!(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
    });
    let remote_node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "Error Peer".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: format!("http://127.0.0.1:{}", port),
            auth_token: Some("tok-1".to_string()),
            device_id: None,
            pairing_code: None,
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
    let http_err = list_worker_agent_connections(&db, &store, &remote_node.id)
        .await
        .unwrap_err();
    server.await.unwrap();
    assert!(http_err.contains("401"), "err={}", http_err);
    assert!(http_err.contains("Unauthorized worker token"), "err={}", http_err);
}

#[tokio::test]
async fn list_worker_agent_connections_ssh_remote_opens_and_closes_tunnel() {
    let db = init_memory_db().await.unwrap();
    let store = SecretStore::ephemeral();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let req = read_http_request(&mut stream).await;
                let (status, body) = if req.request_line.starts_with("GET /api/health") {
                    ("200 OK", json!({ "ok": true }).to_string())
                } else if req
                    .request_line
                    .starts_with("POST /api/rpc/list_agent_connections")
                {
                    (
                        "200 OK",
                        json!([
                            {
                                "id": "ssh-omp-1",
                                "name": "SSH OMP",
                                "agentKind": "omp",
                                "isDefault": true
                            }
                        ])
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

    let node = create_worker_node(
        &db,
        &store,
        UpsertWorkerNodeInput {
            name: "SSH Dev Box".to_string(),
            kind: WORKER_KIND_SSH_REMOTE.to_string(),
            url: String::new(),
            auth_token: Some("tok-ssh-1".to_string()),
            device_id: Some("dev-ssh-1".to_string()),
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: json!({
                "destination": "ubuntu@devbox.internal",
                "remotePort": 7878,
            })
            .to_string(),
            propagate_skills: false,
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let transport = Arc::new(MockProbeSshTransport::default());
    let ssh_manager = SshTunnelManager::with_transport(
        transport.clone(),
        Duration::from_millis(20),
        Duration::from_secs(2),
        Duration::from_millis(300),
    )
    .with_local_port_override(port);

    let agents = list_worker_agent_connections_with_ssh_manager(
        &db,
        &store,
        &node.id,
        &ssh_manager,
    )
    .await
    .unwrap();
    server.abort();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].id, "ssh-omp-1");
    assert_eq!(agents[0].kind.as_deref(), Some("omp"));
    assert!(agents[0].is_default);
    assert_eq!(transport.opened.lock().unwrap().len(), 1);
    assert_eq!(transport.closed.lock().unwrap().len(), 1);
}
