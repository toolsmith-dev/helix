use futures::StreamExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;

use helix_core::db::init_memory_db;
use helix_server::{build_router, render_qr_svg, render_qr_unicode, ServerState};

async fn start_test_server() -> (String, std::sync::Arc<ServerState>) {
    let db = init_memory_db().await.expect("init memory db");
    let state = ServerState::new(db);
    let router = build_router(state.clone(), None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{}", addr), state)
}

#[tokio::test]
async fn server_health_pair_auth_rpc_and_websocket_events() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Health endpoint is public
    let health: Value = client
        .get(format!("{}/api/health", base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["status"], "ok");

    // 2. Unauthenticated RPC is rejected with 401
    let unauth = client
        .post(format!("{}/api/rpc/list_projects", base_url))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. Pair a device
    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "phone-1",
            "deviceName": "iPhone"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // 4. Token with wrong deviceId is rejected
    let wrong_dev = client
        .post(format!("{}/api/rpc/list_projects", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "other-device")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_dev.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 5. Valid token + deviceId creates & lists projects via RPC
    let created: Value = client
        .post(format!("{}/api/rpc/create_project", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-1")
        .json(&json!({
            "name": "Remote Proj",
            "description": "Linux box",
            "instructions": "Test",
            "workingDir": "/tmp/proj"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["name"], "Remote Proj");
    assert_eq!(created["working_dir"], "/tmp/proj");

    let list: Value = client
        .post(format!("{}/api/rpc/list_projects", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-1")
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);

    // 6. WebSocket /api/events authenticates and receives broadcasted events
    let ws_url = format!(
        "{}/api/events?token={}&deviceId=phone-1",
        base_url.replace("http://", "ws://"),
        token
    );
    let (mut ws_stream, _) = connect_async(&ws_url).await.expect("ws connect");
    state
        .event_sink
        .emit("acp-console", json!({"sessionId": "s1", "text": "hello"}));

    let msg = ws_stream.next().await.unwrap().unwrap();
    let frame: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
    assert_eq!(frame["event"], "acp-console");
    assert_eq!(frame["payload"]["text"], "hello");

    // 7. Device list & revocation
    let devices: Value = client
        .get(format!("{}/api/devices", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let dev_id = devices[0]["id"].as_str().unwrap();

    client
        .delete(format!("{}/api/devices/{}", base_url, dev_id))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-1")
        .send()
        .await
        .unwrap();

    let after_revoke = client
        .post(format!("{}/api/rpc/list_projects", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-1")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(after_revoke.status(), reqwest::StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn server_supports_extended_rpc_commands_and_qr_pairing_url() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "phone-2",
            "deviceName": "Pixel"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // 1. Pairing code endpoint returns pairingUrl & qrSvg
    let code_resp: Value = client
        .post(format!("{}/api/auth/pairing-code", base_url))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "phone-2")
        .json(&json!({ "baseUrl": "https://my-host.ts.net/" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let generated_code = code_resp["code"].as_str().unwrap();
    let pairing_url = code_resp["pairingUrl"].as_str().unwrap();
    let qr_svg = code_resp["qrSvg"].as_str().unwrap();
    assert_eq!(
        pairing_url,
        format!("https://my-host.ts.net/?pair={}", generated_code)
    );
    assert!(qr_svg.contains("<svg"));

    // 2. QR render helpers succeed
    let unicode_qr = render_qr_unicode(pairing_url).expect("unicode qr");
    assert!(!unicode_qr.trim().is_empty());
    let svg_qr = render_qr_svg(pairing_url).expect("svg qr");
    assert!(svg_qr.contains("<svg"));

    // 3. Extended RPC parity checks (memory, MCP, browser, commands)
    let rpc = |cmd: &str, body: Value| {
        client
            .post(format!("{}/api/rpc/{}", base_url, cmd))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "phone-2")
            .json(&body)
            .send()
    };

    let mem_cfg = rpc("get_memory_config", json!({})).await.unwrap();
    assert_eq!(mem_cfg.status(), reqwest::StatusCode::OK);

    let retained = rpc(
        "retain_memory",
        json!({
            "scope": { "scope": "global" },
            "content": "Prefer pnpm over npm",
            "tags": ["tooling"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(retained.status(), reqwest::StatusCode::OK);

    let listed_mem: Value = rpc(
        "list_memories",
        json!({ "scope": { "scope": "global" } }),
    )
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(listed_mem.as_array().unwrap().len(), 1);

    let mcp_created = rpc(
        "create_mcp_server",
        json!({
            "name": "github",
            "transport": "stdio",
            "config": "{\"command\":\"npx\"}",
            "enabledByDefault": true
        }),
    )
    .await
    .unwrap();
    assert_eq!(mcp_created.status(), reqwest::StatusCode::OK);

    let mcp_list: Value = rpc("list_mcp_servers", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mcp_list.as_array().unwrap().len(), 1);

    let browser_cfg = rpc("get_browser_config", json!({})).await.unwrap();
    assert_eq!(browser_cfg.status(), reqwest::StatusCode::OK);

    let qc_policy: Value = rpc("get_quick_chat_permission_policy", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(qc_policy, json!("ask"));

    let qc_updated: Value = rpc(
        "update_quick_chat_permission_policy",
        json!({ "policy": "allow_all" }),
    )
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(qc_updated, json!("allow_all"));

    let shells: Value = rpc("list_available_shells", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!shells.as_array().unwrap().is_empty());

    let term_cfg: Value = rpc("get_terminal_config", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(term_cfg["preferredShell"], json!("auto"));

    let term_updated: Value = rpc(
        "update_terminal_config",
        json!({ "config": { "preferredShell": "cmd" } }),
    )
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(term_updated["preferredShell"], json!("cmd"));

    let browser_state = rpc("browser_get_state", json!({})).await.unwrap();
    assert_eq!(browser_state.status(), reqwest::StatusCode::OK);

    let cmds = rpc(
        "list_session_available_commands",
        json!({ "sessionId": "nonexistent" }),
    )
    .await
    .unwrap();
    assert_eq!(cmds.status(), reqwest::StatusCode::OK);

    // 4. Remote filesystem listing & folder creation RPCs
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let temp_root = std::env::temp_dir().join(format!(
        "helix-rpc-fs-{}-{}",
        std::process::id(),
        unique_suffix
    ));
    std::fs::create_dir_all(&temp_root).unwrap();
    let created_dir: Value = rpc(
        "create_directory",
        json!({
            "parentPath": temp_root.to_string_lossy().to_string(),
            "name": "remote-repo"
        }),
    )
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(created_dir["name"], json!("remote-repo"));
    assert_eq!(created_dir["isDir"], json!(true));

    let listed: Value = rpc(
        "list_filesystem_entries",
        json!({
            "path": temp_root.to_string_lossy().to_string(),
            "includeFiles": false,
            "showHidden": false
        }),
    )
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], json!("remote-repo"));
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[tokio::test]
async fn live_state_and_active_sessions_rpcs_report_running_turns_and_teamwork() {
    let (base_url, state) = start_test_server().await;
    let client = reqwest::Client::new();

    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "dev-live-1",
            "deviceName": "Laptop"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    let rpc = |cmd: &str, args: Value| {
        client
            .post(format!("{}/api/rpc/{}", base_url, cmd))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "dev-live-1")
            .json(&args)
            .send()
    };

    // Initially empty
    let empty_live: Value = rpc("get_session_live_state", json!({ "sessionId": "s-live" }))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_live, Value::Null);

    let empty_active: Value = rpc("list_active_sessions", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_active["promptSessionIds"], json!([]));
    assert_eq!(empty_active["teamworkSessionIds"], json!([]));

    // Seed an active turn entry in AcpSessionManager
    {
        let streaming_text = std::sync::Arc::new(std::sync::Mutex::new(
            "Partial streamed reply".to_string(),
        ));
        let streaming_thought = std::sync::Arc::new(std::sync::Mutex::new(
            "Thinking through steps".to_string(),
        ));
        let tool_calls = std::sync::Arc::new(std::sync::Mutex::new(vec![
            helix_core::service::PersistedToolCall {
                tool_call_id: "tc-1".to_string(),
                title: "Read file".to_string(),
                name: Some("read_file".to_string()),
                status: "running".to_string(),
                kind: Some("read".to_string()),
                command: None,
                output: None,
                pruned: None,
            },
        ]));
        let entry = helix_core::service::ActiveTurnEntry {
            turn_id: 0,
            started_at_ms: 1700000000000,
            streaming_text,
            streaming_thought,
            tool_calls,
            plan: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            subagents: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            compactions: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        state
            .acp_manager
            .active_turns
            .lock()
            .unwrap()
            .insert("s-live".to_string(), entry);
    }
    {
        let (tx, _rx) = tokio::sync::oneshot::channel();
        state.acp_manager.pending_permissions.lock().await.insert(
            "perm-live-1".to_string(),
            helix_core::service::PendingPermission {
                session_id: "s-live".to_string(),
                project_id: None,
                tool_name: "run_command".to_string(),
                event_payload: json!({
                    "requestId": "perm-live-1",
                    "sessionId": "s-live",
                    "title": "Run Get-ChildItem",
                    "toolName": "run_command",
                    "options": [
                        { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
                    ]
                }),
                created_at: chrono::Utc::now(),
                tx,
            },
        );
    }

    let live: Value = rpc("get_session_live_state", json!({ "sessionId": "s-live" }))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(live["sessionId"], json!("s-live"));
    assert_eq!(live["isRunning"], json!(true));
    assert_eq!(live["streamingText"], json!("Partial streamed reply"));
    assert_eq!(live["streamingThought"], json!("Thinking through steps"));
    assert_eq!(live["toolCalls"][0]["toolCallId"], json!("tc-1"));
    assert_eq!(live["pendingPermissions"][0]["requestId"], json!("perm-live-1"));

    let active: Value = rpc("list_active_sessions", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(active["promptSessionIds"], json!(["s-live"]));
    assert_eq!(active["teamworkSessionIds"], json!([]));
    assert_eq!(active["pendingPermissionSessionIds"], json!(["s-live"]));
}

#[tokio::test]
async fn server_multipart_attachment_upload_and_thumbnail_serving() {
    let db = init_memory_db().await.unwrap();
    let state = ServerState::new(db);
    let app = build_router(state.clone(), None);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base = format!("http://{}", addr);
    let http = reqwest::Client::new();

    // Pair a device.
    let code = state.auth.generate_pairing_code().await.code;
    let pair_resp: Value = http
        .post(format!("{}/api/auth/pair", base))
        .json(&json!({
            "code": code,
            "deviceId": "dev-att-1",
            "deviceName": "Test Phone"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();

    // Standard valid 1x1 PNG bytes.
    let png_bytes: Vec<u8> = helix_core::service::decode_base64(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    )
    .unwrap();

    let part = reqwest::multipart::Part::bytes(png_bytes.clone())
        .file_name("tiny.png")
        .mime_str("image/png")
        .unwrap();
    let form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("kind", "image");

    let upload_resp = http
        .post(format!("{}/api/attachments", base))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-att-1")
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(upload_resp.status(), 200);
    let uploaded: Value = upload_resp.json().await.unwrap();
    let att_id = uploaded["id"].as_str().expect("expected attachment id");
    assert_eq!(uploaded["kind"], json!("image"));
    assert_eq!(uploaded["mimeType"], json!("image/png"));
    assert_eq!(uploaded["hasThumbnail"], json!(true));
    assert!(uploaded.get("data").is_none(), "upload response should not echo base64");

    // Fetch thumbnail via query-string auth (used by <img> tags).
    let thumb_resp = http
        .get(format!(
            "{}/api/attachments/{}?variant=thumb&token={}&device_id=dev-att-1",
            base, att_id, token
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(thumb_resp.status(), 200);
    assert_eq!(
        thumb_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    assert_eq!(
        thumb_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("private, max-age=31536000, immutable")
    );
    assert_eq!(
        thumb_resp
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        thumb_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );
    assert!(
        thumb_resp.headers().get("content-disposition").is_none(),
        "safe raster thumbnail should not force Content-Disposition: attachment"
    );
    let thumb_bytes = thumb_resp.bytes().await.unwrap();
    assert!(thumb_bytes.starts_with(&[0xFF, 0xD8]), "expected JPEG magic bytes");

    // Fetch full-resolution original.
    let full_resp = http
        .get(format!("{}/api/attachments/{}?variant=full", base, att_id))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-att-1")
        .send()
        .await
        .unwrap();
    assert_eq!(full_resp.status(), 200);
    assert_eq!(
        full_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        full_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("private, max-age=31536000, immutable")
    );
    assert_eq!(
        full_resp
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        full_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );
    assert!(full_resp.headers().get("content-disposition").is_none());
    assert_eq!(full_resp.bytes().await.unwrap().as_ref(), png_bytes.as_slice());

    // Unauthenticated upload and fetch must be rejected with 401.
    let unauth_form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(b"hello".to_vec()).file_name("hello.txt"),
    );
    let unauth_upload = http
        .post(format!("{}/api/attachments", base))
        .multipart(unauth_form)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_upload.status(), 401);

    let unauth_get = http
        .get(format!("{}/api/attachments/{}", base, att_id))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_get.status(), 401);

    // Nonexistent attachment ID must return 404.
    let missing_resp = http
        .get(format!("{}/api/attachments/nonexistent-att-id", base))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "dev-att-1")
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), 404);

    // SVG and HTML attachments must be forced to Content-Disposition: attachment + sandboxed CSP.
    for (filename, mime, body) in [
        (
            "xss.svg",
            "image/svg+xml",
            b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>".as_slice(),
        ),
        (
            "page.html",
            "text/html",
            b"<html><body><script>alert(1)</script></body></html>".as_slice(),
        ),
    ] {
        let part = reqwest::multipart::Part::bytes(body.to_vec())
            .file_name(filename)
            .mime_str(mime)
            .unwrap();
        let form = reqwest::multipart::Form::new()
            .part("file", part)
            .text("mimeType", mime);
        let up = http
            .post(format!("{}/api/attachments", base))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "dev-att-1")
            .multipart(form)
            .send()
            .await
            .unwrap();
        assert_eq!(up.status(), 200);
        let meta: Value = up.json().await.unwrap();
        let id = meta["id"].as_str().unwrap();

        let fetched = http
            .get(format!("{}/api/attachments/{}?variant=full", base, id))
            .header("Authorization", format!("Bearer {}", token))
            .header("X-Helix-Device-Id", "dev-att-1")
            .send()
            .await
            .unwrap();
        assert_eq!(fetched.status(), 200);
        assert_eq!(
            fetched
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("private, max-age=31536000, immutable")
        );
        assert_eq!(
            fetched
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            fetched
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok()),
            Some("default-src 'none'; sandbox")
        );
        let disp = fetched
            .headers()
            .get("content-disposition")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            disp.starts_with("attachment"),
            "expected Content-Disposition: attachment for {}, got '{}'",
            mime,
            disp
        );
    }
}
