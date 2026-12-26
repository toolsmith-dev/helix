use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::mcp_oauth::{
    compute_pkce_s256_challenge, generate_pkce_pair, parse_callback_input,
    parse_www_authenticate_bearer, validate_oauth_url, McpOAuthManager,
};
use helix_core::mcp_oauth_proxy::{extract_jsonrpc_from_sse, McpOAuthProxyServer};
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::create_mcp_server;

#[test]
fn pkce_challenge_and_callback_parsing_validation() {
    let (verifier, challenge) = generate_pkce_pair();
    assert!(verifier.len() >= 43);
    assert_eq!(challenge, compute_pkce_s256_challenge(&verifier));

    // Valid callback URL
    let code = parse_callback_input(
        "http://127.0.0.1:4567/callback?code=abc123&state=expected-state",
        "expected-state",
    )
    .unwrap();
    assert_eq!(code, "abc123");

    // State mismatch rejected
    let err = parse_callback_input(
        "http://127.0.0.1:4567/callback?code=abc123&state=wrong",
        "expected-state",
    )
    .unwrap_err();
    assert!(err.contains("mismatch"));

    // Provider error surfaced
    let err = parse_callback_input(
        "http://127.0.0.1:4567/callback?error=access_denied&error_description=User%20cancelled",
        "expected-state",
    )
    .unwrap_err();
    assert!(err.contains("access_denied"));

    // Raw code fallback works
    assert_eq!(
        parse_callback_input("raw-auth-code", "expected-state").unwrap(),
        "raw-auth-code"
    );

    // URL validation: https and loopback http allowed; remote http rejected
    assert!(validate_oauth_url("https://mcp.cloudflare.com/mcp", "MCP").is_ok());
    assert!(validate_oauth_url("http://127.0.0.1:8080/mcp", "MCP").is_ok());
    assert!(validate_oauth_url("http://localhost:8080/mcp", "MCP").is_ok());
    assert!(validate_oauth_url("http://example.com/mcp", "MCP").is_err());

    // WWW-Authenticate parsing
    let (rm, sc) = parse_www_authenticate_bearer(
        r#"Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="read write""#,
    );
    assert_eq!(
        rm.as_deref(),
        Some("https://mcp.example.com/.well-known/oauth-protected-resource")
    );
    assert_eq!(sc.as_deref(), Some("read write"));
}

#[test]
fn sse_jsonrpc_extraction() {
    let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":42,\"result\":{\"ok\":true}}\n\ndata: [DONE]\n\n";
    let id = json!(42);
    let extracted = extract_jsonrpc_from_sse(sse, Some(&id)).expect("should extract matching id");
    let parsed: Value = serde_json::from_str(&extracted).unwrap();
    assert_eq!(parsed["id"], json!(42));
    assert_eq!(parsed["result"]["ok"], json!(true));
}

struct MockOAuthState {
    expected_token: Mutex<String>,
    refresh_count: AtomicUsize,
    seen_session_ids: Mutex<Vec<Option<String>>>,
    registered_clients: Mutex<Vec<String>>,
    return_sse: Mutex<bool>,
}

