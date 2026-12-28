use std::sync::{Arc, Mutex};

use futures::{SinkExt, StreamExt};
use helix_core::acp::client::AcpClient;
use helix_core::acp::devin_api::{
    DevinApiClient, DevinCloudConfig, DevinCreateSessionRequest, ProjectDevinConfig,
};
use helix_core::acp::protocol::SessionUpdate;
use helix_core::db::init_memory_db;
use helix_core::host_resources::count_active_local_workstreams;
use helix_core::secrets::SecretStore;
use helix_core::service;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message as WsMessage;

/// Minimal mock HTTP server for testing Devin REST v3 endpoints.
async fn spawn_mock_devin_http_server(
    captured_requests: Arc<Mutex<Vec<(String, String)>>>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let cap = captured_requests.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = raw.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let body = raw
                    .split("\r\n\r\n")
                    .nth(1)
                    .unwrap_or("")
                    .to_string();
                cap.lock().unwrap().push((format!("{} {}", method, path), body));

                let (status, resp_body) = match (method.as_str(), path.as_str()) {
                    ("GET", p) if p.contains("/repositories") => (
                        "200 OK",
                        json!({
                            "items": [
                                { "id": "r1", "full_name": "acme/desktop-app", "default_branch": "main" }
                            ]
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.contains("/playbooks") => (
                        "200 OK",
                        json!({
                            "items": [
                                { "playbook_id": "pb-desktop-tests", "title": "Run Mac & Windows Tests" }
                            ]
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.contains("/snapshot-setup/blueprints") => (
                        "200 OK",
                        json!({
                            "items": [
                                { "id": "snap-mac-win", "name": "Desktop CI VM", "status": "ready" }
                            ]
                        })
                        .to_string(),
                    ),
                    ("POST", p) if p.ends_with("/attachments") => (
                        "200 OK",
                        json!({
                            "url": "https://attachments.devin.ai/uploaded/test-1.png"
                        })
                        .to_string(),
                    ),
                    ("POST", p) if p.ends_with("/sessions") => (
                        "201 Created",
                        json!({
                            "session_id": "devin-rest-created-999",
                            "url": "https://app.devin.ai/sessions/rest-created-999",
                            "status": "new"
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.ends_with("/messages") || p.contains("/messages?") => (
                        "200 OK",
                        json!({
                            "items": [
                                { "event_id": "m1", "type": "user_message", "message": "Run tests" },
                                { "event_id": "m2", "type": "devin_message", "message": "All tests passed!" }
                            ]
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.contains("/sessions/insights") => (
                        "200 OK",
                        json!({
                            "items": [
                                {
                                    "session_id": "devin-rest-created-999",
                                    "org_id": "org-work",
                                    "status": "working",
                                    "url": "https://app.devin.ai/sessions/rest-created-999",
                                    "acus_consumed": 3.5,
                                    "session_size": "m",
                                    "num_user_messages": 3,
                                    "num_devin_messages": 5,
                                    "devin_mode": "normal",
                                    "pull_requests": [
                                        { "pr_url": "https://github.com/acme/desktop-app/pull/42", "pr_state": "open" }
                                    ],
                                    "tags": ["desktop-app"]
                                }
                            ]
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.contains("/sessions/devin-") => (
                        "200 OK",
                        json!({
                            "session_id": "devin-rest-created-999",
                            "org_id": "org-work",
                            "status": "working",
                            "url": "https://app.devin.ai/sessions/rest-created-999",
                            "acus_consumed": 3.5,
                            "pull_requests": [
                                { "pr_url": "https://github.com/acme/desktop-app/pull/42", "pr_state": "open" }
                            ],
                            "tags": ["desktop-app"]
                        })
                        .to_string(),
                    ),
                    ("GET", p) if p.contains("/sessions") => (
                        "200 OK",
                        json!({
                            "items": [
                                {
                                    "session_id": "devin-list-1",
                                    "org_id": "org-work",
                                    "status": "sleeping",
                                    "acus_consumed": 1.2
                                }
                            ],
                            "end_cursor": "cursor-1",
                            "has_next_page": false
                        })
                        .to_string(),
                    ),
                    ("POST", p) if p.ends_with("/archive") || p.ends_with("/unarchive") => {
                        ("200 OK", json!({ "ok": true }).to_string())
                    }
                    ("DELETE", p) if p.contains("/sessions/") => {
                        ("200 OK", json!({ "ok": true }).to_string())
                    }
                    _ => ("404 Not Found", json!({ "detail": "Not found" }).to_string()),
                };

                let http_resp = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
            });
        }
    });
    format!("http://{}/v3", addr)
}

/// Minimal mock Devin ACP v2 WebSocket server.
async fn spawn_mock_devin_ws_server(
    captured_auth: Arc<Mutex<Option<String>>>,
    captured_rpc: Arc<Mutex<Vec<Value>>>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let auth_slot = captured_auth.clone();
            let rpc_log = captured_rpc.clone();
            tokio::spawn(async move {
                let ws_stream = tokio_tungstenite::accept_hdr_async(
                    stream,
                    |req: &Request, resp: Response| {
                        let auth = req
                            .headers()
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(String::from);
                        *auth_slot.lock().unwrap() = auth;
                        Ok(resp)
                    },
                )
                .await
                .unwrap();

                let (mut sink, mut rx) = ws_stream.split();
                while let Some(Ok(msg)) = rx.next().await {
                    let WsMessage::Text(text) = msg else { continue };
                    let Ok(req) = serde_json::from_str::<Value>(&text) else { continue };
                    rpc_log.lock().unwrap().push(req.clone());
                    let id = req.get("id").cloned().unwrap_or(json!(1));
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");

                    match method {
                        "initialize" => {
                            // Verify real ACP v2 request shape (`info` + `capabilities`).
                            let has_info = req
                                .get("params")
                                .and_then(|p| p.get("info"))
                                .is_some();
                            let resp = if has_info {
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "protocolVersion": 2,
                                        "info": { "name": "devin", "title": "Devin", "version": "1.0.0" },
                                        "capabilities": {
                                            "session": {
                                                "prompt": {
                                                    "image": {},
                                                    "audio": {},
                                                    "embeddedContext": {}
                                                }
                                            }
                                        }
                                    }
                                })
                            } else {
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": { "code": -32602, "message": "Invalid params" }
                                })
                            };
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/new" => {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": "devin-ws-alloc-1",
                                    "configOptions": [
                                        {
                                            "id": "agent_mode",
                                            "name": "Mode",
                                            "type": "select",
                                            "currentValue": "normal",
                                            "options": [
                                                { "value": "normal", "name": "Normal" },
                                                { "value": "fast", "name": "Fast" }
                                            ]
                                        }
                                    ]
                                }
                            });
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/list" => {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessions": [
                                        { "sessionId": "devin-existing-1", "title": "Fix Windows build" }
                                    ]
                                }
                            });
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/resume" => {
                            let sid = req
                                .get("params")
                                .and_then(|p| p.get("sessionId"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("devin-ws-alloc-1");
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "sessionId": sid, "configOptions": [] }
                            });
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/prompt" => {
                            let sid = req
                                .get("params")
                                .and_then(|p| p.get("sessionId"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("devin-ws-alloc-1");
                            // Match real Devin Cloud ACP v2: immediate ACK with no stopReason,
                            // followed by async session/update chunks and state_update(idle).
                            let ack = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "_meta": {
                                        "cognition.ai/session": {
                                            "cognition.ai/statusEnum": "working"
                                        }
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(ack.to_string().into())).await;
                            let running = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "state_update",
                                        "state": "running"
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(running.to_string().into())).await;
                            let chunk1 = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "messageId": "msg-1",
                                        "content": { "type": "text", "text": "Checking repo." }
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(chunk1.to_string().into())).await;
                            let tool = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": "tc-1",
                                        "title": "git log -1",
                                        "status": "completed"
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(tool.to_string().into())).await;
                            let chunk2 = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "messageId": "msg-2",
                                        "content": { "type": "text", "text": "Hello from Devin Cloud!" }
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(chunk2.to_string().into())).await;
                            let done = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "state_update",
                                        "state": "idle",
                                        "stopReason": "end_turn"
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(done.to_string().into())).await;
                        }
                        _ => {}
                    }
                }
            });
        }
    });
    format!("ws://{}/acp/live", addr)
}

