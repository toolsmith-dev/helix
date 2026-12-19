use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::app_control::mcp::{
    app_control_tool_definitions, validate_tool_params, AppControlMcpServer,
};
use helix_core::app_control::{
    load_app_control_config, save_app_control_config, AppControlConfig, AppControlManager,
    AppControlResponse, APP_CONTROL_REQUEST_EVENT,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    self, resolve_app_control_mcp_descriptor, AcpSessionManager,
};
use helix_core::terminal::{save_terminal_config, TerminalConfig};

struct RecordingSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
    auto_responder: Option<Arc<dyn Fn(&str, &Value) + Send + Sync>>,
}

impl RecordingSink {
    fn new() -> (Arc<Self>, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::new(Self {
            events: Arc::clone(&events),
            auto_responder: None,
        });
        (sink, events)
    }

    fn with_responder<F>(f: F) -> (Arc<Self>, Arc<Mutex<Vec<(String, Value)>>>)
    where
        F: Fn(&str, &Value) + Send + Sync + 'static,
    {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::new(Self {
            events: Arc::clone(&events),
            auto_responder: Some(Arc::new(f)),
        });
        (sink, events)
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload.clone()));
        if let Some(ref f) = self.auto_responder {
            f(event, &payload);
        }
    }
}

async fn post_mcp(port: u16, token: &str, session_id: Option<&str>, body: Value) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let target = match session_id {
        Some(sid) => format!("/mcp?session_id={}", sid),
        None => "/mcp".to_string(),
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        port,
        token,
        body_str.len(),
        body_str
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8(resp).unwrap();
    let (_, json_body) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(json_body).expect("valid json-rpc response")
}

fn parse_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("tool text must be json")
}

#[tokio::test]
async fn app_control_config_defaults_disabled_and_persists() {
    let db = init_memory_db().await.expect("init db");

    let initial = load_app_control_config(&db).await;
    assert!(!initial.enabled);

    let saved = save_app_control_config(&db, AppControlConfig { enabled: true })
        .await
        .expect("save enabled");
    assert!(saved.enabled);
    assert!(load_app_control_config(&db).await.enabled);

    let disabled = save_app_control_config(&db, AppControlConfig { enabled: false })
        .await
        .expect("save disabled");
    assert!(!disabled.enabled);
    assert!(!load_app_control_config(&db).await.enabled);
}

#[tokio::test]
async fn mcp_descriptor_hidden_when_disabled_and_registered_when_enabled() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let hidden =
        resolve_app_control_mcp_descriptor(&db, &acp, "sess-1", Some(&sink_dyn), true).await;
    assert!(hidden.is_none());

    save_app_control_config(&db, AppControlConfig { enabled: true })
        .await
        .unwrap();

    let desc = resolve_app_control_mcp_descriptor(&db, &acp, "sess-1", Some(&sink_dyn), true)
        .await
        .expect("descriptor should be present when enabled");
    assert_eq!(desc["name"], "helix-app");
    let url = desc["url"].as_str().expect("http mcp url");
    assert!(url.contains("/mcp?session_id=sess-1"), "url was {}", url);
    let headers = desc["headers"].as_array().expect("auth headers");
    assert!(
        headers.iter().any(|h| h["name"] == "Authorization"
            && h["value"].as_str().unwrap_or("").starts_with("Bearer ")),
        "internal MCP descriptor must carry a bearer token: {:?}",
        desc
    );
}

#[tokio::test]
async fn mcp_initialize_and_tools_list_expose_all_12_tools() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db, manager, None)
        .await
        .expect("start mcp");

    let init = post_mcp(
        srv.port,
        srv.bearer_token(),
        None,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-app");

    let listed = post_mcp(
        srv.port,
        srv.bearer_token(),
        None,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let tools = listed["result"]["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), 12);
    assert_eq!(
        app_control_tool_definitions().as_array().unwrap().len(),
        12
    );

    let names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for expected in [
        "app_get_state",
        "app_set_theme",
        "app_set_sidebar",
        "app_set_layout",
        "app_set_side_panel",
        "app_open_file",
        "app_open_diff",
        "app_set_teamwork_view",
        "app_navigate",
        "app_open_modal",
        "app_get_settings",
        "app_update_settings",
    ] {
        assert!(names.contains(&expected), "missing tool {}", expected);
    }
}

#[tokio::test]
async fn disabled_config_blocks_tool_calls_without_emitting_events() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let (sink, events) = RecordingSink::new();
    let srv = AppControlMcpServer::start(db.clone(), manager, Some(sink))
        .await
        .expect("start mcp");

    let resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-42"),
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "app_set_theme",
                "arguments": { "theme": "light" }
            }
        }),
    )
    .await;

    assert_eq!(resp["result"]["isError"], true);
    let payload = parse_tool_text(&resp);
    assert_eq!(payload["ok"], false);
    assert_eq!(payload["error"]["code"], "APP_CONTROL_DISABLED");
    assert!(events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn no_frontend_connected_returns_structured_error() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(&db, AppControlConfig { enabled: true })
        .await
        .unwrap();
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db, manager, None)
        .await
        .expect("start mcp");

    let resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "app_set_theme",
                "arguments": { "theme": "dark" }
            }
        }),
    )
    .await;

    assert_eq!(resp["result"]["isError"], true);
    let payload = parse_tool_text(&resp);
    assert_eq!(payload["ok"], false);
    assert_eq!(payload["error"]["code"], "NO_FRONTEND_CONNECTED");
}