async fn start_mock_oauth_mcp_server() -> (String, Arc<MockOAuthState>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{}", port);
    let state = Arc::new(MockOAuthState {
        expected_token: Mutex::new("tok-v1".to_string()),
        refresh_count: AtomicUsize::new(0),
        seen_session_ids: Mutex::new(Vec::new()),
        registered_clients: Mutex::new(Vec::new()),
        return_sse: Mutex::new(false),
    });

    let base_bg = base.clone();
    let state_bg = Arc::clone(&state);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let base_req = base_bg.clone();
            let st = Arc::clone(&state_bg);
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
                let body_str = String::from_utf8_lossy(&body).to_string();

                let (status, reason, extra_headers, resp_body) = match (method.as_str(), target.as_str()) {
                    ("GET", "/.well-known/oauth-protected-resource") => (
                        200,
                        "OK",
                        vec![("Content-Type", "application/json".to_string())],
                        json!({
                            "resource": format!("{}/mcp", base_req),
                            "authorization_servers": [base_req]
                        })
                        .to_string(),
                    ),
                    ("GET", "/.well-known/oauth-authorization-server") => (
                        200,
                        "OK",
                        vec![("Content-Type", "application/json".to_string())],
                        json!({
                            "issuer": base_req,
                            "authorization_endpoint": format!("{}/authorize", base_req),
                            "token_endpoint": format!("{}/token", base_req),
                            "registration_endpoint": format!("{}/register", base_req)
                        })
                        .to_string(),
                    ),
                    ("POST", "/register") => {
                        st.registered_clients.lock().unwrap().push(body_str.clone());
                        (
                            201,
                            "Created",
                            vec![("Content-Type", "application/json".to_string())],
                            json!({
                                "client_id": "dcr-client-123"
                            })
                            .to_string(),
                        )
                    }
                    ("POST", "/token") => {
                        let params: HashMap<String, String> =
                            url::form_urlencoded::parse(body_str.as_bytes())
                                .into_owned()
                                .collect();
                        let grant = params.get("grant_type").map(String::as_str).unwrap_or("");
                        if grant == "authorization_code" {
                            (
                                200,
                                "OK",
                                vec![("Content-Type", "application/json".to_string())],
                                json!({
                                    "access_token": "tok-v1",
                                    "refresh_token": "rt-v1",
                                    "token_type": "Bearer",
                                    "expires_in": 3600,
                                    "scope": "mcp:tools"
                                })
                                .to_string(),
                            )
                        } else if grant == "refresh_token"
                            && params.get("refresh_token").map(String::as_str) == Some("rt-v1")
                        {
                            st.refresh_count.fetch_add(1, Ordering::SeqCst);
                            (
                                200,
                                "OK",
                                vec![("Content-Type", "application/json".to_string())],
                                json!({
                                    "access_token": "tok-v2",
                                    "refresh_token": "rt-v2",
                                    "token_type": "Bearer",
                                    "expires_in": 3600
                                })
                                .to_string(),
                            )
                        } else {
                            (
                                400,
                                "Bad Request",
                                vec![("Content-Type", "application/json".to_string())],
                                json!({"error": "invalid_grant"}).to_string(),
                            )
                        }
                    }
                    ("POST", "/mcp") => {
                        let expected = format!("Bearer {}", st.expected_token.lock().unwrap());
                        if headers.get("authorization").map(String::as_str) != Some(expected.as_str()) {
                            (
                                401,
                                "Unauthorized",
                                vec![
                                    ("Content-Type", "application/json".to_string()),
                                    (
                                        "WWW-Authenticate",
                                        format!(
                                            r#"Bearer resource_metadata="{}/.well-known/oauth-protected-resource""#,
                                            base_req
                                        ),
                                    ),
                                ],
                                json!({"error": "unauthorized"}).to_string(),
                            )
                        } else {
                            st.seen_session_ids
                                .lock()
                                .unwrap()
                                .push(headers.get("mcp-session-id").cloned());
                            let req_json: Value =
                                serde_json::from_str(&body_str).unwrap_or(Value::Null);
                            let id = req_json.get("id").cloned().unwrap_or(json!(1));
                            let use_sse = *st.return_sse.lock().unwrap();
                            if use_sse {
                                let sse = format!(
                                    "event: message\ndata: {}\n\n",
                                    json!({"jsonrpc": "2.0", "id": id, "result": {"transport": "sse"}})
                                );
                                (
                                    200,
                                    "OK",
                                    vec![
                                        ("Content-Type", "text/event-stream".to_string()),
                                        ("Mcp-Session-Id", "sess-xyz".to_string()),
                                    ],
                                    sse,
                                )
                            } else {
                                (
                                    200,
                                    "OK",
                                    vec![
                                        ("Content-Type", "application/json".to_string()),
                                        ("Mcp-Session-Id", "sess-xyz".to_string()),
                                    ],
                                    json!({"jsonrpc": "2.0", "id": id, "result": {"ok": true}})
                                        .to_string(),
                                )
                            }
                        }
                    }
                    _ => (
                        404,
                        "Not Found",
                        vec![("Content-Type", "text/plain".to_string())],
                        "not found".to_string(),
                    ),
                };

                let mut raw = format!("HTTP/1.1 {} {}\r\n", status, reason);
                for (k, v) in extra_headers {
                    raw.push_str(&format!("{}: {}\r\n", k, v));
                }
                raw.push_str(&format!(
                    "Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                ));
                let stream_ref = reader.into_inner();
                let _ = stream_ref.write_all(raw.as_bytes()).await;
                let _ = stream_ref.flush().await;
            });
        }
    });

    (base, state)
}