#[tokio::test]
async fn devin_api_client_fetches_resources_and_manages_session_lifecycle() {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let base_url = spawn_mock_devin_http_server(captured.clone()).await;
    let client = DevinApiClient::new("cog_test_pat", Some(base_url)).unwrap();

    let resources = client.list_org_resources("org-work").await;
    assert_eq!(resources.repositories.len(), 1);
    assert_eq!(resources.repositories[0].full_name, "acme/desktop-app");
    assert_eq!(resources.playbooks.len(), 1);
    assert_eq!(resources.playbooks[0].playbook_id, "pb-desktop-tests");
    assert_eq!(resources.blueprints.len(), 1);
    assert_eq!(resources.blueprints[0].id, "snap-mac-win");

    let created = client
        .create_session(
            "org-work",
            &DevinCreateSessionRequest {
                prompt: "Run desktop tests".to_string(),
                playbook_id: Some("pb-desktop-tests".to_string()),
                snapshot_id: Some("snap-mac-win".to_string()),
                repos: Some(vec!["acme/desktop-app".to_string()]),
                max_acu_limit: Some(10),
                tags: Some(vec!["desktop-app".to_string()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(created.session_id, "devin-rest-created-999");

    let status = client
        .get_session("org-work", &created.session_id)
        .await
        .unwrap();
    assert_eq!(status.status, "working");
    assert_eq!(status.acus_consumed, Some(3.5));
    assert_eq!(status.session_size.as_deref(), Some("m"));
    assert_eq!(status.num_user_messages, Some(3));
    assert_eq!(status.num_devin_messages, Some(5));
    assert_eq!(status.devin_mode.as_deref(), Some("normal"));
    assert_eq!(status.pull_requests.len(), 1);
    assert_eq!(
        status.web_url(),
        "https://app.devin.ai/sessions/rest-created-999"
    );

    let msgs = client
        .list_messages("org-work", &created.session_id, Some(50))
        .await
        .unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[1].role, "assistant");

    client
        .archive_session("org-work", &created.session_id)
        .await
        .unwrap();
    client
        .unarchive_session("org-work", &created.session_id)
        .await
        .unwrap();
    client
        .terminate_session("org-work", &created.session_id)
        .await
        .unwrap();
}

#[tokio::test]
async fn devin_cloud_transport_speaks_acp_v2_injects_org_meta_and_streams() {
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth.clone(), captured_rpc.clone()).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_ws_secret".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec!["acme/desktop-app".to_string()],
    };

    let client = AcpClient::devin_cloud(cfg, None).await.unwrap();
    let init = client.initialize().await.unwrap();
    assert_eq!(init.protocol_version, json!(2));
    assert_eq!(init.agent_info.as_ref().map(|i| i.name.as_str()), Some("devin"));
    assert!(init.supports_session_list());
    assert!(init.supports_session_resume());
    assert!(init.supports_image_prompts());
    assert_eq!(
        captured_auth.lock().unwrap().as_deref(),
        Some("Bearer cog_ws_secret")
    );

    // session/new should inject _meta["cognition.ai/orgId"] and strip local mcpServers,
    // and augment configOptions with playbook_id, snapshot_id, and max_acu_limit.
    let new_res = client
        .session_new_with_mcp(
            "/local/path".to_string(),
            vec![json!({ "name": "helix-memory", "url": "http://127.0.0.1:9999" })],
        )
        .await
        .unwrap();
    assert_eq!(new_res.session_id, "devin-ws-alloc-1");
    let option_ids: Vec<&str> = new_res
        .config_options
        .iter()
        .map(|o| o.id.as_str())
        .collect();
    assert!(option_ids.contains(&"agent_mode"));
    assert!(option_ids.contains(&"playbook_id"));
    assert!(option_ids.contains(&"snapshot_id"));
    assert!(option_ids.contains(&"max_acu_limit"));

    // Verify session/list injects cognition.ai/orgIds.
    let listed = client.session_list(None, None).await.unwrap();
    assert_eq!(listed.sessions.len(), 1);
    assert_eq!(listed.sessions[0].session_id, "devin-existing-1");

    // Verify streaming prompt works directly over WS when no REST-only launch options are set.
    let streamed = Arc::new(Mutex::new(String::new()));
    let streamed_cb = streamed.clone();
    let prompt_res = client
        .prompt_streaming(
            new_res.session_id.clone(),
            "Check status".to_string(),
            move |u| {
                if let SessionUpdate::TextDelta { delta } = u {
                    streamed_cb.lock().unwrap().push_str(&delta);
                }
            },
        )
        .await
        .unwrap();
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(
        streamed.lock().unwrap().as_str(),
        "Checking repo.\n\nHello from Devin Cloud!"
    );

    let rpcs = captured_rpc.lock().unwrap();
    let init_req = rpcs.iter().find(|r| r["method"] == "initialize").unwrap();
    assert_eq!(init_req["params"]["protocolVersion"], json!(2));
    assert_eq!(init_req["params"]["info"]["name"], json!("helix"));
    assert!(init_req["params"].get("clientInfo").is_none());

    let new_req = rpcs.iter().find(|r| r["method"] == "session/new").unwrap();
    assert_eq!(
        new_req["params"]["_meta"]["cognition.ai/orgId"],
        json!("org-work")
    );
    assert_eq!(new_req["params"]["mcpServers"], json!([]));

    let list_req = rpcs.iter().find(|r| r["method"] == "session/list").unwrap();
    assert_eq!(
        list_req["params"]["_meta"]["cognition.ai/orgIds"],
        json!(["org-work"])
    );
}

#[tokio::test]
async fn devin_cloud_transport_uses_rest_launch_when_project_sets_playbook_and_snapshot() {
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth, captured_rpc.clone()).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_ws_secret".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec![],
    };
    let proj_cfg = ProjectDevinConfig {
        project_id: "proj-1".to_string(),
        org_id: "org-work".to_string(),
        repos: vec!["acme/desktop-app".to_string()],
        playbook_id: "pb-desktop-tests".to_string(),
        playbook_title: "Run Mac & Windows Tests".to_string(),
        snapshot_id: "snap-mac-win".to_string(),
        snapshot_name: "Desktop CI VM".to_string(),
        max_acu_limit: Some(15),
        tags: vec!["desktop".to_string()],
        updated_at: String::new(),
    };

    let client = AcpClient::devin_cloud(cfg, Some(proj_cfg)).await.unwrap();
    client.initialize().await.unwrap();
    let new_res = client.session_new("".to_string()).await.unwrap();

    let streamed = Arc::new(Mutex::new(String::new()));
    let streamed_cb = streamed.clone();
    client
        .prompt_streaming(
            new_res.session_id.clone(),
            "Run macOS and Windows smoke tests".to_string(),
            move |u| {
                if let SessionUpdate::TextDelta { delta } = u {
                    streamed_cb.lock().unwrap().push_str(&delta);
                }
            },
        )
        .await
        .unwrap();

    // Resolved session ID should now be upgraded to the REST-created Devin session ID.
    assert_eq!(
        client.resolved_session_id().as_deref(),
        Some("devin-rest-created-999")
    );
    assert!(streamed
        .lock()
        .unwrap()
        .contains("https://app.devin.ai/sessions/rest-created-999"));

    // Verify REST POST /sessions was called with playbook_id & snapshot_id.
    let http_reqs = captured_http.lock().unwrap();
    let create_req = http_reqs
        .iter()
        .find(|(req, _)| req.starts_with("POST ") && req.ends_with("/sessions"))
        .expect("expected POST /sessions");
    let body: Value = serde_json::from_str(&create_req.1).unwrap();
    assert_eq!(body["playbook_id"], json!("pb-desktop-tests"));
    assert_eq!(body["snapshot_id"], json!("snap-mac-win"));
    assert_eq!(body["max_acu_limit"], json!(15));
    assert_eq!(body["repos"], json!(["acme/desktop-app"]));

    // Verify WS session/resume attached to the newly created REST session ID.
    let rpcs = captured_rpc.lock().unwrap();
    let resume_req = rpcs
        .iter()
        .find(|r| r["method"] == "session/resume")
        .expect("expected session/resume");
    assert_eq!(
        resume_req["params"]["sessionId"],
        json!("devin-rest-created-999")
    );
}

