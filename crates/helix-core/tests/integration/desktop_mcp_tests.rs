use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use helix_core::captain::should_auto_approve_captain_helix_mcp_tool;
use helix_core::desktop::mcp::DesktopMcpServer;
use helix_core::desktop::{
    apply_isolated_x11_env_to_command, build_isolated_x11_env, build_launch_app_shell_script,
    normalize_key_combo, parse_wmctrl_output, sanitize_space_session_id,
    scroll_delta_to_x11_clicks, validate_resolution, DesktopBackend, DesktopManager,
    DesktopSpaceInfo, ExecOutput,
};
use helix_core::service::{
    create_session, delete_session_with_events, resolve_desktop_mcp_descriptor, AcpSessionManager,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex as TokioMutex;

#[derive(Debug, Clone)]
struct RecordedExec {
    space_id: String,
    command: String,
    args: Vec<String>,
}

struct MockDesktopBackend {
    available: bool,
    spaces: TokioMutex<HashMap<String, DesktopSpaceInfo>>,
    next_display_num: TokioMutex<u16>,
    create_calls: TokioMutex<Vec<String>>,
    destroy_calls: TokioMutex<Vec<String>>,
    gc_calls: TokioMutex<Vec<u64>>,
    exec_calls: TokioMutex<Vec<RecordedExec>>,
    fake_png_bytes: Vec<u8>,
    fake_jpeg_bytes: Vec<u8>,
}

impl MockDesktopBackend {
    fn new(available: bool) -> Arc<Self> {
        Arc::new(Self {
            available,
            spaces: TokioMutex::new(HashMap::new()),
            next_display_num: TokioMutex::new(11),
            create_calls: TokioMutex::new(Vec::new()),
            destroy_calls: TokioMutex::new(Vec::new()),
            gc_calls: TokioMutex::new(Vec::new()),
            exec_calls: TokioMutex::new(Vec::new()),
            fake_png_bytes: vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4],
            fake_jpeg_bytes: vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'],
        })
    }
}

#[async_trait::async_trait]
impl DesktopBackend for MockDesktopBackend {
    fn is_available(&self) -> bool {
        self.available
    }

    fn unavailability_reason(&self) -> Option<String> {
        if self.available {
            None
        } else {
            Some("Mock helix-space not installed: install helix-space via scripts/helix-worker-setup.sh".to_string())
        }
    }

    async fn create_space(
        &self,
        space_id: &str,
        resolution: Option<&str>,
    ) -> Result<DesktopSpaceInfo, String> {
        if !self.available {
            return Err(self.unavailability_reason().unwrap());
        }
        self.create_calls.lock().await.push(space_id.to_string());
        let mut map = self.spaces.lock().await;
        if let Some(existing) = map.get(space_id) {
            return Ok(existing.clone());
        }
        let mut num = self.next_display_num.lock().await;
        let n = *num;
        *num += 1;
        let novnc_port = 6080 + (n - 11);
        let info = DesktopSpaceInfo {
            session_id: space_id.to_string(),
            display: format!(":{}", n),
            resolution: Some(resolution.unwrap_or("1440x900").to_string()),
            backend: Some("xvnc".to_string()),
            vnc_port: Some(5900 + n),
            novnc_port: Some(novnc_port),
            novnc_url: Some(format!("http://127.0.0.1:{}/vnc.html", novnc_port)),
            created_at: Some("2026-12-27T00:00:00Z".to_string()),
            last_used_epoch: Some(1_798_329_600),
        };
        map.insert(space_id.to_string(), info.clone());
        Ok(info)
    }

    async fn list_spaces(&self) -> Result<Vec<DesktopSpaceInfo>, String> {
        if !self.available {
            return Err(self.unavailability_reason().unwrap());
        }
        Ok(self.spaces.lock().await.values().cloned().collect())
    }