#[tokio::test]
async fn dispatch_correlates_response_and_merges_backend_settings() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(&db, AppControlConfig { enabled: true })
        .await
        .unwrap();
    save_terminal_config(
        &db,
        TerminalConfig {
            preferred_shell: "pwsh".to_string(),
        },
    )
    .await
    .unwrap();

    let manager = Arc::new(AppControlManager::with_timeout(Duration::from_secs(2)));
    let mgr_for_cb = Arc::clone(&manager);

    let (sink, events) = RecordingSink::with_responder(move |event, payload| {
        if event != APP_CONTROL_REQUEST_EVENT {
            return;
        }
        let req_id = payload["requestId"].as_str().unwrap().to_string();
        let action = payload["action"].as_str().unwrap().to_string();
        let mgr = Arc::clone(&mgr_for_cb);
        tokio::spawn(async move {
            let resp = match action.as_str() {
                "app_set_theme" => AppControlResponse {
                    ok: true,
                    result: Some(json!({ "theme": "light", "requested": "light" })),
                    error_code: None,
                    error_message: None,
                },
                "app_get_settings" => AppControlResponse {
                    ok: true,
                    result: Some(json!({
                        "theme": "light",
                        "settings": { "showThinking": true }
                    })),
                    error_code: None,
                    error_message: None,
                },
                _ => AppControlResponse {
                    ok: false,
                    result: None,
                    error_code: Some("NOT_FOUND".to_string()),
                    error_message: Some("Target not found".to_string()),
                },
            };
            mgr.respond(&req_id, resp).await;
        });
    });

    let srv = AppControlMcpServer::start(db.clone(), Arc::clone(&manager), Some(sink))
        .await
        .expect("start mcp");

    // 1. Successful theme update with sessionId correlation
    let theme_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-abc"),
        json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "app_set_theme",
                "arguments": { "theme": "light" }
            }
        }),
    )
    .await;
    assert!(theme_resp["result"].get("isError").is_none());
    let theme_data = parse_tool_text(&theme_resp);
    assert_eq!(theme_data["ok"], true);
    assert_eq!(theme_data["data"]["theme"], "light");

    // Verify emitted event shape
    {
        let recorded = events.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].0, APP_CONTROL_REQUEST_EVENT);
        assert_eq!(recorded[0].1["sessionId"], "sess-abc");
        assert_eq!(recorded[0].1["action"], "app_set_theme");
        assert_eq!(recorded[0].1["params"]["theme"], "light");
    }

    // 2. app_get_settings merges backend SQLite appControlEnabled & preferredShell
    let settings_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-abc"),
        json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "app_get_settings",
                "arguments": {}
            }
        }),
    )
    .await;
    let settings_data = parse_tool_text(&settings_resp);
    assert_eq!(settings_data["ok"], true);
    assert_eq!(settings_data["data"]["theme"], "light");
    assert_eq!(settings_data["data"]["appControlEnabled"], true);
    assert_eq!(settings_data["data"]["preferredShell"], "pwsh");

    // 3. Frontend error propagation
    let err_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-abc"),
        json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "app_open_file",
                "arguments": { "path": "src/missing.ts" }
            }
        }),
    )
    .await;
    assert_eq!(err_resp["result"]["isError"], true);
    let err_data = parse_tool_text(&err_resp);
    assert_eq!(err_data["ok"], false);
    assert_eq!(err_data["error"]["code"], "NOT_FOUND");

    // 4. Toggling config off mid-session immediately rejects subsequent calls
    save_app_control_config(&db, AppControlConfig { enabled: false })
        .await
        .unwrap();
    let blocked_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-abc"),
        json!({
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {
                "name": "app_set_theme",
                "arguments": { "theme": "dark" }
            }
        }),
    )
    .await;
    assert_eq!(blocked_resp["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&blocked_resp)["error"]["code"],
        "APP_CONTROL_DISABLED"
    );
    assert_eq!(manager.pending_count().await, 0);
}

#[tokio::test]
async fn timeout_returns_frontend_timeout_and_cleans_up_pending() {
    let db = init_memory_db().await.expect("init db");
    save_app_control_config(&db, AppControlConfig { enabled: true })
        .await
        .unwrap();

    let manager = Arc::new(AppControlManager::with_timeout(Duration::from_millis(80)));
    let (sink, _events) = RecordingSink::new();
    let srv = AppControlMcpServer::start(db, Arc::clone(&manager), Some(sink))
        .await
        .expect("start mcp");

    let resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some("sess-timeout"),
        json!({
            "jsonrpc": "2.0",
            "id": 30,
            "method": "tools/call",
            "params": {
                "name": "app_get_state",
                "arguments": {}
            }
        }),
    )
    .await;

    assert_eq!(resp["result"]["isError"], true);
    let payload = parse_tool_text(&resp);
    assert_eq!(payload["ok"], false);
    assert_eq!(payload["error"]["code"], "FRONTEND_TIMEOUT");
    assert_eq!(manager.pending_count().await, 0);

    // Responding to an unknown / expired requestId is idempotent
    let acp = AcpSessionManager::default();
    service::respond_app_control(&acp, "unknown-id".to_string(), true, None, None, None)
        .await
        .expect("idempotent respond");
}