#[tokio::test]
async fn project_devin_config_crud_roundtrip() {
    let db = init_memory_db().await.unwrap();
    let proj = service::create_project(
        &db,
        "Desktop App".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    assert!(service::get_project_devin_config(&db, proj.id.clone())
        .await
        .unwrap()
        .is_none());

    let saved = service::update_project_devin_config(
        &db,
        ProjectDevinConfig {
            project_id: proj.id.clone(),
            org_id: "org-work".to_string(),
            repos: vec!["acme/desktop-app".to_string()],
            playbook_id: "pb-1".to_string(),
            playbook_title: "Desktop Release".to_string(),
            snapshot_id: "snap-1".to_string(),
            snapshot_name: "Mac+Win VM".to_string(),
            max_acu_limit: Some(20),
            tags: vec!["ci".to_string(), "desktop".to_string()],
            updated_at: String::new(),
        },
    )
    .await
    .unwrap();
    assert_eq!(saved.org_id, "org-work");
    assert_eq!(saved.max_acu_limit, Some(20));

    let fetched = service::get_project_devin_config(&db, proj.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fetched.repos, vec!["acme/desktop-app".to_string()]);
    assert_eq!(fetched.playbook_id, "pb-1");
    assert_eq!(fetched.snapshot_id, "snap-1");
    assert_eq!(fetched.tags, vec!["ci".to_string(), "desktop".to_string()]);

    service::delete_project_devin_config(&db, proj.id.clone())
        .await
        .unwrap();
    assert!(service::get_project_devin_config(&db, proj.id)
        .await
        .unwrap()
        .is_none());
}

#[test]
fn remote_and_cloud_agents_skip_local_host_environment_context() {
    let mk = |transport: &str, config: &str| helix_core::models::AgentConnection {
        id: "a1".to_string(),
        name: "Test".to_string(),
        transport: transport.to_string(),
        config: config.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: chrono::Utc::now(),
    };
    assert!(service::is_remote_or_cloud_agent(&mk("devin-cloud", "{}")));
    assert!(service::is_remote_or_cloud_agent(&mk("hermes-gateway", "{}")));
    assert!(service::is_remote_or_cloud_agent(&mk("websocket", "{}")));
    assert!(service::is_remote_or_cloud_agent(&mk("http", "{}")));
    assert!(service::is_remote_or_cloud_agent(&mk(
        "stdio",
        r#"{"command":"ssh","args":["user@host","hermes","acp"]}"#
    )));
    assert!(service::is_remote_or_cloud_agent(&mk(
        "stdio",
        r#"{"command":"/usr/bin/ssh","args":[]}"#
    )));
    assert!(service::is_remote_or_cloud_agent(&mk("HTTP", "{}")));
    assert!(!service::is_remote_or_cloud_agent(&mk(
        "stdio",
        r#"{"command":"agy","args":["acp"]}"#
    )));
}

#[tokio::test]
async fn devin_cloud_session_classifies_remote_and_is_not_counted_local() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(service::AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    let devin = service::create_agent_connection(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("devin agent");
    let session = service::create_session(
        &db,
        None,
        "Devin Cloud Session".to_string(),
        Some(devin.id.clone()),
    )
    .await
    .expect("devin session");

    let local_agent = service::create_agent_connection(
        &db,
        "Local Agent".to_string(),
        "stdio".to_string(),
        r#"{"command":"agy","args":["acp"]}"#.to_string(),
        None,
    )
    .await
    .expect("local agent");
    let local_session = service::create_session(
        &db,
        None,
        "Local Session".to_string(),
        Some(local_agent.id.clone()),
    )
    .await
    .expect("local session");

    assert!(service::is_remote_or_cloud_agent(&devin));
    assert!(service::session_is_remote_workstream(&db, &session.id).await);
    assert!(!service::session_is_remote_workstream(&db, &local_session.id).await);

    {
        let mut map = acp.active_turns.lock().unwrap();
        map.insert(
            session.id.clone(),
            service::ActiveTurnEntry {
                turn_id: 0,
                started_at_ms: 0,
                streaming_text: Arc::new(Mutex::new(String::new())),
                streaming_thought: Arc::new(Mutex::new(String::new())),
                tool_calls: Arc::new(Mutex::new(Vec::new())),
                plan: Arc::new(Mutex::new(Vec::new())),
                subagents: Arc::new(Mutex::new(Vec::new())),
                compactions: Arc::new(Mutex::new(Vec::new())),
            },
        );
    }
    acp.workstream_governor.mark_in_flight(&session.id);
    assert_eq!(
        count_active_local_workstreams(&db, Some(&acp)).await,
        0,
        "active Devin Cloud session must not count as a local workstream"
    );
}

#[tokio::test]
async fn devin_cloud_background_frames_receive_unsolicited_updates() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{}/acp/live", addr);

    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let ws_stream = tokio_tungstenite::accept_async(stream).await.unwrap();
        let (mut sink, mut rx) = ws_stream.split();
        // Wait for initialize, then push an unsolicited external session/update!
        if let Some(Ok(WsMessage::Text(text))) = rx.next().await {
            let req: Value = serde_json::from_str(&text).unwrap();
            let id = req.get("id").cloned().unwrap_or(json!(1));
            let init_resp = json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": 2,
                    "info": { "name": "devin", "version": "1.0.0" },
                    "capabilities": {}
                }
            });
            let _ = sink
                .send(WsMessage::Text(init_resp.to_string().into()))
                .await;

            let external_update = json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "devin-ext-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Sent from app.devin.ai!" }
                    }
                }
            });
            let _ = sink
                .send(WsMessage::Text(external_update.to_string().into()))
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    });

    let cfg = DevinCloudConfig {
        token: "cog_test".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: None,
        default_repos: vec![],
    };
    let client = AcpClient::devin_cloud(cfg, None).await.unwrap();
    let mut bg_rx = client
        .subscribe_background_frames()
        .expect("devin-cloud should support background frame subscription");

    client.initialize().await.unwrap();

    // Drain until we see the unsolicited external session/update frame.
    let mut saw_external = false;
    for _ in 0..5 {
        if let Ok(Ok(frame)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), bg_rx.recv()).await
        {
            if frame.contains("Sent from app.devin.ai!") {
                saw_external = true;
                break;
            }
        }
    }
    assert!(saw_external, "expected unsolicited background frame from Devin WS");
}