    async fn exec_in_space(
        &self,
        space_id: &str,
        command: &str,
        args: &[String],
    ) -> Result<ExecOutput, String> {
        if !self.available {
            return Err(self.unavailability_reason().unwrap());
        }
        if !self.spaces.lock().await.contains_key(space_id) {
            return Err(format!("space '{}' does not exist", space_id));
        }
        self.exec_calls.lock().await.push(RecordedExec {
            space_id: space_id.to_string(),
            command: command.to_string(),
            args: args.to_vec(),
        });

        if command == "sh" && args.len() >= 2 && args[0] == "-c" {
            let script = &args[1];
            if script.contains("wmctrl") {
                let sample = "0x01000003  0 worker-1 Chromium - Helix\n0x01000007  0 worker-1 xterm\n";
                return Ok(ExecOutput {
                    status_code: 0,
                    stdout: sample.as_bytes().to_vec(),
                    stderr: Vec::new(),
                });
            }
            if script.contains("helix-shot-") {
                let bytes = if script.contains(".jpg") {
                    self.fake_jpeg_bytes.clone()
                } else {
                    self.fake_png_bytes.clone()
                };
                return Ok(ExecOutput {
                    status_code: 0,
                    stdout: bytes,
                    stderr: Vec::new(),
                });
            }
            if script.contains("nohup") {
                return Ok(ExecOutput {
                    status_code: 0,
                    stdout: b"4242\n".to_vec(),
                    stderr: Vec::new(),
                });
            }
        }

        Ok(ExecOutput {
            status_code: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
        })
    }

    async fn destroy_space(&self, space_id: &str) -> Result<(), String> {
        if !self.available {
            return Err(self.unavailability_reason().unwrap());
        }
        self.destroy_calls.lock().await.push(space_id.to_string());
        self.spaces.lock().await.remove(space_id);
        Ok(())
    }

    async fn gc_spaces(&self, idle_minutes: u64) -> Result<String, String> {
        if !self.available {
            return Err(self.unavailability_reason().unwrap());
        }
        self.gc_calls.lock().await.push(idle_minutes);
        Ok("helix-space gc: ok".to_string())
    }
}

async fn send_mcp_jsonrpc(
    port: u16,
    token: &str,
    session_id: &str,
    payload: &Value,
) -> (u16, Value) {
    let body = serde_json::to_string(payload).unwrap();
    let req = format!(
        "POST /mcp?session_id={} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",
        session_id,
        port,
        token,
        body.len(),
        body
    );
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect to desktop mcp");
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    let mut raw = Vec::new();
    let _ = stream.read_to_end(&mut raw).await;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let json_body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| serde_json::from_str::<Value>(b).unwrap_or(Value::Null))
        .unwrap_or(Value::Null);
    (status, json_body)
}

fn unique_temp_dir(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "helix-desktop-test-{}-{}",
        label,
        uuid::Uuid::new_v4().simple()
    ))
}

#[test]
fn desktop_helpers_validate_and_normalize_inputs() {
    assert_eq!(
        sanitize_space_session_id("550e8400-e29b-41d4-a716-446655440000"),
        "550e8400-e29b-41d4-a716-446655440000"
    );
    assert_eq!(sanitize_space_session_id("   "), "default");
    assert_eq!(sanitize_space_session_id("-leading"), "s--leading");
    assert_eq!(sanitize_space_session_id("a/b:c d"), "a-b-c-d");
    let long_a = format!("{}-a", "x".repeat(70));
    let long_b = format!("{}-b", "x".repeat(70));
    let san_a = sanitize_space_session_id(&long_a);
    let san_b = sanitize_space_session_id(&long_b);
    assert!(san_a.len() <= 64);
    assert!(san_b.len() <= 64);
    assert_ne!(san_a, san_b);

    assert_eq!(validate_resolution("1440x900").unwrap(), "1440x900");
    assert_eq!(validate_resolution("1920X1080").unwrap(), "1920x1080");
    assert!(validate_resolution("100x100").is_err());
    assert!(validate_resolution("not-a-res").is_err());

    assert_eq!(normalize_key_combo("Enter").unwrap(), "Return");
    assert_eq!(normalize_key_combo("ctrl+c").unwrap(), "ctrl+c");
    assert_eq!(normalize_key_combo("Alt+Tab").unwrap(), "alt+Tab");
    assert_eq!(normalize_key_combo("Cmd+Shift+p").unwrap(), "Super_L+shift+p");
    assert!(normalize_key_combo("").is_err());
    assert!(normalize_key_combo("ctrl + c").is_err());

    assert_eq!(scroll_delta_to_x11_clicks(0), None);
    assert_eq!(scroll_delta_to_x11_clicks(3), Some((5, 3)));
    assert_eq!(scroll_delta_to_x11_clicks(-4), Some((4, 4)));
    assert_eq!(scroll_delta_to_x11_clicks(300), Some((5, 3)));

    let windows = parse_wmctrl_output(
        "0x01000003  0 host-1 Chromium - Example Page\n0x01000007  0 host-1 Terminal\n",
    );
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].id, "0x01000003");
    assert_eq!(windows[0].title, "Chromium - Example Page");
    assert_eq!(windows[1].title, "Terminal");
}