#[test]
fn strict_parameter_validation_and_safe_path_checks() {
    // Unknown tool
    let err = validate_tool_params("app_exec_shell", &json!({})).unwrap_err();
    assert_eq!(err.code, "UNKNOWN_TOOL");

    // app_set_theme
    assert!(validate_tool_params("app_set_theme", &json!({ "theme": "system" })).is_ok());
    assert_eq!(
        validate_tool_params("app_set_theme", &json!({ "theme": "neon" }))
            .unwrap_err()
            .code,
        "INVALID_PARAMS"
    );

    // app_set_sidebar
    assert!(validate_tool_params("app_set_sidebar", &json!({ "width": 320 })).is_ok());
    assert!(validate_tool_params("app_set_sidebar", &json!({})).is_err());
    assert!(validate_tool_params("app_set_sidebar", &json!({ "width": 199 })).is_err());
    assert!(validate_tool_params("app_set_sidebar", &json!({ "width": 481 })).is_err());

    // app_set_layout
    assert!(validate_tool_params(
        "app_set_layout",
        &json!({ "layoutMode": "split", "splitColRatio": 45.5 })
    )
    .is_ok());
    assert!(validate_tool_params("app_set_layout", &json!({ "splitColRatio": 10 })).is_err());
    assert!(validate_tool_params("app_set_layout", &json!({ "splitRowRatio": 90 })).is_err());

    // app_set_side_panel
    assert!(validate_tool_params(
        "app_set_side_panel",
        &json!({ "tab": "files", "width": 450 })
    )
    .is_ok());
    assert!(validate_tool_params("app_set_side_panel", &json!({ "closeTab": "launcher" })).is_err());
    assert!(validate_tool_params("app_set_side_panel", &json!({ "width": 250 })).is_err());
    assert!(validate_tool_params("app_set_side_panel", &json!({ "sessionId": "s1" })).is_err());

    // app_open_file path safety & line ranges
    assert!(validate_tool_params(
        "app_open_file",
        &json!({ "path": "src/App.tsx", "startLine": 10, "endLine": 25 })
    )
    .is_ok());
    assert!(validate_tool_params("app_open_file", &json!({ "path": "../secret.txt" })).is_err());
    assert!(validate_tool_params("app_open_file", &json!({ "path": "src\\..\\secret.txt" })).is_err());
    assert!(validate_tool_params("app_open_file", &json!({ "path": "\\\\server\\share\\x" })).is_err());
    assert!(validate_tool_params("app_open_file", &json!({ "path": "file:///etc/passwd" })).is_err());
    assert!(validate_tool_params("app_open_file", &json!({ "path": "src/a\0b.ts" })).is_err());
    assert!(validate_tool_params(
        "app_open_file",
        &json!({ "path": "src/App.tsx", "startLine": 20, "endLine": 10 })
    )
    .is_err());

    // app_open_diff
    assert!(validate_tool_params("app_open_diff", &json!({})).is_ok());
    assert!(validate_tool_params("app_open_diff", &json!({ "path": "../etc/hosts" })).is_err());

    // app_set_teamwork_view
    assert!(validate_tool_params(
        "app_set_teamwork_view",
        &json!({ "drawerOpen": true, "drawerTab": "board", "canvasTab": "dag" })
    )
    .is_ok());
    assert!(validate_tool_params("app_set_teamwork_view", &json!({})).is_err());

    // app_navigate
    assert!(validate_tool_params(
        "app_navigate",
        &json!({ "action": "focus_session", "sessionId": "s1" })
    )
    .is_ok());
    assert!(validate_tool_params("app_navigate", &json!({ "action": "focus_session" })).is_err());
    assert!(validate_tool_params("app_navigate", &json!({ "action": "select_project" })).is_err());
    assert!(validate_tool_params("app_navigate", &json!({ "action": "rename_session" })).is_err());
    assert!(validate_tool_params(
        "app_navigate",
        &json!({ "action": "new_quick_chat" })
    )
    .is_ok());

    // app_open_modal
    assert!(validate_tool_params(
        "app_open_modal",
        &json!({ "modal": "settings", "settingsTab": "chat" })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_open_modal",
        &json!({ "modal": "memory", "settingsTab": "chat" })
    )
    .is_err());

    // app_update_settings rejects restricted/unknown keys
    assert!(validate_tool_params(
        "app_update_settings",
        &json!({ "compactMessages": true, "showThinking": false })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_update_settings",
        &json!({ "appControlEnabled": true })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_update_settings",
        &json!({ "quickChatPermissionPolicy": "allow_all" })
    )
    .is_err());
    assert!(validate_tool_params("app_update_settings", &json!({})).is_err());
}