#[tokio::test]
async fn devin_cloud_rest_first_prompt_uploads_images_as_attachment_urls() {
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth.clone(), captured_rpc.clone()).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_rest_img".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec!["acme/desktop-app".to_string()],
    };
    let proj_cfg = ProjectDevinConfig {
        project_id: "proj-img".to_string(),
        org_id: "org-work".to_string(),
        repos: vec!["acme/desktop-app".to_string()],
        playbook_id: "pb-desktop-tests".to_string(),
        playbook_title: "Run Mac & Windows Tests".to_string(),
        snapshot_id: String::new(),
        snapshot_name: String::new(),
        max_acu_limit: None,
        tags: vec![],
        updated_at: String::new(),
    };

    let client = AcpClient::devin_cloud(cfg, Some(proj_cfg)).await.unwrap();
    let init = client.initialize().await.unwrap();
    assert!(init.supports_image_prompts());

    let new_res = client.session_new("".to_string()).await.unwrap();
    let blocks = vec![
        helix_core::acp::protocol::PromptContentBlock::text("Please fix the button layout"),
        // "hello" in base64
        helix_core::acp::protocol::PromptContentBlock::image("aGVsbG8=", "image/png"),
    ];
    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res.session_id.clone(),
            blocks,
            |_| {},
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let http_calls = captured_http.lock().unwrap().clone();
    let upload_idx = http_calls
        .iter()
        .position(|(req, _)| req == "POST /v3/organizations/org-work/attachments")
        .expect("expected POST /v3/organizations/org-work/attachments");
    let create_idx = http_calls
        .iter()
        .position(|(req, _)| req == "POST /v3/organizations/org-work/sessions")
        .expect("expected POST /v3/organizations/org-work/sessions");
    assert!(
        upload_idx < create_idx,
        "attachment must be uploaded before creating the Devin session"
    );

    let create_body: Value = serde_json::from_str(&http_calls[create_idx].1).unwrap();
    assert_eq!(create_body["prompt"], "Please fix the button layout");
    assert_eq!(
        create_body["attachment_urls"],
        json!(["https://attachments.devin.ai/uploaded/test-1.png"])
    );
}