#[test]
fn helix_desktop_is_auto_approved_like_other_internal_mcp_servers() {
    assert!(should_auto_approve_captain_helix_mcp_tool(
        None,
        Some("mcp__helix-desktop__desktop_screenshot"),
        "desktop_screenshot"
    ));
    assert!(should_auto_approve_captain_helix_mcp_tool(
        None,
        Some("desktop_click"),
        "Click on screen"
    ));
    assert!(should_auto_approve_captain_helix_mcp_tool(
        None,
        None,
        "helix-desktop: desktop_status"
    ));
}

#[tokio::test]
async fn desktop_mcp_unavailable_returns_graceful_setup_hint_and_skips_registration() {
    let backend = MockDesktopBackend::new(false);
    let shot_dir = unique_temp_dir("unavailable");
    let manager = Arc::new(DesktopManager::new(backend, shot_dir));

    let mut acp_manager = AcpSessionManager::default();
    acp_manager.desktop_manager = manager.clone();
    assert!(
        resolve_desktop_mcp_descriptor(&acp_manager, "sess-1", true)
            .await
            .is_none(),
        "helix-desktop should not auto-register when helix-space is unavailable"
    );

    let screen = manager.get_screen_status("sess-1").await;
    assert!(!screen.available);
    assert!(!screen.active);
    assert!(screen.reason.as_deref().unwrap_or("").contains("helix-space"));

    let srv = DesktopMcpServer::start(manager).await.unwrap();
    let (status, resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "sess-1",
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "desktop_status", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(status, 200);
    let text = resp["result"]["content"][0]["text"].as_str().unwrap();
    let parsed: Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed["available"], false);
    assert_eq!(parsed["active"], false);
    assert!(parsed["setupHint"]
        .as_str()
        .unwrap_or("")
        .contains("helix-space"));

    let (status, click_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "sess-1",
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "desktop_click", "arguments": { "x": 10, "y": 20 } }
        }),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(click_resp["result"]["isError"], true);
    assert!(click_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("")
        .contains("helix-space"));
}

