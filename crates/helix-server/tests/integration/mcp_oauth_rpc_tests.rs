use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_helix_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [55u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db, acp_manager);
    let code = state.auth.generate_pairing_code().await.code;

    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let base_url = format!("http://{}", addr);
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "oauth-test-device",
            "deviceName": "OAuth Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token)
}

async fn start_minimal_oauth_provider() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let base_bg = base.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let base_req = base_bg.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.is_err() {
                    return;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let target = parts.next().unwrap_or("/").to_string();
                let mut headers: HashMap<String, String> = HashMap::new();
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if line == "\r\n" || line == "\n" {
                                break;
                            }
                            if let Some((k, v)) = line.split_once(':') {
                                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                            }
                        }
                    }
                }
                let content_len: usize = headers
                    .get("content-length")
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut body).await;
                }

                let (status, resp_body) = match (method.as_str(), target.as_str()) {
                    ("GET", "/.well-known/oauth-authorization-server") => (
                        200,
                        json!({
                            "issuer": base_req,
                            "authorization_endpoint": format!("{}/authorize", base_req),
                            "token_endpoint": format!("{}/token", base_req),
                            "registration_endpoint": format!("{}/register", base_req)
                        })
                        .to_string(),
                    ),
                    ("POST", "/register") => (201, json!({"client_id": "rpc-client-1"}).to_string()),
                    ("POST", "/token") => (
                        200,
                        json!({
                            "access_token": "rpc-access-tok",
                            "refresh_token": "rpc-refresh-tok",
                            "token_type": "Bearer",
                            "expires_in": 3600
                        })
                        .to_string(),
                    ),
                    _ => (404, "{}".to_string()),
                };

                let raw = format!(
                    "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    resp_body.len(),
                    resp_body
                );
                let stream_ref = reader.into_inner();
                let _ = stream_ref.write_all(raw.as_bytes()).await;
                let _ = stream_ref.flush().await;
            });
        }
    });
    base
}

async fn rpc(client: &reqwest::Client, base: &str, token: &str, cmd: &str, args: Value) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "oauth-test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "RPC {} failed with {}: {}",
        cmd,
        resp.status(),
        resp.text().await.unwrap_or_default()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn mcp_oauth_rpc_and_remote_callback_route_roundtrip() {
    let (base, token) = start_test_helix_server().await;
    let provider_base = start_minimal_oauth_provider().await;
    let client = reqwest::Client::new();

    // Create OAuth-enabled HTTP MCP server via RPC
    let created = rpc(
        &client,
        &base,
        &token,
        "create_mcp_server",
        json!({
            "name": "cloudflare-test",
            "transport": "http",
            "config": json!({
                "url": format!("{}/mcp", provider_base),
                "headers": {},
                "oauth": { "enabled": true }
            }).to_string(),
            "enabledByDefault": false
        }),
    )
    .await;
    let server_id = created["id"].as_str().unwrap().to_string();

    // Start OAuth flow pointing redirectUri to helix-server's /api/mcp/oauth/callback route
    let callback_uri = format!("{}/api/mcp/oauth/callback", base);
    let started = rpc(
        &client,
        &base,
        &token,
        "start_mcp_oauth",
        json!({
            "mcpServerId": server_id,
            "redirectUri": callback_uri
        }),
    )
    .await;
    assert_eq!(started["usesLocalLoopback"], json!(false));
    let auth_url = reqwest::Url::parse(started["authorizationUrl"].as_str().unwrap()).unwrap();
    let state = auth_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .unwrap();

    // Simulate browser redirect to unauthenticated /api/mcp/oauth/callback
    let cb_resp = client
        .get(format!(
            "{}/api/mcp/oauth/callback?code=cb-code-99&state={}",
            base, state
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);
    let cb_html = cb_resp.text().await.unwrap();
    assert!(cb_html.contains("Authorization Complete"));

    // Status list & single status should report connected
    let status = rpc(
        &client,
        &base,
        &token,
        "get_mcp_oauth_status",
        json!({ "mcpServerId": server_id }),
    )
    .await;
    assert_eq!(status["status"], json!("connected"));
    assert_eq!(status["hasRefreshToken"], json!(true));

    let statuses = rpc(&client, &base, &token, "list_mcp_oauth_statuses", json!({})).await;
    assert_eq!(statuses.as_array().unwrap().len(), 1);

    // Disconnect via RPC
    rpc(
        &client,
        &base,
        &token,
        "disconnect_mcp_oauth",
        json!({ "mcpServerId": server_id }),
    )
    .await;
    let after = rpc(
        &client,
        &base,
        &token,
        "get_mcp_oauth_status",
        json!({ "mcpServerId": server_id }),
    )
    .await;
    assert_eq!(after["status"], json!("not_connected"));
}