#[tokio::test]
async fn devin_cloud_ws_prompt_uploads_embedded_blob_resources_and_strips_local_path_note() {
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth.clone(), captured_rpc.clone()).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_ws_blob".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec![],
    };

    let client = AcpClient::devin_cloud(cfg, None).await.unwrap();
    client.initialize().await.unwrap();
    let new_res = client.session_new("".to_string()).await.unwrap();

    let blocks = vec![
        helix_core::acp::protocol::PromptContentBlock::text("Review this PDF spec"),
        helix_core::acp::protocol::PromptContentBlock::embedded_blob_resource(
            "file:///C:/Users/test/AppData/Local/Temp/helix-uploads/s1/spec.pdf",
            Some("application/pdf".to_string()),
            "JVBERi0xLjQ=",
        ),
        helix_core::acp::protocol::PromptContentBlock::text(
            "[Attached file: spec.pdf (application/pdf, 8 bytes) saved at: C:\\Users\\test\\AppData\\Local\\Temp\\helix-uploads\\s1\\spec.pdf. You can inspect or read this file from that path.]",
        ),
    ];

    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res.session_id.clone(),
            blocks,
            |_| {},
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let http_calls = captured_http.lock().unwrap().clone();
    assert!(
        http_calls
            .iter()
            .any(|(req, _)| req == "POST /v3/organizations/org-work/attachments"),
        "expected embedded blob resource to be uploaded via Devin attachments API"
    );

    let rpc_calls = captured_rpc.lock().unwrap().clone();
    let prompt_rpc = rpc_calls
        .iter()
        .find(|v| v.get("method").and_then(|m| m.as_str()) == Some("session/prompt"))
        .expect("expected WS session/prompt");
    let prompt_arr = prompt_rpc["params"]["prompt"].as_array().unwrap();
    let texts: Vec<&str> = prompt_arr
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect();
    assert!(
        texts
            .iter()
            .any(|t| t.contains("ATTACHMENT:\"https://attachments.devin.ai/uploaded/test-1.png\"")),
        "expected uploaded attachment URL reference in WS prompt, got: {:?}",
        texts
    );
    assert!(
        !texts.iter().any(|t| t.contains("saved at: C:\\Users\\")),
        "local Windows temp path note should be stripped after upload, got: {:?}",
        texts
    );
}

async fn spawn_mock_devin_ws_server_with_caps(
    prompt_caps: Value,
    captured_rpc: Arc<Mutex<Vec<Value>>>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let rpc_log = captured_rpc.clone();
            let caps = prompt_caps.clone();
            tokio::spawn(async move {
                let ws_stream = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (mut sink, mut rx) = ws_stream.split();
                while let Some(Ok(msg)) = rx.next().await {
                    let WsMessage::Text(text) = msg else { continue };
                    let Ok(req) = serde_json::from_str::<Value>(&text) else { continue };
                    rpc_log.lock().unwrap().push(req.clone());
                    let id = req.get("id").cloned().unwrap_or(json!(1));
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    match method {
                        "initialize" => {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": 2,
                                    "info": { "name": "devin", "title": "Devin", "version": "1.0.0" },
                                    "capabilities": {
                                        "session": {
                                            "prompt": caps
                                        }
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/new" => {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": "devin-ws-caps-1",
                                    "configOptions": []
                                }
                            });
                            let _ = sink.send(WsMessage::Text(resp.to_string().into())).await;
                        }
                        "session/prompt" => {
                            let sid = req
                                .get("params")
                                .and_then(|p| p.get("sessionId"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("devin-ws-caps-1");
                            let ack = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {}
                            });
                            let _ = sink.send(WsMessage::Text(ack.to_string().into())).await;
                            let done = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "state_update",
                                        "state": "idle",
                                        "stopReason": "end_turn"
                                    }
                                }
                            });
                            let _ = sink.send(WsMessage::Text(done.to_string().into())).await;
                        }
                        _ => {}
                    }
                }
            });
        }
    });
    format!("ws://{}/acp/live", addr)
}

async fn spawn_failing_upload_devin_http_server(
    captured_requests: Arc<Mutex<Vec<(String, String)>>>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let cap = captured_requests.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = raw.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
                cap.lock().unwrap().push((format!("{} {}", method, path), body));

                let (status, resp_body) = if method == "POST" && path.ends_with("/attachments") {
                    (
                        "500 Internal Server Error",
                        json!({ "detail": "Attachment storage unavailable" }).to_string(),
                    )
                } else {
                    ("200 OK", json!({ "items": [] }).to_string())
                };
                let http_resp = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
            });
        }
    });
    format!("http://{}/v3", addr)
}

#[tokio::test]
async fn devin_cloud_rest_first_prompt_inlines_embedded_text_resource_and_preserves_unrelated_fallback_notes()
{
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth, captured_rpc).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_rest_text".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec![],
    };
    let proj_cfg = ProjectDevinConfig {
        project_id: "proj-text".to_string(),
        org_id: "org-work".to_string(),
        repos: vec![],
        playbook_id: "pb-desktop-tests".to_string(),
        playbook_title: "Tests".to_string(),
        snapshot_id: String::new(),
        snapshot_name: String::new(),
        max_acu_limit: None,
        tags: vec![],
        updated_at: String::new(),
    };

    let client = AcpClient::devin_cloud(cfg, Some(proj_cfg)).await.unwrap();
    client.initialize().await.unwrap();
    let new_res = client.session_new("".to_string()).await.unwrap();

    let blocks = vec![
        helix_core::acp::protocol::PromptContentBlock::text("Please review these files"),
        helix_core::acp::protocol::PromptContentBlock::embedded_text_resource(
            "file:///tmp/helix/main.rs",
            Some("text/x-rust".to_string()),
            "fn main() { println!(\"hello\"); }",
        ),
        helix_core::acp::protocol::PromptContentBlock::embedded_blob_resource(
            "file:///tmp/helix/small.pdf",
            Some("application/pdf".to_string()),
            "JVBERi0xLjQ=",
        ),
        helix_core::acp::protocol::PromptContentBlock::text(
            "[Attached file: small.pdf (application/pdf, 8 bytes) saved at: /tmp/helix/small.pdf. You can inspect or read this file from that path.]",
        ),
        helix_core::acp::protocol::PromptContentBlock::text(
            "[Attached file: huge.zip (application/zip, 15000000 bytes) saved at: /tmp/helix/huge.zip. You can inspect or read this file from that path.]",
        ),
    ];

    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res.session_id.clone(),
            blocks,
            |_| {},
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let http_calls = captured_http.lock().unwrap().clone();
    let upload_count = http_calls
        .iter()
        .filter(|(req, _)| req == "POST /v3/organizations/org-work/attachments")
        .count();
    assert_eq!(upload_count, 1, "only the binary PDF should be uploaded");

    let create_req = http_calls
        .iter()
        .find(|(req, _)| req == "POST /v3/organizations/org-work/sessions")
        .expect("expected POST /sessions");
    let body: Value = serde_json::from_str(&create_req.1).unwrap();
    let prompt_str = body["prompt"].as_str().unwrap();
    assert!(
        prompt_str.contains("Please review these files"),
        "prompt missing user text: {}",
        prompt_str
    );
    assert!(
        prompt_str.contains("[Attached file: main.rs (text/x-rust)]")
            && prompt_str.contains("```rs\nfn main() { println!(\"hello\"); }\n```"),
        "REST v3 prompt must include embedded_text_resource content, got: {}",
        prompt_str
    );
    assert!(
        !prompt_str.contains("small.pdf"),
        "local staged note for uploaded small.pdf should be stripped, got: {}",
        prompt_str
    );
    assert!(
        prompt_str.contains("huge.zip"),
        "unrelated >10 MB binary fallback note must be preserved, got: {}",
        prompt_str
    );
    assert_eq!(
        body["attachment_urls"],
        json!(["https://attachments.devin.ai/uploaded/test-1.png"])
    );
}