#[tokio::test]
async fn oauth_discovery_dcr_loopback_refresh_and_proxy_end_to_end() {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [11u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let oauth_mgr = Arc::new(McpOAuthManager::new());

    let (mock_base, mock_state) = start_mock_oauth_mcp_server().await;
    let cfg = json!({
        "url": format!("{}/mcp", mock_base),
        "headers": {},
        "oauth": { "enabled": true }
    })
    .to_string();

    let srv = create_mcp_server(&db, "mock-oauth".to_string(), "http".to_string(), cfg, false)
        .await
        .unwrap();

    // Initially not connected
    let initial = oauth_mgr.get_status(&db, &srv.id).await.unwrap();
    assert_eq!(initial.status, "not_connected");

    // Start interactive flow (uses local loopback listener + DCR)
    let started = oauth_mgr
        .start_flow(db.clone(), Arc::clone(&store), &srv, None, None)
        .await
        .expect("start_flow should succeed");
    assert!(started.uses_local_loopback);
    assert!(started.redirect_uri.starts_with("http://127.0.0.1:"));
    assert_eq!(mock_state.registered_clients.lock().unwrap().len(), 1);

    // Extract state from authorization_url and simulate browser hitting loopback callback
    let parsed_auth = url::Url::parse(&started.authorization_url).unwrap();
    let state_param = parsed_auth
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .expect("state query param");
    let cb_url = format!("{}?code=auth-code-1&state={}", started.redirect_uri, state_param);

    let client = reqwest::Client::new();
    let cb_resp = client.get(&cb_url).send().await.unwrap();
    assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);

    // Status should now be connected with refresh token
    let connected = oauth_mgr.get_status(&db, &srv.id).await.unwrap();
    assert_eq!(connected.status, "connected");
    assert!(connected.has_refresh_token);
    assert_eq!(connected.scope.as_deref(), Some("mcp:tools"));

    // Verify access token is stored encrypted, not plaintext
    let (raw_enc,): (Vec<u8>,) = sqlx::query_as(
        "SELECT access_token_enc FROM mcp_oauth_credentials WHERE mcp_server_id = ?",
    )
    .bind(&srv.id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_ne!(raw_enc, b"tok-v1");

    // Start local OAuth proxy and send MCP JSON-RPC calls
    let proxy = McpOAuthProxyServer::start(db.clone(), Arc::clone(&store), Arc::clone(&oauth_mgr))
        .await
        .expect("start proxy");
    let proxy_url = proxy.url_for(&srv.id);

    // Call 1: initialize -> receives tok-v1, captures Mcp-Session-Id
    let resp1: Value = client
        .post(&proxy_url)
        .header("Authorization", format!("Bearer {}", proxy.bearer_token()))
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp1["result"]["ok"], json!(true));

    // Call 2: tools/list -> forwards cached Mcp-Session-Id and unwraps SSE response
    *mock_state.return_sse.lock().unwrap() = true;
    let resp2: Value = client
        .post(&proxy_url)
        .header("Authorization", format!("Bearer {}", proxy.bearer_token()))
        .json(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp2["result"]["transport"], json!("sse"));
    assert_eq!(
        mock_state.seen_session_ids.lock().unwrap().get(1),
        Some(&Some("sess-xyz".to_string()))
    );

    // Call 3: upstream invalidates tok-v1 and requires tok-v2 -> proxy gets 401, refreshes, retries!
    *mock_state.return_sse.lock().unwrap() = false;
    *mock_state.expected_token.lock().unwrap() = "tok-v2".to_string();
    let resp3: Value = client
        .post(&proxy_url)
        .header("Authorization", format!("Bearer {}", proxy.bearer_token()))
        .json(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp3["result"]["ok"], json!(true));
    assert_eq!(mock_state.refresh_count.load(Ordering::SeqCst), 1);

    // Disconnect clears credentials
    oauth_mgr.disconnect(&db, &srv.id, None).await.unwrap();
    let after_disc = oauth_mgr.get_status(&db, &srv.id).await.unwrap();
    assert_eq!(after_disc.status, "not_connected");
}