#[tokio::test]
async fn desktop_mcp_all_8_tools_lazy_allocation_and_session_isolation() {
    let backend = MockDesktopBackend::new(true);
    let shot_dir = unique_temp_dir("full-mcp");
    let manager = Arc::new(DesktopManager::new(backend.clone(), shot_dir.clone()));

    let mut acp_manager = AcpSessionManager::default();
    acp_manager.desktop_manager = manager.clone();
    let descriptor = resolve_desktop_mcp_descriptor(&acp_manager, "session-alpha", true)
        .await
        .expect("helix-desktop should auto-register when available");
    assert_eq!(descriptor["name"], "helix-desktop");
    assert!(descriptor["url"]
        .as_str()
        .unwrap()
        .contains("session_id=session-alpha"));

    let srv = DesktopMcpServer::start(manager.clone()).await.unwrap();

    // Unauthorized request rejected with 401
    let (unauth_status, _) = send_mcp_jsonrpc(
        srv.port,
        "wrong-token",
        "session-alpha",
        &json!({ "jsonrpc": "2.0", "id": 0, "method": "tools/list" }),
    )
    .await;
    assert_eq!(unauth_status, 401);

    // 1. initialize
    let (st, init_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "helix-desktop");

    // 2. tools/list has all 8 tools
    let (st, list_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    assert_eq!(st, 200);
    let tool_names: Vec<&str> = list_resp["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        tool_names,
        vec![
            "desktop_status",
            "desktop_screenshot",
            "desktop_click",
            "desktop_move_mouse",
            "desktop_type",
            "desktop_key",
            "desktop_scroll",
            "desktop_launch_app",
        ]
    );

    // 3. desktop_status before any action does NOT lazily create a display
    let (_, status_before) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "desktop_status", "arguments": {} }
        }),
    )
    .await;
    let parsed_before: Value =
        serde_json::from_str(status_before["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(parsed_before["available"], true);
    assert_eq!(parsed_before["active"], false);
    assert!(backend.create_calls.lock().await.is_empty());

    // 4. desktop_click lazily creates :11 for session-alpha
    let (_, click_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "desktop_click",
                "arguments": { "x": 120, "y": 240, "button": "right", "double": true }
            }
        }),
    )
    .await;
    let parsed_click: Value =
        serde_json::from_str(click_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(parsed_click["display"], ":11");
    assert_eq!(parsed_click["button"], "right");
    assert_eq!(parsed_click["double"], true);

    // 5. Subsequent calls on session-alpha reuse :11 without calling create_space again
    let (_, move_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "desktop_move_mouse", "arguments": { "x": 300, "y": 400 } }
        }),
    )
    .await;
    assert!(move_resp["result"]["isError"].is_null());

    let (_, type_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "desktop_type", "arguments": { "text": "hello world", "delayMs": 25 } }
        }),
    )
    .await;
    assert!(type_resp["result"]["isError"].is_null());

    let (_, key_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": "desktop_key", "arguments": { "combo": "Alt+Tab" } }
        }),
    )
    .await;
    let parsed_key: Value =
        serde_json::from_str(key_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(parsed_key["combo"], "alt+Tab");

    let (_, scroll_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": { "name": "desktop_scroll", "arguments": { "x": 500, "y": 500, "deltaY": -3 } }
        }),
    )
    .await;
    let parsed_scroll: Value =
        serde_json::from_str(scroll_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(parsed_scroll["clicks"], 3);

    let (_, launch_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "desktop_launch_app",
                "arguments": { "command": "chromium", "args": ["--no-sandbox", "https://example.com"] }
            }
        }),
    )
    .await;
    let parsed_launch: Value =
        serde_json::from_str(launch_resp["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(parsed_launch["pid"], 4242);
    assert_eq!(parsed_launch["display"], ":11");

    // 6. desktop_screenshot (PNG + JPEG) returns image block + saved file path
    let (_, shot_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "desktop_screenshot", "arguments": { "format": "png" } }
        }),
    )
    .await;
    let content = shot_resp["result"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[0]["type"], "image");
    assert_eq!(content[0]["mimeType"], "image/png");
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(content[0]["data"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded, backend.fake_png_bytes);
    let shot_meta: Value = serde_json::from_str(content[1]["text"].as_str().unwrap()).unwrap();
    let saved_path = shot_meta["path"].as_str().unwrap();
    assert_eq!(std::fs::read(saved_path).unwrap(), backend.fake_png_bytes);

    let (_, jpg_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": { "name": "desktop_screenshot", "arguments": { "format": "jpeg", "quality": 80 } }
        }),
    )
    .await;
    let jpg_content = jpg_resp["result"]["content"].as_array().unwrap();
    assert_eq!(jpg_content[0]["mimeType"], "image/jpeg");

    // 7. desktop_status now reports active display + running windows
    let (_, status_after) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-alpha",
        &json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": { "name": "desktop_status", "arguments": {} }
        }),
    )
    .await;
    let parsed_after: Value =
        serde_json::from_str(status_after["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(parsed_after["active"], true);
    assert_eq!(parsed_after["display"], ":11");
    assert_eq!(parsed_after["windows"].as_array().unwrap().len(), 2);

    // 8. Parallel session-beta gets its own isolated :12 display
    let (_, beta_resp) = send_mcp_jsonrpc(
        srv.port,
        srv.bearer_token(),
        "session-beta",
        &json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": { "name": "desktop_click", "arguments": { "x": 50, "y": 60 } }
        }),
    )
    .await;
    let parsed_beta: Value =
        serde_json::from_str(beta_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(parsed_beta["display"], ":12");

    // Verify create_space was called exactly once per session (lazy reuse)
    let creates = backend.create_calls.lock().await.clone();
    assert_eq!(creates, vec!["session-alpha", "session-beta"]);

    // Verify every exec call was strictly scoped to the calling session's space_id
    let execs = backend.exec_calls.lock().await;
    assert!(execs.iter().any(|e| {
        e.space_id == "session-alpha"
            && e.command == "xdotool"
            && e.args.iter().any(|a| a == "mousemove")
    }));
    assert!(execs.iter().any(|e| {
        e.space_id == "session-beta"
            && e.command == "xdotool"
            && e.args.iter().any(|a| a == "50")
    }));

    let _ = std::fs::remove_dir_all(&shot_dir);
}