#[tokio::test]
async fn devin_cloud_ws_fallback_uploads_image_audio_and_rewrites_text_resource_when_native_caps_false()
{
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server_with_caps(
        json!({
            "image": false,
            "audio": false,
            "embeddedContext": false
        }),
        captured_rpc.clone(),
    )
    .await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_ws_fallback".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec![],
    };

    let client = AcpClient::devin_cloud(cfg, None).await.unwrap();
    let init = client.initialize().await.unwrap();
    assert!(init.supports_image_prompts());
    assert!(init.supports_audio_prompts());
    assert!(init.supports_embedded_context());

    let new_res = client.session_new("".to_string()).await.unwrap();
    let blocks = vec![
        helix_core::acp::protocol::PromptContentBlock::text("Check every attachment"),
        helix_core::acp::protocol::PromptContentBlock::image("aGVsbG8=", "image/png"),
        helix_core::acp::protocol::PromptContentBlock::audio("UklGRg==", "audio/wav"),
        helix_core::acp::protocol::PromptContentBlock::embedded_text_resource(
            "file:///tmp/helix/notes.md",
            Some("text/markdown".to_string()),
            "# Notes\nLine 1",
        ),
        helix_core::acp::protocol::PromptContentBlock::embedded_blob_resource(
            "file:///tmp/helix/report.pdf",
            Some("application/pdf".to_string()),
            "JVBERi0xLjQ=",
        ),
        helix_core::acp::protocol::PromptContentBlock::text(
            "[Attached file: report.pdf (application/pdf, 8 bytes) saved at: /tmp/helix/report.pdf. You can inspect or read this file from that path.]",
        ),
        helix_core::acp::protocol::PromptContentBlock::text(
            "[Attached file: archive.tar.gz (application/gzip, 20000000 bytes) saved at: /tmp/helix/archive.tar.gz. You can inspect or read this file from that path.]",
        ),
    ];

    let res = client
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res.session_id.clone(),
            blocks,
            |_| {},
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let http_calls = captured_http.lock().unwrap().clone();
    let upload_count = http_calls
        .iter()
        .filter(|(req, _)| req == "POST /v3/organizations/org-work/attachments")
        .count();
    assert_eq!(
        upload_count, 3,
        "expected image, audio, and resource blob to be uploaded when native caps are false"
    );

    let rpc_calls = captured_rpc.lock().unwrap().clone();
    let prompt_rpc = rpc_calls
        .iter()
        .find(|v| v.get("method").and_then(|m| m.as_str()) == Some("session/prompt"))
        .expect("expected WS session/prompt");
    let prompt_arr = prompt_rpc["params"]["prompt"].as_array().unwrap();
    assert!(
        prompt_arr
            .iter()
            .all(|b| b.get("type").and_then(|t| t.as_str()) == Some("text")),
        "no raw image/audio/resource blocks should be sent when native caps are false, got: {:?}",
        prompt_arr
    );

    let texts: Vec<&str> = prompt_arr
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect();
    let attachment_refs = texts
        .iter()
        .filter(|t| t.contains("ATTACHMENT:\"https://attachments.devin.ai/uploaded/test-1.png\""))
        .count();
    assert_eq!(attachment_refs, 3, "expected 3 ATTACHMENT URL blocks: {:?}", texts);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("[Attached file: notes.md (text/markdown)]") && t.contains("# Notes\nLine 1")),
        "embedded_text_resource should be rewritten to fenced text block: {:?}",
        texts
    );
    assert!(
        !texts.iter().any(|t| t.contains("report.pdf")),
        "uploaded blob's local staged note should be stripped: {:?}",
        texts
    );
    assert!(
        texts.iter().any(|t| t.contains("archive.tar.gz")),
        "unrelated >10 MB binary fallback note should be preserved: {:?}",
        texts
    );
}

