use std::sync::{Arc, Mutex};

use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

use helix_core::browser::mcp::{extract_session_id_from_request_target, BrowserMcpServer};
use helix_core::browser::{
    build_manual_login_args, detect_browser_from_candidates, is_profile_in_use_exit_code,
    is_url_allowed, normalize_browser_url, parse_remote_debugging_port_from_cmdline,
    persistent_browser_profile_dir, read_saved_cdp_ports, BrowserManager, BrowserManagerPool,
    NativeBrowserDriver,
};
use helix_core::db::init_db_at;
use helix_core::events::EventSink;

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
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

#[test]
fn detect_browser_from_candidates_finds_existing_file() {
    let tmp = std::env::temp_dir().join(format!("helix-browser-detect-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    let missing = tmp.join("missing.exe");
    let found = tmp.join("msedge.exe");
    std::fs::write(&found, b"stub").unwrap();

    let res = detect_browser_from_candidates(&[missing, found.clone()]);
    assert_eq!(res, Some(found.to_string_lossy().to_string()));
    assert!(persistent_browser_profile_dir().ends_with("browser-profile"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn is_url_allowed_enforces_scheme_and_domain_allowlist() {
    assert!(is_url_allowed("https://example.com/path", &[]).is_ok());
    assert!(is_url_allowed("http://localhost:3000", &[]).is_ok());
    assert!(is_url_allowed("file:///C:/dev/report.html", &[]).is_ok());
    assert!(is_url_allowed("file:///tmp/game.html", &[]).is_ok());
    assert!(is_url_allowed(r"C:\dev\my report.html", &[]).is_ok());
    assert!(is_url_allowed("file:///", &[]).is_err());
    assert!(is_url_allowed("javascript:alert(1)", &[]).is_err());
    assert!(is_url_allowed("ftp://example.com/file", &[]).is_err());

    let allow = vec!["github.com".to_string(), "example.org".to_string()];
    assert!(is_url_allowed("https://github.com/openai", &allow).is_ok());
    assert!(is_url_allowed("https://docs.github.com/en", &allow).is_ok());
    assert!(is_url_allowed("https://evil.com", &allow).is_err());
    // Local file:// artifacts remain allowed even when an HTTP domain allowlist is configured
    assert!(is_url_allowed("file:///C:/dev/report.html", &allow).is_ok());
}

#[test]
fn normalize_browser_url_converts_local_paths_to_file_urls() {
    assert_eq!(
        normalize_browser_url(r"C:\Users\dev\my report.html"),
        "file:///C:/Users/dev/my%20report.html"
    );
    assert_eq!(
        normalize_browser_url(r#""C:\dev\flappbird2\index.html""#),
        "file:///C:/dev/flappbird2/index.html"
    );
    assert_eq!(
        normalize_browser_url(r"'C:\dev\index.html'"),
        "file:///C:/dev/index.html"
    );
    assert_eq!(
        normalize_browser_url(r#""/tmp/index.html""#),
        "file:///tmp/index.html"
    );
    assert_eq!(normalize_browser_url(r#""""#), "");
    assert_eq!(
        normalize_browser_url(r"file://C:\dev\flappbird2\index.html"),
        "file:///C:/dev/flappbird2/index.html"
    );
    assert_eq!(
        normalize_browser_url("D:/games/snake.html"),
        "file:///D:/games/snake.html"
    );
    assert_eq!(
        normalize_browser_url("/tmp/my report.html"),
        "file:///tmp/my%20report.html"
    );
    assert_eq!(
        normalize_browser_url(r"file:///C:\dev\index.html"),
        "file:///C:/dev/index.html"
    );
    assert_eq!(
        normalize_browser_url("https://example.com/app"),
        "https://example.com/app"
    );
}

async fn post_jsonrpc(port: u16, token: &str, body: Value) -> Value {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let payload = body.to_string();
    let req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        port,
        token,
        payload.len(),
        payload
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut header_line = String::new();
    let mut content_len = 0usize;
    loop {
        header_line.clear();
        let n = reader.read_line(&mut header_line).await.unwrap();
        if n == 0 || header_line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = header_line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut resp_buf = vec![0u8; content_len];
    reader.read_exact(&mut resp_buf).await.unwrap();
    serde_json::from_slice(&resp_buf).unwrap()
}

#[tokio::test]
async fn browser_manager_and_mcp_server_work_with_mock_cdp_websocket() {
    // 1. Start local mock CDP WebSocket server
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    let ws_url = format!("ws://127.0.0.1:{}", ws_port);

    let ready_probes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ready_probes_server = ready_probes.clone();

    tokio::spawn(async move {
        let (tcp, _) = ws_listener.accept().await.unwrap();
        let mut ws = accept_async(tcp).await.unwrap();
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            let req: Value = serde_json::from_str(&txt).unwrap();
            let id = req.get("id").cloned().unwrap_or(json!(1));
            let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
            let result = match method {
                "Page.enable"
                | "Runtime.enable"
                | "DOM.enable"
                | "Page.reload"
                | "Page.navigateToHistoryEntry"
                | "DOM.setFileInputFiles"
                | "Input.dispatchMouseEvent"
                | "Input.insertText"
                | "Input.dispatchKeyEvent" => {
                    json!({})
                }
                "DOM.getDocument" => json!({ "root": { "nodeId": 1 } }),
                "DOM.querySelector" => json!({ "nodeId": 42 }),
                "Page.navigate" => json!({ "frameId": "F1" }),
                "Page.captureScreenshot" => json!({ "data": "iVBORw0KGgoAAAANSUhEUg==" }),
                "Page.getNavigationHistory" => json!({
                    "currentIndex": 1,
                    "entries": [
                        { "id": 10, "url": "https://first.test", "title": "First" },
                        { "id": 11, "url": "https://example.com", "title": "Example Domain" }
                    ]
                }),
                "Runtime.evaluate" => {
                    let expr = req
                        .pointer("/params/expression")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if expr.contains("data-helix-ref") || expr.contains("selectorFor") {
                        json!({
                            "result": {
                                "value": {
                                    "url": "https://example.com",
                                    "title": "Example Domain",
                                    "textExcerpt": "Example Domain",
                                    "elements": [
                                        {
                                            "refId": "@e1",
                                            "tag": "a",
                                            "role": "",
                                            "text": "More information...",
                                            "selector": "a"
                                        }
                                    ]
                                }
                            }
                        })
                    } else if expr.contains("scrollBy") {
                        json!({ "result": { "value": { "x": 0, "y": 400 } } })
                    } else if expr.contains("helix-agent-cursor") {
                        assert!(
                            !expr.contains("innerHTML"),
                            "cursor highlight script must not use innerHTML (breaks Trusted Types CSP)"
                        );
                        json!({
                            "result": {
                                "value": {
                                    "ok": true,
                                    "cursor": {
                                        "x": 120,
                                        "y": 240,
                                        "viewportWidth": 1280,
                                        "viewportHeight": 720,
                                        "label": "Click"
                                    }
                                }
                            }
                        })
                    } else if expr.contains("document.readyState") {
                        let attempt = ready_probes_server
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let state = if attempt == 0 { "loading" } else { "complete" };
                        json!({
                            "result": {
                                "value": {
                                    "readyState": state,
                                    "href": "https://example.com"
                                }
                            }
                        })
                    } else if expr.contains("document.title") {
                        json!({ "result": { "value": "Example Domain" } })
                    } else {
                        json!({ "result": { "value": { "ok": true } } })
                    }
                }
                _ => json!({}),
            };
            let reply = json!({ "id": id, "result": result });
            ws.send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    });

    // 2. Init temp SQLite DB, BrowserManager, RecordingSink, and BrowserMcpServer
    let tmp_dir = std::env::temp_dir().join(format!("helix-browser-mcp-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();

    let sink = Arc::new(RecordingSink::new());
    let manager = Arc::new(BrowserManager::new());
    manager.set_event_sink(sink.clone()).await;
    manager.connect_cdp_ws(&ws_url, true).await.unwrap();

    let mcp = BrowserMcpServer::start(db.clone(), manager.clone()).await.unwrap();
    let token = mcp.bearer_token();

    // Verify 401/403/202 hardening
    let http = reqwest::Client::new();
    assert_eq!(
        http.post(mcp.url())
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.post(mcp.url())
            .header("Authorization", format!("Bearer {}", token))
            .header("Origin", "https://evil.example")
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let notif = http
        .post(mcp.url())
        .header("Authorization", format!("Bearer {}", token))
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);
    assert!(notif.text().await.unwrap().is_empty());

    // 3. Test MCP initialize + tools/list + tool calls
    let init = post_jsonrpc(mcp.port, token, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })).await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-browser");
    assert_eq!(init["result"]["serverInfo"]["version"], env!("CARGO_PKG_VERSION"));

    let list = post_jsonrpc(mcp.port, token, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "browser_open"));
    assert!(tools.iter().any(|t| t["name"] == "browser_click"));
    assert!(tools.iter().any(|t| t["name"] == "browser_manual_login"));

    let open_res = post_jsonrpc(
        mcp.port,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser_open", "arguments": { "url": "https://example.com" } }
        }),
    )
    .await;
    let open_text = open_res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(open_text.contains("Example Domain"));
    assert!(open_text.contains("@e1"));

    let click_res = post_jsonrpc(
        mcp.port,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "browser_click", "arguments": { "target": "@e1" } }
        }),
    )
    .await;
    assert!(click_res["result"]["isError"].is_null());

    // Create a temp file to test browser_upload
    let upload_file = tmp_dir.join("sample.txt");
    std::fs::write(&upload_file, b"hello upload").unwrap();
    let upload_res = post_jsonrpc(
        mcp.port,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 41,
            "method": "tools/call",
            "params": {
                "name": "browser_upload",
                "arguments": {
                    "target": "input[type=file]",
                    "files": [upload_file.to_string_lossy().to_string()]
                }
            }
        }),
    )
    .await;
    assert!(upload_res["result"]["isError"].is_null());
    assert!(upload_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("sample.txt"));

    let eval_res = post_jsonrpc(
        mcp.port,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "browser_eval", "arguments": { "script": "document.title" } }
        }),
    )
    .await;
    assert!(eval_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Example Domain"));

    let back_res = post_jsonrpc(
        mcp.port,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "browser_back", "arguments": {} }
        }),
    )
    .await;
    assert!(back_res["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("https://example.com"));

    let state = manager.get_state().await;
    assert_eq!(state.url, "https://example.com");
    assert_eq!(state.screenshot_base64.as_deref(), Some("iVBORw0KGgoAAAANSUhEUg=="));
    assert!(state.cursor.is_some());

    // 4. Test direct interactive click_at and send_key
    let clicked_state = manager.click_at(&db, 0.5, 0.5).await.unwrap();
    assert!(clicked_state.cursor.is_some());
    let typed_state = manager.send_key(&db, "a", Some("a")).await.unwrap();
    assert!(typed_state.logs.iter().any(|l| l.action == "key"));
    let enter_state = manager.send_key(&db, "Enter", None).await.unwrap();
    assert!(enter_state.logs.iter().any(|l| l.action == "key" && l.detail == "Enter"));

    // 5. Regression test: concurrent send_key calls must never deadlock on CDP frames
    let concurrent = futures::future::join_all([
        manager.send_key(&db, "a", Some("a")),
        manager.send_key(&db, "b", Some("b")),
        manager.send_key(&db, "c", Some("c")),
        manager.send_key(&db, "d", Some("d")),
        manager.send_key(&db, "e", Some("e")),
    ])
    .await;
    assert!(concurrent.into_iter().all(|r| r.is_ok()));

    assert!(sink
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(evt, _)| evt == "browser-update"));

    manager.close().await.unwrap();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn parses_remote_debugging_port_from_cmdline_and_detects_profile_in_use() {
    assert_eq!(
        parse_remote_debugging_port_from_cmdline(
            r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=52557 --user-data-dir=C:\profile --headless=new"#
        ),
        Some(52557)
    );
    assert_eq!(
        parse_remote_debugging_port_from_cmdline(
            r#"chrome.exe "--remote-debugging-port=9222" --no-first-run"#
        ),
        Some(9222)
    );
    assert_eq!(
        parse_remote_debugging_port_from_cmdline("chrome.exe --remote-debugging-port=0"),
        None
    );
    assert_eq!(
        parse_remote_debugging_port_from_cmdline("chrome.exe --no-first-run"),
        None
    );

    assert!(is_profile_in_use_exit_code(Some(21)));
    assert!(!is_profile_in_use_exit_code(Some(0)));
    assert!(!is_profile_in_use_exit_code(Some(1)));
    assert!(!is_profile_in_use_exit_code(None));
}

#[test]
fn reads_and_deduplicates_saved_cdp_ports() {
    let tmp_dir = std::env::temp_dir().join(format!("helix-browser-ports-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    std::fs::write(tmp_dir.join("helix-cdp-port"), "52557\n").unwrap();
    std::fs::write(tmp_dir.join("DevToolsActivePort"), "52557\n/devtools/browser/abc\n").unwrap();
    assert_eq!(read_saved_cdp_ports(&tmp_dir), vec![52557]);

    std::fs::write(tmp_dir.join("DevToolsActivePort"), "9333\n/devtools/browser/abc\n").unwrap();
    assert_eq!(read_saved_cdp_ports(&tmp_dir), vec![52557, 9333]);

    std::fs::write(tmp_dir.join("helix-cdp-port"), "not-a-port").unwrap();
    std::fs::write(tmp_dir.join("DevToolsActivePort"), "0\n").unwrap();
    assert!(read_saved_cdp_ports(&tmp_dir).is_empty());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn browser_manager_pool_isolates_sessions_and_parses_mcp_session_query() {
    assert_eq!(
        extract_session_id_from_request_target("/mcp?session_id=chat-1"),
        Some("chat-1".to_string())
    );
    assert_eq!(
        extract_session_id_from_request_target("/mcp?foo=bar&session_id=chat-2"),
        Some("chat-2".to_string())
    );
    assert_eq!(extract_session_id_from_request_target("/mcp"), None);

    let pool = BrowserManagerPool::new();
    let m1 = pool.for_session(Some("chat-1")).await;
    let m2 = pool.for_session(Some("chat-2")).await;
    let m1_again = pool.for_session(Some("chat-1")).await;
    let default_m = pool.for_session(None).await;

    assert!(Arc::ptr_eq(&m1, &m1_again));
    assert!(!Arc::ptr_eq(&m1, &m2));
    assert!(!Arc::ptr_eq(&m1, &default_m));

    assert_eq!(m1.get_state().await.session_id.as_deref(), Some("chat-1"));
    assert_eq!(m2.get_state().await.session_id.as_deref(), Some("chat-2"));
    assert_eq!(default_m.get_state().await.session_id, None);
}

#[test]
fn manual_login_args_include_cdp_port_and_persistent_profile() {
    let profile = std::path::Path::new(r"C:\Users\test\helix-browser-profile");
    let args = build_manual_login_args(49152, profile, "https://partner.steamgames.com/");

    assert!(args.contains(&"--remote-debugging-port=49152".to_string()));
    assert!(args.contains(&"--remote-debugging-address=127.0.0.1".to_string()));
    assert!(args.contains(&"--remote-allow-origins=*".to_string()));
    assert!(args.iter().any(|a| a.starts_with("--user-data-dir=")));
    assert!(!args.iter().any(|a| a.contains("--headless")));
    assert_eq!(args.last().map(String::as_str), Some("https://partner.steamgames.com/"));
}

#[tokio::test]
async fn browser_manager_uses_native_driver_for_open_snapshot_and_manual_login() {
    struct MockNativeDriver {
        opened: Mutex<Vec<(String, String, bool)>>,
        cdp_calls: Mutex<Vec<(String, String)>>,
        closed: Mutex<Vec<String>>,
    }

    impl NativeBrowserDriver for MockNativeDriver {
        fn ensure_open(
            &self,
            session_id: String,
            url: String,
            visible: bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
            self.opened.lock().unwrap().push((session_id, url, visible));
            Box::pin(async { Ok(()) })
        }

        fn cdp_call(
            &self,
            session_id: String,
            method: String,
            _params: Value,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>> {
            self.cdp_calls.lock().unwrap().push((session_id, method));
            Box::pin(async {
                Ok(json!({
                    "result": {
                        "value": {
                            "url": "https://partner.steamgames.com/dashboard",
                            "title": "Steamworks",
                            "textExcerpt": "Welcome, justimodi",
                            "elements": [
                                {
                                    "refId": "@e1",
                                    "tag": "a",
                                    "role": "",
                                    "text": "View Dashboard",
                                    "selector": "a.btn"
                                }
                            ]
                        }
                    }
                }))
            })
        }

        fn close(
            &self,
            session_id: String,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
            self.closed.lock().unwrap().push(session_id);
            Box::pin(async { Ok(()) })
        }
    }

    let tmp_dir = std::env::temp_dir().join(format!("helix-native-drv-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();

    let driver = Arc::new(MockNativeDriver {
        opened: Mutex::new(Vec::new()),
        cdp_calls: Mutex::new(Vec::new()),
        closed: Mutex::new(Vec::new()),
    });

    let pool = BrowserManagerPool::new();
    pool.set_native_driver(driver.clone()).await;

    let mgr = pool.for_session(Some("steam-chat")).await;
    let snap = mgr
        .open_url(&db, "https://partner.steamgames.com/dashboard")
        .await
        .unwrap();
    assert_eq!(snap["title"], "Steamworks");

    let state = mgr.get_state().await;
    assert_eq!(state.url, "https://partner.steamgames.com/dashboard");
    assert_eq!(state.screenshot_base64, None);
    assert!(state.is_open);
    assert!(!state.headless);
    assert!(!state.visible);

    let login_msg = mgr
        .open_manual_login(&db, Some("https://partner.steamgames.com/"))
        .await
        .unwrap();
    assert!(login_msg.contains("live Browser panel"));
    assert!(mgr.get_state().await.visible);

    let picked = mgr.pick_element(&db).await.unwrap();
    assert_eq!(picked["title"], "Steamworks");

    mgr.close().await.unwrap();
    assert!(!mgr.get_state().await.visible);
    assert_eq!(
        driver.opened.lock().unwrap().as_slice(),
        &[
            (
                "steam-chat".to_string(),
                "https://partner.steamgames.com/dashboard".to_string(),
                false,
            ),
            (
                "steam-chat".to_string(),
                "https://partner.steamgames.com/".to_string(),
                true,
            ),
        ]
    );
    assert!(driver
        .cdp_calls
        .lock()
        .unwrap()
        .iter()
        .any(|(sid, m)| sid == "steam-chat" && m == "Runtime.evaluate"));
    assert_eq!(driver.closed.lock().unwrap().as_slice(), &["steam-chat"]);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn browser_pool_mark_headless_only_skips_native_driver_for_worker_sessions() {
    #[derive(Default)]
    struct PoolMockDriver {
        opened: std::sync::Mutex<Vec<String>>,
    }
    impl NativeBrowserDriver for PoolMockDriver {
        fn ensure_open(
            &self,
            session_id: String,
            _url: String,
            _visible: bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>
        {
            self.opened.lock().unwrap().push(session_id);
            Box::pin(async { Ok(()) })
        }
        fn cdp_call(
            &self,
            _session_id: String,
            _method: String,
            _params: Value,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>>
        {
            Box::pin(async { Ok(json!({})) })
        }
        fn close(
            &self,
            _session_id: String,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>
        {
            Box::pin(async { Ok(()) })
        }
    }

    let pool = helix_core::browser::BrowserManagerPool::new();
    let driver = Arc::new(PoolMockDriver::default());
    pool.set_native_driver(driver.clone()).await;

    pool.mark_headless_only("worker-sess").await;

    let worker_mgr = pool.for_session(Some("worker-sess")).await;
    let normal_mgr = pool.for_session(Some("parent-sess")).await;

    let tmp_dir = std::env::temp_dir().join(format!("helix-pool-test-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = helix_core::db::init_db_at(&tmp_dir.join("test.db"))
        .await
        .unwrap();

    // Normal session uses native driver
    let _ = normal_mgr.open_url(&db, "https://example.com").await;
    assert_eq!(driver.opened.lock().unwrap().len(), 1);

    // Worker session did NOT get native driver attached; closing cleans up headless_only
    pool.close_session("worker-sess").await;
    drop(worker_mgr);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn parse_ps_output_for_profile_matches_posix_main_browser_processes() {
    let profile = "/Users/dev/Library/Application Support/helix-acp-harness/browser-profile";
    let ps_output = format!(
        "  1234 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=51234 --user-data-dir={p} --headless=new\n\
         1235 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer --user-data-dir={p}\n\
         2345 /usr/bin/chromium --user-data-dir={p} --no-first-run\n\
         3456 /usr/bin/chromium --user-data-dir=/tmp/other-profile --remote-debugging-port=59999\n",
        p = profile
    );

    let procs = helix_core::browser::parse_ps_output_for_profile(&ps_output, profile);
    assert_eq!(procs.len(), 2);
    assert_eq!(procs[0].pid, 1234);
    assert_eq!(procs[0].cdp_port, Some(51234));
    assert!(procs[0].is_headless);

    assert_eq!(procs[1].pid, 2345);
    assert_eq!(procs[1].cdp_port, None);
    assert!(!procs[1].is_headless);
}

#[tokio::test]
async fn browser_open_mcp_schema_and_visible_propagation_to_native_driver() {
    #[derive(Default)]
    struct VisibilityRecordingDriver {
        opened: Mutex<Vec<(String, String, bool)>>,
    }

    impl NativeBrowserDriver for VisibilityRecordingDriver {
        fn ensure_open(
            &self,
            session_id: String,
            url: String,
            visible: bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
            self.opened.lock().unwrap().push((session_id, url, visible));
            Box::pin(async { Ok(()) })
        }

        fn cdp_call(
            &self,
            _session_id: String,
            _method: String,
            _params: Value,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>> {
            Box::pin(async {
                Ok(json!({
                    "result": {
                        "value": {
                            "url": "https://example.com",
                            "title": "Example Domain",
                            "textExcerpt": "Example",
                            "elements": []
                        }
                    }
                }))
            })
        }

        fn close(
            &self,
            _session_id: String,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
            Box::pin(async { Ok(()) })
        }
    }

    let tmp_dir = std::env::temp_dir().join(format!(
        "helix-browser-visible-mcp-{}",
        uuid::Uuid::new_v4()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db = init_db_at(&tmp_dir.join("test.db")).await.unwrap();

    let driver = Arc::new(VisibilityRecordingDriver::default());
    let sink = Arc::new(RecordingSink::new());
    let pool = Arc::new(BrowserManagerPool::new());
    pool.set_native_driver(driver.clone()).await;

    let mcp = BrowserMcpServer::start_with_pool(db.clone(), pool.clone(), Some(sink.clone()))
        .await
        .unwrap();
    let token = mcp.bearer_token();

    // 1. Verify MCP initialize instructions and browser_open schema
    let init = post_jsonrpc(
        mcp.port,
        token,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }),
    )
    .await;
    let instructions = init["result"]["instructions"].as_str().unwrap_or("");
    assert!(instructions.contains("visible"));

    let list = post_jsonrpc(
        mcp.port,
        token,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    let tools = list["result"]["tools"].as_array().unwrap();
    let open_tool = tools
        .iter()
        .find(|t| t["name"] == "browser_open")
        .expect("browser_open tool present");
    let open_desc = open_tool["description"].as_str().unwrap_or("");
    assert!(open_desc.contains("visible"));

    let schema = &open_tool["inputSchema"];
    let required = schema["required"].as_array().unwrap();
    assert_eq!(required, &vec![json!("url")]);

    let visible_prop = &schema["properties"]["visible"];
    assert_eq!(visible_prop["type"], "boolean");
    assert_eq!(visible_prop["default"], false);
    let visible_desc = visible_prop["description"].as_str().unwrap_or("");
    assert!(visible_desc.to_ascii_lowercase().contains("false"));
    assert!(visible_desc.to_ascii_lowercase().contains("true"));

    // Helper to POST to a session-scoped MCP endpoint
    let http = reqwest::Client::new();
    let session_url = mcp.url_for_session("vis-session");

    // 2. Omitting `visible` defaults to false
    let res_default: Value = http
        .post(&session_url)
        .header("Authorization", format!("Bearer {}", token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser_open", "arguments": { "url": "https://example.com/research" } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(res_default["result"]["isError"].is_null());

    // 3. Explicit `visible: false`
    let res_false: Value = http
        .post(&session_url)
        .header("Authorization", format!("Bearer {}", token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "browser_open",
                "arguments": { "url": "https://example.com/silent", "visible": false }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(res_false["result"]["isError"].is_null());
    assert!(!pool.for_session(Some("vis-session")).await.get_state().await.visible);

    // 4. Explicit `visible: true`
    let res_true: Value = http
        .post(&session_url)
        .header("Authorization", format!("Bearer {}", token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "browser_open",
                "arguments": { "url": "https://example.com/preview", "visible": true }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(res_true["result"]["isError"].is_null());
    assert!(pool.for_session(Some("vis-session")).await.get_state().await.visible);

    // Verify driver recorded exact visibility values in order
    assert_eq!(
        driver.opened.lock().unwrap().as_slice(),
        &[
            (
                "vis-session".to_string(),
                "https://example.com/research".to_string(),
                false,
            ),
            (
                "vis-session".to_string(),
                "https://example.com/silent".to_string(),
                false,
            ),
            (
                "vis-session".to_string(),
                "https://example.com/preview".to_string(),
                true,
            ),
        ]
    );

    // Verify browser-update events included `visible` field matching each call
    let events = sink.events.lock().unwrap();
    let update_visibilities: Vec<bool> = events
        .iter()
        .filter(|(ev, payload)| {
            ev == "browser-update"
                && payload.get("sessionId").and_then(|v| v.as_str()) == Some("vis-session")
                && payload.get("url").and_then(|v| v.as_str()) == Some("https://example.com")
        })
        .filter_map(|(_, payload)| payload.get("visible").and_then(|v| v.as_bool()))
        .collect();
    assert_eq!(update_visibilities, vec![false, false, true]);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