#[tokio::test]
async fn desktop_lifecycle_teardown_on_session_delete_and_idle_gc() {
    let shot_dir = unique_temp_dir("lifecycle");
    let db_path = shot_dir.join("test.db");
    let db = helix_core::db::init_db_at(&db_path).await.unwrap();
    let backend = MockDesktopBackend::new(true);
    let desktop_manager = Arc::new(
        DesktopManager::new(backend.clone(), shot_dir.clone())
            .with_idle_timeout(Duration::from_secs(60)),
    );

    let mut acp_manager = AcpSessionManager::default();
    acp_manager.desktop_manager = desktop_manager.clone();

    let sess_a = create_session(&db, None, "Session A".to_string(), None)
        .await
        .unwrap();
    let sess_b = create_session(&db, None, "Session B".to_string(), None)
        .await
        .unwrap();

    // Start displays for both sessions
    let st_a = desktop_manager.start_screen(&sess_a.id, None).await.unwrap();
    let st_b = desktop_manager.start_screen(&sess_b.id, None).await.unwrap();
    assert!(st_a.active);
    assert!(st_b.active);
    assert_ne!(st_a.display, st_b.display);

    // Deleting session A tears down session A's display without touching session B
    delete_session_with_events(&db, &acp_manager, None, sess_a.id.clone())
        .await
        .unwrap();
    assert!(!desktop_manager.get_screen_status(&sess_a.id).await.active);
    assert!(desktop_manager.get_screen_status(&sess_b.id).await.active);

    // Idle GC destroys session B when advanced past idle_timeout
    let destroyed = desktop_manager
        .gc_idle_spaces_at(Instant::now() + Duration::from_secs(120))
        .await
        .unwrap();
    assert_eq!(destroyed, 1);
    assert!(!desktop_manager.get_screen_status(&sess_b.id).await.active);
    assert!(!backend.gc_calls.lock().await.is_empty());

    let _ = std::fs::remove_dir_all(&shot_dir);
}

#[test]
fn isolated_x11_env_strips_wayland_and_forces_x11_toolkits() {
    let host_env = vec![
        ("HOME", "/home/worker"),
        ("PATH", "/usr/local/bin:/usr/bin"),
        ("DISPLAY", ":0"),
        ("WAYLAND_DISPLAY", "wayland-0"),
        ("WAYLAND_SOCKET", "12"),
        ("XAUTHORITY", "/run/user/1000/.mutter-Xwaylandauth.ABC123"),
        ("XDG_SESSION_TYPE", "wayland"),
        ("GDK_BACKEND", "wayland"),
        ("QT_QPA_PLATFORM", "wayland"),
        ("SDL_VIDEODRIVER", "wayland"),
        ("ELECTRON_OZONE_PLATFORM_HINT", "auto"),
        ("MOZ_ENABLE_WAYLAND", "1"),
        ("CLUTTER_BACKEND", "wayland"),
    ];

    let sanitized = build_isolated_x11_env(host_env.clone(), Some(":11"), None);

    // Wayland and host Xauthority variables must be stripped.
    assert!(!sanitized.contains_key("WAYLAND_DISPLAY"));
    assert!(!sanitized.contains_key("WAYLAND_SOCKET"));
    assert!(!sanitized.contains_key("XAUTHORITY"));

    // Isolated display and X11 toolkit overrides must be forced.
    assert_eq!(sanitized.get("DISPLAY").map(String::as_str), Some(":11"));
    assert_eq!(
        sanitized.get("XDG_SESSION_TYPE").map(String::as_str),
        Some("x11")
    );
    assert_eq!(sanitized.get("GDK_BACKEND").map(String::as_str), Some("x11"));
    assert_eq!(
        sanitized.get("QT_QPA_PLATFORM").map(String::as_str),
        Some("xcb")
    );
    assert_eq!(
        sanitized.get("SDL_VIDEODRIVER").map(String::as_str),
        Some("x11")
    );
    assert_eq!(
        sanitized
            .get("ELECTRON_OZONE_PLATFORM_HINT")
            .map(String::as_str),
        Some("x11")
    );
    assert_eq!(
        sanitized.get("MOZ_ENABLE_WAYLAND").map(String::as_str),
        Some("0")
    );
    assert_eq!(
        sanitized.get("CLUTTER_BACKEND").map(String::as_str),
        Some("x11")
    );

    // Unrelated host env vars remain intact.
    assert_eq!(
        sanitized.get("HOME").map(String::as_str),
        Some("/home/worker")
    );
    assert_eq!(
        sanitized.get("PATH").map(String::as_str),
        Some("/usr/local/bin:/usr/bin")
    );

    // Explicitly scoped space XAUTHORITY is preserved when supplied.
    let scoped = build_isolated_x11_env(host_env, Some(":12"), Some("/tmp/helix-space-12.xauth"));
    assert_eq!(scoped.get("DISPLAY").map(String::as_str), Some(":12"));
    assert_eq!(
        scoped.get("XAUTHORITY").map(String::as_str),
        Some("/tmp/helix-space-12.xauth")
    );
    assert!(!scoped.contains_key("WAYLAND_DISPLAY"));
    assert!(!scoped.contains_key("WAYLAND_SOCKET"));
}