#[tokio::test]
async fn devin_cloud_propagates_invalid_base64_and_upload_http_errors() {
    // 1. Invalid base64 fails before REST POST /sessions
    let captured_auth = Arc::new(Mutex::new(None));
    let captured_rpc = Arc::new(Mutex::new(Vec::new()));
    let captured_http = Arc::new(Mutex::new(Vec::new()));

    let ws_url = spawn_mock_devin_ws_server(captured_auth, captured_rpc).await;
    let api_base = spawn_mock_devin_http_server(captured_http.clone()).await;

    let cfg = DevinCloudConfig {
        token: "cog_bad_b64".to_string(),
        org_id: Some("org-work".to_string()),
        ws_url: Some(ws_url),
        api_base_url: Some(api_base),
        default_repos: vec![],
    };
    let proj_cfg = ProjectDevinConfig {
        project_id: "proj-b64".to_string(),
        org_id: "org-work".to_string(),
        repos: vec![],
        playbook_id: "pb-1".to_string(),
        playbook_title: "PB".to_string(),
        snapshot_id: String::new(),
        snapshot_name: String::new(),
        max_acu_limit: None,
        tags: vec![],
        updated_at: String::new(),
    };
    let client = AcpClient::devin_cloud(cfg, Some(proj_cfg)).await.unwrap();
    client.initialize().await.unwrap();
    let new_res = client.session_new("".to_string()).await.unwrap();

    let err = client
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("Bad image"),
                helix_core::acp::protocol::PromptContentBlock::image("!!!not-base64!!!", "image/png"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect_err("invalid base64 must fail");
    assert!(
        err.to_string().contains("Failed to decode attachment"),
        "unexpected error: {}",
        err
    );
    assert!(
        !captured_http
            .lock()
            .unwrap()
            .iter()
            .any(|(req, _)| req.ends_with("/sessions")),
        "POST /sessions must not be called after decode failure"
    );

    // 2. HTTP 500 from upload endpoint aborts WS session/prompt
    let captured_rpc2 = Arc::new(Mutex::new(Vec::new()));
    let captured_http2 = Arc::new(Mutex::new(Vec::new()));
    let ws_url2 = spawn_mock_devin_ws_server_with_caps(
        json!({ "image": false, "audio": false, "embeddedContext": false }),
        captured_rpc2.clone(),
    )
    .await;
    let api_base2 = spawn_failing_upload_devin_http_server(captured_http2).await;

    let client2 = AcpClient::devin_cloud(
        DevinCloudConfig {
            token: "cog_upload_err".to_string(),
            org_id: Some("org-work".to_string()),
            ws_url: Some(ws_url2),
            api_base_url: Some(api_base2),
            default_repos: vec![],
        },
        None,
    )
    .await
    .unwrap();
    client2.initialize().await.unwrap();
    let new_res2 = client2.session_new("".to_string()).await.unwrap();

    let err2 = client2
        .prompt_blocks_streaming_with_envelope_handlers(
            new_res2.session_id.clone(),
            vec![
                helix_core::acp::protocol::PromptContentBlock::text("Upload will fail"),
                helix_core::acp::protocol::PromptContentBlock::image("aGVsbG8=", "image/png"),
            ],
            |_| {},
            None,
            None,
        )
        .await
        .expect_err("HTTP 500 upload must fail");
    assert!(
        err2.to_string().contains("500") || err2.to_string().contains("Attachment"),
        "unexpected upload error: {}",
        err2
    );
    assert!(
        !captured_rpc2
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.get("method").and_then(|m| m.as_str()) == Some("session/prompt")),
        "WS session/prompt must not be sent after upload failure"
    );
}

#[test]
fn build_prompt_blocks_emits_fallback_when_stored_attachment_has_empty_data() {
    let blocks = service::build_prompt_blocks_for_attachments(
        "sess-1",
        "Check attachment".to_string(),
        Some(vec![service::PromptAttachment {
            id: Some("att-missing-42".to_string()),
            kind: "image".to_string(),
            data: String::new(),
            mime_type: "image/png".to_string(),
            name: Some("screenshot.png".to_string()),
            size: Some(1234),
            has_thumbnail: None,
        }]),
        service::PromptAttachmentCapabilities {
            supports_images: true,
            supports_audio: true,
            supports_embedded_context: true,
        },
        std::path::Path::new("."),
    );
    assert_eq!(blocks.len(), 2);
    let val = serde_json::to_value(&blocks[1]).unwrap();
    assert_eq!(val["type"], "text");
    let text = val["text"].as_str().unwrap();
    assert!(
        text.contains("screenshot.png") && text.contains("att-missing-42"),
        "expected fallback warning block, got: {}",
        text
    );
}

#[tokio::test]
#[ignore = "Requires live DEVIN_PAT env var"]
async fn live_devin_cloud_smoke_test() {
    let token = std::env::var("DEVIN_PAT").expect("DEVIN_PAT env var required");
    let cfg = DevinCloudConfig {
        token,
        org_id: None,
        ws_url: None,
        api_base_url: None,
        default_repos: vec![],
    };
    let client = AcpClient::devin_cloud(cfg, None).await.unwrap();
    let init = client.initialize().await.unwrap();
    assert_eq!(init.protocol_version, json!(2));
    assert!(init.supports_session_list());
    assert!(init.supports_session_resume());

    let new_res = client.session_new("".to_string()).await.unwrap();
    assert!(new_res.session_id.starts_with("devin-"));
    assert!(
        !new_res.config_options.is_empty(),
        "expected configOptions from Devin Cloud"
    );
    let listed = client.session_list(None, None).await.unwrap();
    let resumed_sid = listed
        .sessions
        .first()
        .map(|s| s.session_id.clone())
        .unwrap_or_else(|| new_res.session_id.clone());
    client
        .session_resume(resumed_sid.clone(), "".to_string())
        .await
        .unwrap();
    let reply = Arc::new(Mutex::new(String::new()));
    let reply_cb = reply.clone();
    let prompt_res = client
        .prompt_streaming(
            resumed_sid.clone(),
            "Reply with just the word PONG and nothing else.".to_string(),
            move |u| {
                if let SessionUpdate::TextDelta { delta } = u {
                    reply_cb.lock().unwrap().push_str(&delta);
                }
            },
        )
        .await
        .unwrap();
    let text = reply.lock().unwrap().clone();
    assert!(!text.trim().is_empty(), "expected non-empty reply from Devin Cloud");
    println!(
        "Live Devin Cloud OK: session_id={}, config_options={}, listed_sessions={}, stop={:?}, reply={:?}",
        new_res.session_id,
        new_res.config_options.len(),
        listed.sessions.len(),
        prompt_res.stop_reason,
        text
    );
    let _ = client.close().await;
}