#[test]
fn apply_isolated_x11_env_to_command_configures_removals_and_overrides() {
    let mut cmd = tokio::process::Command::new("helix-space");
    apply_isolated_x11_env_to_command(&mut cmd, Some(":11"), None);

    let envs: HashMap<String, Option<String>> = cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();

    assert_eq!(envs.get("WAYLAND_DISPLAY"), Some(&None));
    assert_eq!(envs.get("WAYLAND_SOCKET"), Some(&None));
    assert_eq!(envs.get("XAUTHORITY"), Some(&None));
    assert_eq!(envs.get("DISPLAY"), Some(&Some(":11".to_string())));
    assert_eq!(envs.get("XDG_SESSION_TYPE"), Some(&Some("x11".to_string())));
    assert_eq!(envs.get("GDK_BACKEND"), Some(&Some("x11".to_string())));
    assert_eq!(envs.get("QT_QPA_PLATFORM"), Some(&Some("xcb".to_string())));
    assert_eq!(envs.get("SDL_VIDEODRIVER"), Some(&Some("x11".to_string())));
    assert_eq!(
        envs.get("ELECTRON_OZONE_PLATFORM_HINT"),
        Some(&Some("x11".to_string()))
    );
    assert_eq!(envs.get("MOZ_ENABLE_WAYLAND"), Some(&Some("0".to_string())));
    assert_eq!(envs.get("CLUTTER_BACKEND"), Some(&Some("x11".to_string())));

    let mut scoped_cmd = tokio::process::Command::new("helix-space");
    apply_isolated_x11_env_to_command(&mut scoped_cmd, Some(":14"), Some("/tmp/space-14.xauth"));
    let scoped_envs: HashMap<String, Option<String>> = scoped_cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        scoped_envs.get("XAUTHORITY"),
        Some(&Some("/tmp/space-14.xauth".to_string()))
    );
    assert_eq!(scoped_envs.get("DISPLAY"), Some(&Some(":14".to_string())));
}

#[tokio::test]
async fn desktop_launch_app_sanitizes_wayland_env_in_exec_script() {
    let script = build_launch_app_shell_script(":11");
    for expected in [
        "unset WAYLAND_DISPLAY WAYLAND_SOCKET",
        "unset XAUTHORITY",
        "export DISPLAY=':11'",
        "export XDG_SESSION_TYPE=x11",
        "export GDK_BACKEND=x11",
        "export QT_QPA_PLATFORM=xcb",
        "export SDL_VIDEODRIVER=x11",
        "export ELECTRON_OZONE_PLATFORM_HINT=x11",
        "export MOZ_ENABLE_WAYLAND=0",
        "export CLUTTER_BACKEND=x11",
        "nohup \"$@\"",
    ] {
        assert!(
            script.contains(expected),
            "launch_app script missing '{}': {}",
            expected,
            script
        );
    }

    let backend = MockDesktopBackend::new(true);
    let shot_dir = unique_temp_dir("launch-env");
    let manager = DesktopManager::new(backend.clone(), shot_dir.clone());
    let res = manager
        .launch_app(
            "wayland-sess",
            "xfce4-terminal",
            &["--title".to_string(), "isolated".to_string()],
        )
        .await
        .unwrap();
    assert_eq!(res["display"], ":11");

    let execs = backend.exec_calls.lock().await;
    let launch_exec = execs
        .iter()
        .find(|e| e.command == "sh" && e.args.get(3).map(String::as_str) == Some("xfce4-terminal"))
        .expect("expected launch_app exec_in_space call");
    let passed_script = &launch_exec.args[1];
    assert!(passed_script.contains("unset WAYLAND_DISPLAY WAYLAND_SOCKET"));
    assert!(passed_script.contains("export DISPLAY=':11'"));
    assert!(passed_script.contains("export GDK_BACKEND=x11"));
    assert!(passed_script.contains("export QT_QPA_PLATFORM=xcb"));
    assert!(passed_script.contains("export ELECTRON_OZONE_PLATFORM_HINT=x11"));

    let _ = std::fs::remove_dir_all(&shot_dir);
}