#[tokio::test]
async fn devin_cloud_attachment_read_download_and_session_switching() {
    use helix_core::acp::devin_api::parse_devin_attachment_url;

    assert_eq!(
        parse_devin_attachment_url(
            "https://app.devin.ai/attachments/64a351c6-c235-4ab8-b373-4114cecfa7e5/image.png"
        ),
        Some((
            "64a351c6-c235-4ab8-b373-4114cecfa7e5".to_string(),
            "image.png".to_string()
        ))
    );
    assert_eq!(
        parse_devin_attachment_url(
            "ATTACHMENT:\"https://app.devin.ai/attachments/64a351c6-c235-4ab8-b373-4114cecfa7e5/image.png\""
        ),
        Some((
            "64a351c6-c235-4ab8-b373-4114cecfa7e5".to_string(),
            "image.png".to_string()
        ))
    );
    assert_eq!(
        parse_devin_attachment_url(
            "https://api.devin.ai/v3/organizations/org_123/attachments/uuid-1/report.txt"
        ),
        Some(("uuid-1".to_string(), "report.txt".to_string()))
    );
    assert_eq!(parse_devin_attachment_url("https://example.com/attachments/a/b.png"), None);

    let captured_hits: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let hits_srv = captured_hits.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let hits = hits_srv.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = raw.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let has_auth = raw
                    .lines()
                    .any(|l| l.eq_ignore_ascii_case("authorization: bearer cog_test_secret_123"));
                hits.lock().unwrap().push(path.clone());

                if !has_auth {
                    let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 24\r\nConnection: close\r\n\r\n{\"detail\":\"Unauthorized\"}";
                    let _ = socket.write_all(resp.as_bytes()).await;
                    return;
                }

                if path == "/v3/organizations/org_test_99/sessions/devin-sess-42/attachments" {
                    let body = json!([
                        {
                            "attachment_id": "att-img-1",
                            "name": "image.png",
                            "url": "https://app.devin.ai/attachments/att-img-1/image.png",
                            "content_type": "image/png",
                            "source": "devin"
                        },
                        {
                            "attachment_id": "att-txt-2",
                            "name": "report.txt",
                            "url": "https://app.devin.ai/attachments/att-txt-2/report.txt",
                            "content_type": "text/plain",
                            "source": "devin"
                        }
                    ])
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                } else if path == "/v3/organizations/org_test_99/attachments/att-img-1/image.png" {
                    let png: Vec<u8> = vec![137, 80, 78, 71, 13, 10, 26, 10];
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        png.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(&png).await;
                } else if path == "/v3/organizations/org_test_99/attachments/att-txt-2/report.txt" {
                    let body = "Devin summary report\nAll checks passed.\n";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                } else {
                    let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found";
                    let _ = socket.write_all(resp.as_bytes()).await;
                }
            });
        }
    });

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let tmp_root = std::env::temp_dir().join(format!(
        "helix-devin-att-test-{}-{}",
        std::process::id(),
        nanos
    ));
    let workspace_dir = tmp_root.join("workspace");
    let downloads_dir = tmp_root.join("downloads");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    std::fs::write(workspace_dir.join("local.md"), "local file content").unwrap();

    let db = init_memory_db().await.unwrap();
    let secret_store = helix_core::secrets::SecretStore::ephemeral();
    secret_store
        .create_secret(&db, "DevinTestToken", "cog_test_secret_123", "")
        .await
        .unwrap();

    let devin_conn = service::create_agent_connection(
        &db,
        "Devin Cloud".to_string(),
        "devin-cloud".to_string(),
        json!({
            "token": "{{secret:DevinTestToken}}",
            "apiBaseUrl": format!("http://{}/v3", addr)
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    // Simulate auto-discovered org_id persisted in app_settings (same as live Devin sessions).
    service::set_app_setting(
        &db,
        &format!("devin_discovered_org:{}", devin_conn.id),
        "org_test_99",
    )
    .await
    .unwrap();

    let local_conn = service::create_agent_connection(
        &db,
        "Local Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "Devin Project".to_string(),
        String::new(),
        String::new(),
        workspace_dir.to_string_lossy().to_string(),
        Some(devin_conn.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Devin Session".to_string(),
        Some(devin_conn.id.clone()),
    )
    .await
    .unwrap();

    sqlx::query("UPDATE sessions SET acp_session_id = ? WHERE id = ?")
        .bind("devin-sess-42")
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    // 1. Local-first: local.md reads locally without calling Devin API.
    let local = service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "local.md".to_string(),
    )
    .await
    .expect("local file should read locally");
    assert_eq!(local.content, "local file content");
    assert!(captured_hits.lock().unwrap().is_empty());

    // 2. Direct Devin attachment URL reads authenticated image data URL.
    let img = service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "https://app.devin.ai/attachments/att-img-1/image.png".to_string(),
    )
    .await
    .expect("Devin attachment URL should load authenticated");
    assert!(img
        .image_data_url
        .as_deref()
        .unwrap_or("")
        .starts_with("data:image/png;base64,"));
    assert_eq!(img.relative_path, "image.png");

    // 3. Missing local filename falls back to listing session attachments and reading report.txt.
    let txt = service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "report.txt".to_string(),
    )
    .await
    .expect("Devin session attachment filename should resolve");
    assert!(txt.content.contains("All checks passed."));
    assert!(!txt.is_binary);

    // 4. Download & save-to-dir for Devin attachment URL.
    let dl = service::read_session_workspace_file_for_download_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "https://app.devin.ai/attachments/att-img-1/image.png".to_string(),
    )
    .await
    .expect("Devin attachment download should succeed");
    assert_eq!(dl.name, "image.png");
    assert_eq!(dl.mime_type, "image/png");
    assert_eq!(dl.size_bytes, 8);

    let saved = service::save_session_workspace_file_to_dir_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "https://app.devin.ai/attachments/att-img-1/image.png".to_string(),
        &downloads_dir,
    )
    .await
    .expect("Devin attachment save-to-dir should succeed");
    assert_eq!(saved.file_name, "image.png");
    assert!(std::path::Path::new(&saved.saved_path).exists());

    // 5. Switch session from Devin Cloud to local agent: Devin attachment URL still works.
    sqlx::query("UPDATE sessions SET agent_connection_id = ? WHERE id = ?")
        .bind(&local_conn.id)
        .bind(&session.id)
        .execute(&db)
        .await
        .unwrap();

    let switched = service::read_session_workspace_file_with_secrets(
        &db,
        Some(&secret_store),
        session.id.clone(),
        "https://app.devin.ai/attachments/att-img-1/image.png".to_string(),
    )
    .await
    .expect("Devin attachment URL should still load after switching session to local agent");
    assert!(switched.image_data_url.is_some());

    let _ = std::fs::remove_dir_all(&tmp_root);
}
