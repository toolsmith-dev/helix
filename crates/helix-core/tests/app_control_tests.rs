use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::app_control::mcp::{
    app_control_tool_definitions, app_control_tool_definitions_for_config,
    app_control_workspace_tool_definitions, captain_tool_definitions, validate_tool_params,
    AppControlMcpServer, WORKSPACE_TOOL_NAMES,
};
use helix_core::captain::CAPTAIN_TOOL_NAMES;
use helix_core::app_control::workspace::REDACTED_SECRET;
use helix_core::app_control::{
    load_app_control_config, save_app_control_config, AppControlConfig, AppControlManager,
    AppControlResponse, APP_CONTROL_CHANGED_EVENT, APP_CONTROL_CONFIG_KEY,
    APP_CONTROL_REQUEST_EVENT,
};
use helix_core::db::{init_memory_db, Db};
use helix_core::events::EventSink;
use helix_core::memory::{load_memory_config, save_memory_config, MemoryConfig};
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

    let saved = save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            ..Default::default()
        },
    )
        .await
        .expect("save enabled");
    assert!(saved.enabled);
    assert!(load_app_control_config(&db).await.enabled);

    let disabled = save_app_control_config(
        &db,
        AppControlConfig {
            enabled: false,
            ..Default::default()
        },
    )
        .await
        .expect("save disabled");
    assert!(!disabled.enabled);
    assert!(!load_app_control_config(&db).await.enabled);
}

#[tokio::test]
async fn mcp_descriptor_hidden_when_disabled_and_registered_when_enabled() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let hidden =
        resolve_app_control_mcp_descriptor(&db, &acp, "sess-1", Some(&sink_dyn), true).await;
    assert!(hidden.is_none());

    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            ..Default::default()
        },
    )
        .await
        .unwrap();

    let desc = resolve_app_control_mcp_descriptor(&db, &acp, "sess-1", Some(&sink_dyn), true)
        .await
        .expect("descriptor should be present when enabled");
    assert_eq!(desc["name"], "helix-app");
    let url = desc["url"].as_str().expect("http mcp url");
    assert!(url.contains("/mcp?session_id=sess-1"), "url was {}", url);
    assert_eq!(desc["headers"][0]["name"], "Authorization");
    assert!(desc["headers"][0]["value"]
        .as_str()
        .unwrap_or("")
        .starts_with("Bearer "));
}

#[tokio::test]
async fn mcp_initialize_and_tools_list_expose_all_12_tools() {
    let db = init_memory_db().await.expect("init db");
    let manager = Arc::new(AppControlManager::default());
    let srv = AppControlMcpServer::start(db, manager, None)
        .await
        .expect("start mcp");

    // Verify 401/403/202 hardening
    let http = reqwest::Client::new();
    assert_eq!(
        http.post(srv.url())
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.post(srv.url())
            .header("Authorization", format!("Bearer {}", srv.bearer_token()))
            .header("Origin", "https://evil.example")
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let notif = http
        .post(srv.url())
        .header("Authorization", format!("Bearer {}", srv.bearer_token()))
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);
    assert!(notif.text().await.unwrap().is_empty());

    let init = post_mcp(
        srv.port,
        srv.bearer_token(),
        None,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-app");
    assert_eq!(init["result"]["serverInfo"]["version"], env!("CARGO_PKG_VERSION"));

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
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            ..Default::default()
        },
    )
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
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            ..Default::default()
        },
    )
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
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: false,
            ..Default::default()
        },
    )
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
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            ..Default::default()
        },
    )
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
    let acp = Arc::new(AcpSessionManager::default());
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

// ===========================================================================
// Workspace Actions, Guardrails, Redaction & CRUD Integration Tests
// ===========================================================================

struct WorkspaceHarness {
    db: Db,
    _acp: Arc<AcpSessionManager>,
    srv: Arc<AppControlMcpServer>,
    events: Arc<Mutex<Vec<(String, Value)>>>,
    approve_permissions: Arc<AtomicBool>,
}

impl WorkspaceHarness {
    async fn start(enabled: bool, workspace_actions_enabled: bool) -> Self {
        let db = init_memory_db().await.expect("init db");
        save_app_control_config(
            &db,
            AppControlConfig {
                enabled,
                workspace_actions_enabled,
            },
        )
        .await
        .expect("save app control config");

        let acp = Arc::new(AcpSessionManager::default());
        let app_control = Arc::new(AppControlManager::with_timeout(Duration::from_secs(2)));
        let approve_permissions = Arc::new(AtomicBool::new(true));

        let db_cb = db.clone();
        let acp_cb = Arc::clone(&acp);
        let mgr_cb = Arc::clone(&app_control);
        let approve_cb = Arc::clone(&approve_permissions);

        let (sink, events) = RecordingSink::with_responder(move |event, payload| {
            if event == "acp-permission-request" {
                let req_id = payload["requestId"].as_str().unwrap().to_string();
                let approve = approve_cb.load(Ordering::SeqCst);
                let db_inner = db_cb.clone();
                let acp_inner = Arc::clone(&acp_cb);
                tokio::spawn(async move {
                    let opt = if approve {
                        Some("allow".to_string())
                    } else {
                        Some("deny".to_string())
                    };
                    let _ =
                        service::respond_permission(&db_inner, &acp_inner, req_id, opt, None).await;
                });
            } else if event == APP_CONTROL_REQUEST_EVENT {
                let req_id = payload["requestId"].as_str().unwrap().to_string();
                let action = payload["action"].as_str().unwrap().to_string();
                let params = payload["params"].clone();
                let mgr_inner = Arc::clone(&mgr_cb);
                tokio::spawn(async move {
                    let resp = AppControlResponse {
                        ok: true,
                        result: Some(json!({ "action": action, "params": params })),
                        error_code: None,
                        error_message: None,
                    };
                    mgr_inner.respond(&req_id, resp).await;
                });
            }
        });

        let srv = AppControlMcpServer::start_with_acp(
            db.clone(),
            app_control,
            Arc::downgrade(&acp),
            Some(sink),
        )
        .await
        .expect("start mcp with acp");

        Self {
            db,
            _acp: acp,
            srv,
            events,
            approve_permissions,
        }
    }

    async fn call_tool(&self, session_id: Option<&str>, name: &str, args: Value) -> Value {
        post_mcp(
            self.srv.port,
            self.srv.bearer_token(),
            session_id,
            json!({
                "jsonrpc": "2.0",
                "id": 100,
                "method": "tools/call",
                "params": {
                    "name": name,
                    "arguments": args
                }
            }),
        )
        .await
    }

    async fn list_tools(&self) -> Vec<Value> {
        let resp = post_mcp(
            self.srv.port,
            self.srv.bearer_token(),
            None,
            json!({ "jsonrpc": "2.0", "id": 101, "method": "tools/list", "params": {} }),
        )
        .await;
        resp["result"]["tools"]
            .as_array()
            .expect("tools array")
            .clone()
    }

    fn permission_events(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, _)| ev == "acp-permission-request")
            .map(|(_, p)| p.clone())
            .collect()
    }

    fn changed_scopes(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, _)| ev == APP_CONTROL_CHANGED_EVENT)
            .filter_map(|(_, p)| p["scope"].as_str().map(str::to_string))
            .collect()
    }

    fn app_control_requests(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, _)| ev == APP_CONTROL_REQUEST_EVENT)
            .map(|(_, p)| p.clone())
            .collect()
    }

    fn clear_events(&self) {
        self.events.lock().unwrap().clear();
    }
}

#[tokio::test]
async fn app_control_config_workspace_actions_backward_compat_and_persistence() {
    // 1. Legacy JSON without workspaceActionsEnabled deserializes cleanly
    let legacy: AppControlConfig =
        serde_json::from_str(r#"{"enabled": true}"#).expect("legacy json");
    assert!(legacy.enabled);
    assert!(!legacy.workspace_actions_enabled);

    // 2. Serialization uses camelCase workspaceActionsEnabled
    let serialized = serde_json::to_value(AppControlConfig {
        enabled: true,
        workspace_actions_enabled: true,
    })
    .unwrap();
    assert_eq!(serialized["enabled"], true);
    assert_eq!(serialized["workspaceActionsEnabled"], true);

    // 3. Legacy SQLite row without workspaceActionsEnabled loads with false
    let db = init_memory_db().await.expect("init db");
    let now = Utc::now().to_rfc3339();
    query("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(APP_CONTROL_CONFIG_KEY)
        .bind(r#"{"enabled":true}"#)
        .bind(&now)
        .execute(&db)
        .await
        .unwrap();

    let loaded_legacy = load_app_control_config(&db).await;
    assert!(loaded_legacy.enabled);
    assert!(!loaded_legacy.workspace_actions_enabled);

    // 4. Persisting both flags round-trips through SQLite
    let saved = save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();
    assert!(saved.enabled);
    assert!(saved.workspace_actions_enabled);

    let reloaded = load_app_control_config(&db).await;
    assert_eq!(reloaded, saved);
}

#[tokio::test]
async fn workspace_tools_list_gating_and_disabled_blocking() {
    let ui_tools = app_control_tool_definitions();
    let ui_tools = ui_tools.as_array().unwrap();
    let ws_tools = app_control_workspace_tool_definitions();
    let ws_tools = ws_tools.as_array().unwrap();

    // Every registered workspace tool definition must match WORKSPACE_TOOL_NAMES 1:1.
    assert_eq!(ws_tools.len(), WORKSPACE_TOOL_NAMES.len());
    let ws_def_names: std::collections::HashSet<&str> = ws_tools
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    let ws_const_names: std::collections::HashSet<&str> =
        WORKSPACE_TOOL_NAMES.iter().copied().collect();
    assert_eq!(ws_def_names.len(), WORKSPACE_TOOL_NAMES.len());
    assert_eq!(ws_def_names, ws_const_names);

    let expected_ui_count = ui_tools.len();
    let expected_all_count = expected_ui_count + WORKSPACE_TOOL_NAMES.len();

    assert_eq!(
        app_control_tool_definitions_for_config(false)
            .as_array()
            .unwrap()
            .len(),
        expected_ui_count
    );
    assert_eq!(
        app_control_tool_definitions_for_config(true)
            .as_array()
            .unwrap()
            .len(),
        expected_all_count
    );

    let h = WorkspaceHarness::start(true, false).await;

    // 1. workspace_actions_enabled=false -> tools/list exposes only UI tools (no workspace tools)
    let tools_off = h.list_tools().await;
    assert_eq!(tools_off.len(), expected_ui_count);
    let names_off: Vec<&str> = tools_off
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for ws_name in WORKSPACE_TOOL_NAMES {
        assert!(
            !names_off.contains(ws_name),
            "workspace tool {} should be hidden when workspace_actions_enabled=false",
            ws_name
        );
    }

    // 2. Calling a workspace tool while workspace_actions_enabled=false returns WORKSPACE_ACTIONS_DISABLED
    let blocked = h.call_tool(Some("sess-1"), "app_list_sessions", json!({})).await;
    assert_eq!(blocked["result"]["isError"], true);
    let blocked_payload = parse_tool_text(&blocked);
    assert_eq!(blocked_payload["ok"], false);
    assert_eq!(blocked_payload["error"]["code"], "WORKSPACE_ACTIONS_DISABLED");

    // 3. app_get_settings reports workspaceActionsEnabled=false
    let settings_off = h.call_tool(Some("sess-1"), "app_get_settings", json!({})).await;
    assert_eq!(
        parse_tool_text(&settings_off)["data"]["workspaceActionsEnabled"],
        false
    );

    // 4. Enable workspace_actions_enabled -> tools/list exposes all UI + workspace tools
    save_app_control_config(
        &h.db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();

    let tools_on = h.list_tools().await;
    assert_eq!(tools_on.len(), expected_all_count);
    let names: Vec<&str> = tools_on
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for ws_name in WORKSPACE_TOOL_NAMES {
        assert!(names.contains(ws_name), "missing workspace tool {}", ws_name);
    }

    // 5. Workspace tool now succeeds & app_get_settings reports workspaceActionsEnabled=true
    let ok_resp = h.call_tool(Some("sess-1"), "app_list_sessions", json!({})).await;
    assert!(ok_resp["result"].get("isError").is_none());
    assert_eq!(parse_tool_text(&ok_resp)["ok"], true);

    let settings_on = h.call_tool(Some("sess-1"), "app_get_settings", json!({})).await;
    assert_eq!(
        parse_tool_text(&settings_on)["data"]["workspaceActionsEnabled"],
        true
    );

    // 6. Disabling main enabled flag blocks workspace tools with APP_CONTROL_DISABLED
    save_app_control_config(
        &h.db,
        AppControlConfig {
            enabled: false,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();
    let main_disabled = h.call_tool(Some("sess-1"), "app_list_projects", json!({})).await;
    assert_eq!(main_disabled["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&main_disabled)["error"]["code"],
        "APP_CONTROL_DISABLED"
    );
}

#[test]
fn app_set_theme_unlocked_params_and_custom_theme_id_validation() {
    // All unlocked theme parameters together
    let valid_all = validate_tool_params(
        "app_set_theme",
        &json!({
            "theme": "dark",
            "preset": "tokyo-night",
            "accentColor": "violet",
            "fontSize": "comfortable",
            "cornerRadius": "rounded"
        }),
    )
    .expect("valid full theme params");
    assert_eq!(valid_all["preset"], "tokyo-night");
    assert_eq!(valid_all["accentColor"], "violet");
    assert_eq!(valid_all["fontSize"], "comfortable");
    assert_eq!(valid_all["cornerRadius"], "rounded");

    // customThemeId alone (without theme) is allowed
    let valid_custom = validate_tool_params(
        "app_set_theme",
        &json!({ "customThemeId": "custom-ocean_night-1" }),
    )
    .expect("valid customThemeId alone");
    assert_eq!(valid_custom["customThemeId"], "custom-ocean_night-1");
    assert!(valid_custom.get("theme").is_none());

    // Missing both theme and customThemeId is rejected
    assert_eq!(
        validate_tool_params("app_set_theme", &json!({ "preset": "nord" }))
            .unwrap_err()
            .code,
        "INVALID_PARAMS"
    );

    // Invalid preset / accentColor / fontSize / cornerRadius / customThemeId
    for invalid in [
        json!({ "theme": "dark", "preset": "nonexistent-preset" }),
        json!({ "theme": "dark", "accentColor": "magenta" }),
        json!({ "theme": "dark", "fontSize": "huge" }),
        json!({ "theme": "dark", "cornerRadius": "pill" }),
        json!({ "customThemeId": "not-a-custom-id" }),
        json!({ "customThemeId": "custom-ab" }),
    ] {
        assert_eq!(
            validate_tool_params("app_set_theme", &invalid)
                .unwrap_err()
                .code,
            "INVALID_PARAMS",
            "expected INVALID_PARAMS for {}",
            invalid
        );
    }
}

#[tokio::test]
async fn app_navigate_fuzzy_project_and_session_resolution() {
    let h = WorkspaceHarness::start(true, false).await;

    let proj_a = service::create_project(
        &h.db,
        "Helix ACP".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let proj_b = service::create_project(
        &h.db,
        "Mobile Companion".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let sess_a = service::create_session(
        &h.db,
        Some(proj_a.id.clone()),
        "Release Checklist".to_string(),
        None,
    )
    .await
    .unwrap();
    let sess_b = service::create_session(
        &h.db,
        Some(proj_b.id.clone()),
        "Release Checklist".to_string(),
        None,
    )
    .await
    .unwrap();

    // 1. select_project by fuzzy projectName resolves to projectId and strips projectName
    let nav_proj = h
        .call_tool(
            Some(&sess_a.id),
            "app_navigate",
            json!({ "action": "select_project", "projectName": "helix-acp" }),
        )
        .await;
    assert!(nav_proj["result"].get("isError").is_none());
    let reqs = h.app_control_requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0]["params"]["projectId"], proj_a.id);
    assert!(reqs[0]["params"].get("projectName").is_none());

    // 2. Ambiguous session title without projectName returns INVALID_PARAMS
    let ambig = h
        .call_tool(
            Some(&sess_a.id),
            "app_navigate",
            json!({ "action": "focus_session", "sessionId": "Release Checklist" }),
        )
        .await;
    assert_eq!(ambig["result"]["isError"], true);
    assert_eq!(parse_tool_text(&ambig)["error"]["code"], "INVALID_PARAMS");

    // 3. Disambiguating with projectName resolves to the exact sessionId
    h.clear_events();
    let nav_sess = h
        .call_tool(
            Some(&sess_a.id),
            "app_navigate",
            json!({
                "action": "focus_session",
                "sessionId": "release checklist",
                "projectName": "Mobile"
            }),
        )
        .await;
    assert!(nav_sess["result"].get("isError").is_none());
    let reqs2 = h.app_control_requests();
    assert_eq!(reqs2.len(), 1);
    assert_eq!(reqs2[0]["params"]["sessionId"], sess_b.id);
    assert!(reqs2[0]["params"].get("projectName").is_none());

    // 4. Missing project returns NOT_FOUND
    let missing = h
        .call_tool(
            Some(&sess_a.id),
            "app_navigate",
            json!({ "action": "select_project", "projectName": "DoesNotExist" }),
        )
        .await;
    assert_eq!(missing["result"]["isError"], true);
    assert_eq!(parse_tool_text(&missing)["error"]["code"], "NOT_FOUND");
}

#[tokio::test]
async fn sessions_crud_filtering_self_target_and_inline_approvals() {
    let h = WorkspaceHarness::start(true, true).await;

    // Seed an agent, a project, and multiple sessions
    let agent = service::create_agent_connection(
        &h.db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        r#"{"command":"claude"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let proj = service::create_project(
        &h.db,
        "Backend Core".to_string(),
        "Core services".to_string(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();

    let caller = service::create_session(
        &h.db,
        Some(proj.id.clone()),
        "Caller Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let old_sess = service::create_session(
        &h.db,
        Some(proj.id.clone()),
        "Old Migration Plan".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let standalone_sess = service::create_session(
        &h.db,
        None,
        "Quick Scratchpad".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    // Add a message to old_sess for status inspection BEFORE backdating updated_at
    service::create_message(
        &h.db,
        old_sess.id.clone(),
        "user".to_string(),
        "Check migration status".to_string(),
        None,
    )
    .await
    .unwrap();

    // Backdate old_sess by 20 days
    let old_ts = (Utc::now() - ChronoDuration::days(20)).to_rfc3339();
    query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(&old_ts)
        .bind(&old_sess.id)
        .execute(&h.db)
        .await
        .unwrap();

    // 1. app_list_sessions: olderThanDays filter
    let older = h
        .call_tool(
            Some(&caller.id),
            "app_list_sessions",
            json!({ "olderThanDays": 10 }),
        )
        .await;
    let older_data = parse_tool_text(&older)["data"].clone();
    assert_eq!(older_data["totalMatching"], 1);
    assert_eq!(older_data["sessions"][0]["id"], old_sess.id);
    assert_eq!(older_data["sessions"][0]["projectName"], "Backend Core");

    // 2. app_list_sessions: projectName="standalone" and standalone=true
    let stand = h
        .call_tool(
            Some(&caller.id),
            "app_list_sessions",
            json!({ "projectName": "standalone" }),
        )
        .await;
    let stand_data = parse_tool_text(&stand)["data"].clone();
    assert_eq!(stand_data["totalMatching"], 1);
    assert_eq!(stand_data["sessions"][0]["id"], standalone_sess.id);

    let stand_flag = h
        .call_tool(
            Some(&caller.id),
            "app_list_sessions",
            json!({ "standalone": true }),
        )
        .await;
    assert_eq!(parse_tool_text(&stand_flag)["data"]["totalMatching"], 1);

    // 3. app_list_sessions: projectName + query filter
    let queried = h
        .call_tool(
            Some(&caller.id),
            "app_list_sessions",
            json!({ "projectName": "Backend", "query": "Migration" }),
        )
        .await;
    let queried_data = parse_tool_text(&queried)["data"].clone();
    assert_eq!(queried_data["totalMatching"], 1);
    assert_eq!(queried_data["sessions"][0]["id"], old_sess.id);

    // 4. app_get_session_status via fuzzy title + projectName
    let status = h
        .call_tool(
            Some(&caller.id),
            "app_get_session_status",
            json!({ "query": "Old Migration", "projectName": "Backend Core" }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["session"]["id"], old_sess.id);
    assert_eq!(status_data["isRunning"], false);
    assert_eq!(status_data["totalMessageCount"], 1);
    assert_eq!(
        status_data["recentMessages"][0]["content"],
        "Check migration status"
    );

    // 5. app_create_session with projectName + agentName + focus=true
    h.clear_events();
    let created = h
        .call_tool(
            Some(&caller.id),
            "app_create_session",
            json!({
                "projectName": "Backend Core",
                "title": "New Feature Work",
                "agentName": "claude code",
                "focus": true
            }),
        )
        .await;
    let created_data = parse_tool_text(&created)["data"].clone();
    assert_eq!(created_data["session"]["title"], "New Feature Work");
    assert_eq!(created_data["session"]["agentConnectionId"], agent.id);
    assert_eq!(created_data["focused"], true);
    assert!(h.changed_scopes().contains(&"sessions".to_string()));
    let created_id = created_data["session"]["id"].as_str().unwrap().to_string();

    // 6. Self-target blocking (SELF_TARGET_FORBIDDEN) on send_prompt, answer_question, cancel_session, delete_sessions
    for (tool, args) in [
        (
            "app_send_prompt",
            json!({ "sessionId": caller.id, "prompt": "hi" }),
        ),
        (
            "app_answer_question",
            json!({ "sessionId": caller.id, "answer": "yes" }),
        ),
        ("app_cancel_session", json!({ "sessionId": caller.id })),
        ("app_delete_sessions", json!({ "sessionId": caller.id })),
        (
            "app_delete_sessions",
            json!({ "sessionIds": [old_sess.id, caller.id] }),
        ),
    ] {
        let resp = h.call_tool(Some(&caller.id), tool, args).await;
        assert_eq!(resp["result"]["isError"], true, "expected error for {}", tool);
        assert_eq!(
            parse_tool_text(&resp)["error"]["code"],
            "SELF_TARGET_FORBIDDEN",
            "expected SELF_TARGET_FORBIDDEN for {}",
            tool
        );
    }

    // 7. Missing calling_session_id fails closed with PERMISSION_DENIED on approval-gated tools
    let no_ctx = h
        .call_tool(None, "app_cancel_session", json!({ "sessionId": old_sess.id }))
        .await;
    assert_eq!(no_ctx["result"]["isError"], true);
    assert_eq!(parse_tool_text(&no_ctx)["error"]["code"], "PERMISSION_DENIED");

    // 8. app_cancel_session: deny -> PERMISSION_DENIED; allow -> cancelled=true (and only allow_once/reject_once options)
    h.clear_events();
    h.approve_permissions.store(false, Ordering::SeqCst);
    let cancel_denied = h
        .call_tool(
            Some(&caller.id),
            "app_cancel_session",
            json!({ "sessionId": old_sess.id, "reason": "stuck" }),
        )
        .await;
    assert_eq!(cancel_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&cancel_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    let perm_evs = h.permission_events();
    assert_eq!(perm_evs.len(), 1);
    let kinds: Vec<&str> = perm_evs[0]["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, vec!["allow_once", "reject_once"]);

    h.approve_permissions.store(true, Ordering::SeqCst);
    let cancel_ok = h
        .call_tool(
            Some(&caller.id),
            "app_cancel_session",
            json!({ "sessionId": old_sess.id }),
        )
        .await;
    assert!(cancel_ok["result"].get("isError").is_none());
    assert_eq!(parse_tool_text(&cancel_ok)["data"]["cancelled"], true);

    // 9. app_delete_sessions: single delete with denial leaves session intact
    h.approve_permissions.store(false, Ordering::SeqCst);
    let del_denied = h
        .call_tool(
            Some(&caller.id),
            "app_delete_sessions",
            json!({ "sessionId": created_id }),
        )
        .await;
    assert_eq!(del_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&del_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    assert!(service::get_session(&h.db, created_id.clone()).await.is_ok());

    // 10. app_delete_sessions: bulk delete (deduplicated) shows ONE inline approval card and deletes all targets
    h.clear_events();
    h.approve_permissions.store(true, Ordering::SeqCst);
    let bulk_del = h
        .call_tool(
            Some(&caller.id),
            "app_delete_sessions",
            json!({
                "sessionIds": [old_sess.id, standalone_sess.id, created_id, old_sess.id],
                "reason": "cleanup"
            }),
        )
        .await;
    assert!(bulk_del["result"].get("isError").is_none());
    let bulk_data = parse_tool_text(&bulk_del)["data"].clone();
    assert_eq!(bulk_data["deletedCount"], 3);
    assert_eq!(h.permission_events().len(), 1);
    assert_eq!(h.permission_events()[0]["rawInput"]["count"], 3);
    assert!(service::get_session(&h.db, old_sess.id).await.is_err());
    assert!(service::get_session(&h.db, standalone_sess.id).await.is_err());
    assert!(service::get_session(&h.db, created_id).await.is_err());
    // Caller session remains intact
    assert!(service::get_session(&h.db, caller.id).await.is_ok());
}

#[tokio::test]
async fn projects_crud_and_delete_approval_denial() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();

    // 1. Create project
    let create_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "create",
                "name": "Alpha Service",
                "description": "Initial desc",
                "workingDir": "C:/dev/alpha",
                "memoryEnabled": true
            }),
        )
        .await;
    assert!(create_resp["result"].get("isError").is_none());
    let created = parse_tool_text(&create_resp)["data"]["project"].clone();
    let proj_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["name"], "Alpha Service");
    assert_eq!(created["workingDir"], "C:/dev/alpha");
    assert!(h.changed_scopes().contains(&"projects".to_string()));

    // 2. List projects with query
    let list_resp = h
        .call_tool(
            Some(&caller.id),
            "app_list_projects",
            json!({ "query": "alpha" }),
        )
        .await;
    let list_data = parse_tool_text(&list_resp)["data"].clone();
    assert_eq!(list_data["total"], 1);
    assert_eq!(list_data["projects"][0]["id"], proj_id);

    // 3. Update & update_config
    let upd_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update",
                "projectName": "Alpha Service",
                "name": "Alpha Service v2",
                "description": "Updated desc"
            }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&upd_resp)["data"]["project"]["name"],
        "Alpha Service v2"
    );

    let cfg_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update_config",
                "projectId": proj_id,
                "memoryEnabled": false,
                "mcpServerIds": ["mcp-1"]
            }),
        )
        .await;
    let cfg_proj = parse_tool_text(&cfg_resp)["data"]["project"].clone();
    assert_eq!(cfg_proj["memoryEnabled"], false);
    assert_eq!(cfg_proj["memoryProvider"], "none");
    assert_eq!(cfg_proj["mcpServerIds"], json!(["mcp-1"]));

    // 4. Delete denied -> PERMISSION_DENIED and project persists
    h.approve_permissions.store(false, Ordering::SeqCst);
    let del_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({ "action": "delete", "projectId": proj_id }),
        )
        .await;
    assert_eq!(del_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&del_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    assert_eq!(service::list_projects(&h.db).await.unwrap().len(), 1);

    // 5. Delete approved -> project removed
    h.approve_permissions.store(true, Ordering::SeqCst);
    let del_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({ "action": "delete", "projectId": proj_id, "reason": "archived" }),
        )
        .await;
    assert!(del_ok["result"].get("isError").is_none());
    assert_eq!(
        parse_tool_text(&del_ok)["data"]["deletedProject"]["id"],
        proj_id
    );
    assert!(service::list_projects(&h.db).await.unwrap().is_empty());
}

#[tokio::test]
async fn custom_themes_crud_apply_and_delete_approval() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();

    // 1. Save custom theme
    let save_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_custom_theme",
            json!({
                "action": "save",
                "themeId": "custom-midnight-gold",
                "name": "Midnight Gold",
                "polarity": "dark",
                "basePresetId": "midnight-slate",
                "overrides": {
                    "background": "222 47% 8%",
                    "primary": "42 92% 55%"
                }
            }),
        )
        .await;
    assert!(save_resp["result"].get("isError").is_none());
    let saved = parse_tool_text(&save_resp)["data"]["theme"].clone();
    assert_eq!(saved["id"], "custom-midnight-gold");
    assert_eq!(saved["name"], "Midnight Gold");
    assert!(h.changed_scopes().contains(&"themes".to_string()));

    // 2. List custom themes
    let list_resp = h
        .call_tool(
            Some(&caller.id),
            "app_list_custom_themes",
            json!({ "query": "gold" }),
        )
        .await;
    let list_data = parse_tool_text(&list_resp)["data"].clone();
    assert_eq!(list_data["total"], 1);
    assert_eq!(list_data["themes"][0]["id"], "custom-midnight-gold");

    // 3. Apply custom theme dispatches app_set_theme with customThemeId
    h.clear_events();
    let apply_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_custom_theme",
            json!({ "action": "apply", "name": "Midnight Gold" }),
        )
        .await;
    assert!(apply_resp["result"].get("isError").is_none());
    assert_eq!(parse_tool_text(&apply_resp)["data"]["applied"], true);
    let reqs = h.app_control_requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0]["action"], "app_set_theme");
    assert_eq!(reqs[0]["params"]["customThemeId"], "custom-midnight-gold");

    // 4. Delete denied -> PERMISSION_DENIED and theme stays
    h.approve_permissions.store(false, Ordering::SeqCst);
    let del_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_custom_theme",
            json!({ "action": "delete", "themeId": "custom-midnight-gold" }),
        )
        .await;
    assert_eq!(del_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&del_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    assert_eq!(service::get_custom_themes(&h.db).await.len(), 1);

    // 5. Delete approved -> theme deleted
    h.approve_permissions.store(true, Ordering::SeqCst);
    let del_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_custom_theme",
            json!({ "action": "delete", "themeId": "custom-midnight-gold" }),
        )
        .await;
    assert!(del_ok["result"].get("isError").is_none());
    assert!(service::get_custom_themes(&h.db).await.is_empty());
}

#[tokio::test]
async fn backend_settings_secret_redaction_updates_and_privilege_escalation_blocking() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();

    // Store a vault secret reference in memory config
    let mut mem_cfg = MemoryConfig::default();
    mem_cfg.hindsight_api_key = "{{secret:hindsight-api-key}}".to_string();
    save_memory_config(&h.db, &mem_cfg).await.unwrap();

    // 1. app_get_backend_settings redacts hindsightApiKey
    let get_resp = h
        .call_tool(Some(&caller.id), "app_get_backend_settings", json!({}))
        .await;
    assert!(get_resp["result"].get("isError").is_none());
    let get_text = get_resp.to_string();
    assert!(
        !get_text.contains("hindsight-api-key"),
        "secret reference leaked in app_get_backend_settings"
    );
    let get_data = parse_tool_text(&get_resp)["data"].clone();
    assert!(get_data["terminal"]["availableShells"].is_array());
    assert_eq!(get_data["memory"]["hindsightApiKey"], REDACTED_SECRET);

    // 2. app_update_backend_settings persists terminal, storageRetention, browser, memory
    let upd_resp = h
        .call_tool(
            Some(&caller.id),
            "app_update_backend_settings",
            json!({
                "terminal": { "preferredShell": "pwsh" },
                "storageRetention": { "enabled": true, "retentionDays": 45 },
                "browser": { "enabled": true, "headless": false, "allowedDomains": ["example.com"] },
                "memory": { "autoRetain": false, "maxRecallItems": 12 }
            }),
        )
        .await;
    assert!(upd_resp["result"].get("isError").is_none());
    let upd_text = upd_resp.to_string();
    assert!(!upd_text.contains("hindsight-api-key"));
    assert!(h.changed_scopes().contains(&"settings".to_string()));

    // Verify persistence in DB (including that existing API key was preserved)
    assert_eq!(
        service::get_terminal_config(&h.db).await.preferred_shell,
        "pwsh"
    );
    let storage = service::get_storage_retention_config(&h.db).await;
    assert!(storage.enabled);
    assert_eq!(storage.retention_days, 45);
    let browser = service::get_browser_config(&h.db).await;
    assert!(browser.enabled);
    assert!(!browser.headless);
    assert_eq!(browser.allowed_domains, vec!["example.com"]);
    let reloaded_mem = load_memory_config(&h.db).await;
    assert!(!reloaded_mem.auto_retain);
    assert_eq!(reloaded_mem.max_recall_items, 12);
    assert_eq!(
        reloaded_mem.hindsight_api_key,
        "{{secret:hindsight-api-key}}"
    );

    // 3. Privilege escalation attempts are blocked with PERMISSION_DENIED
    for forbidden_payload in [
        json!({ "appControl": { "enabled": true } }),
        json!({ "app_control": { "enabled": true } }),
        json!({ "secretsAccess": { "enabled": true } }),
        json!({ "secrets_access": { "enabled": true } }),
        json!({ "memory": { "hindsightApiKey": "sk-attacker" } }),
    ] {
        let resp = h
            .call_tool(
                Some(&caller.id),
                "app_update_backend_settings",
                forbidden_payload.clone(),
            )
            .await;
        assert_eq!(
            resp["result"]["isError"], true,
            "expected error for {}",
            forbidden_payload
        );
        assert_eq!(
            parse_tool_text(&resp)["error"]["code"],
            "PERMISSION_DENIED",
            "expected PERMISSION_DENIED for {}",
            forbidden_payload
        );
    }
}

#[tokio::test]
async fn macros_and_project_skills_crud_with_delete_approval() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();
    let proj = service::create_project(
        &h.db,
        "Docs Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Create & update chat macro
    let create_macro = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({
                "kind": "macro",
                "action": "create",
                "trigger": "review",
                "description": "Code review prompt",
                "template": "Please review the diff carefully."
            }),
        )
        .await;
    assert!(create_macro["result"].get("isError").is_none());
    let macro_id = parse_tool_text(&create_macro)["data"]["macro"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let upd_macro = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({
                "kind": "macro",
                "action": "update",
                "id": macro_id,
                "description": "Updated review prompt"
            }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&upd_macro)["data"]["macro"]["description"],
        "Updated review prompt"
    );

    // 2. Create & update project skill
    let create_skill = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({
                "kind": "project_skill",
                "action": "create",
                "projectName": "Docs Project",
                "name": "Style Guide",
                "content": "Always use concise headings."
            }),
        )
        .await;
    assert!(create_skill["result"].get("isError").is_none());
    let skill_id = parse_tool_text(&create_skill)["data"]["projectSkill"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let upd_skill = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({
                "kind": "project_skill",
                "action": "update",
                "id": skill_id,
                "content": "Use concise headings and active voice."
            }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&upd_skill)["data"]["projectSkill"]["content"],
        "Use concise headings and active voice."
    );

    // 3. List macros & skills
    let listed = h
        .call_tool(
            Some(&caller.id),
            "app_list_macros_and_skills",
            json!({ "projectId": proj.id }),
        )
        .await;
    let listed_data = parse_tool_text(&listed)["data"].clone();
    assert_eq!(listed_data["macros"].as_array().unwrap().len(), 1);
    assert_eq!(listed_data["projectSkills"].as_array().unwrap().len(), 1);

    // 4. Delete macro: denied -> PERMISSION_DENIED; approved -> deleted
    h.approve_permissions.store(false, Ordering::SeqCst);
    let del_macro_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({ "kind": "macro", "action": "delete", "id": macro_id }),
        )
        .await;
    assert_eq!(del_macro_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&del_macro_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let del_macro_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({ "kind": "macro", "action": "delete", "id": macro_id }),
        )
        .await;
    assert!(del_macro_ok["result"].get("isError").is_none());

    // 5. Delete project skill with approval
    let del_skill_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_macro_or_skill",
            json!({ "kind": "project_skill", "action": "delete", "id": skill_id }),
        )
        .await;
    assert!(del_skill_ok["result"].get("isError").is_none());
    assert!(h.changed_scopes().contains(&"macros".to_string()));
}

#[tokio::test]
async fn mcp_servers_and_agents_crud_secret_redaction_and_inline_approvals() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();
    let proj = service::create_project(
        &h.db,
        "Integrations".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // --- MCP Servers ---
    // 1. Create denied -> PERMISSION_DENIED, not persisted
    h.approve_permissions.store(false, Ordering::SeqCst);
    let mcp_create_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "create",
                "name": "linear",
                "transport": "stdio",
                "config": {
                    "command": "npx",
                    "args": ["-y", "@linear/mcp"],
                    "env": { "LINEAR_API_KEY": "lin_secret_xyz" }
                }
            }),
        )
        .await;
    assert_eq!(mcp_create_denied["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&mcp_create_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    assert!(service::list_mcp_servers(&h.db).await.unwrap().is_empty());

    // 2. Create approved -> secrets redacted in approval card, response, and list
    h.clear_events();
    h.approve_permissions.store(true, Ordering::SeqCst);
    let mcp_create_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "create",
                "name": "linear",
                "transport": "http",
                "config": {
                    "url": "https://mcp.linear.app",
                    "headers": { "Authorization": "Bearer lin_secret_xyz" },
                    "env": { "LINEAR_API_KEY": "lin_secret_xyz" }
                },
                "enabledByDefault": true
            }),
        )
        .await;
    assert!(mcp_create_ok["result"].get("isError").is_none());
    assert!(!mcp_create_ok.to_string().contains("lin_secret_xyz"));
    let perm_evs = h.permission_events();
    assert_eq!(perm_evs.len(), 1);
    assert!(!perm_evs[0].to_string().contains("lin_secret_xyz"));
    let mcp_id = parse_tool_text(&mcp_create_ok)["data"]["mcpServer"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mcp_list = h
        .call_tool(Some(&caller.id), "app_list_mcp_servers", json!({}))
        .await;
    assert!(!mcp_list.to_string().contains("lin_secret_xyz"));
    let mcp_item = &parse_tool_text(&mcp_list)["data"]["mcpServers"][0];
    assert_eq!(
        mcp_item["config"]["headers"]["Authorization"],
        REDACTED_SECRET
    );
    assert_eq!(
        mcp_item["config"]["env"]["LINEAR_API_KEY"],
        REDACTED_SECRET
    );

    // 3. assign_project assigns without approval card
    h.clear_events();
    let assign_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "assign_project",
                "projectId": proj.id,
                "mcpServerIds": ["linear"]
            }),
        )
        .await;
    assert!(assign_resp["result"].get("isError").is_none());
    assert!(h.permission_events().is_empty());
    assert_eq!(
        parse_tool_text(&assign_resp)["data"]["project"]["mcpServerIds"],
        json!([mcp_id])
    );

    // 4. Update MCP server enforces inline approval (deny then allow)
    h.approve_permissions.store(false, Ordering::SeqCst);
    let mcp_upd_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({ "action": "update", "serverId": mcp_id, "name": "linear-prod" }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&mcp_upd_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let mcp_upd_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({ "action": "update", "serverId": mcp_id, "name": "linear-prod" }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&mcp_upd_ok)["data"]["mcpServer"]["name"],
        "linear-prod"
    );

    // 5. Delete MCP server enforces inline approval (deny then allow)
    h.approve_permissions.store(false, Ordering::SeqCst);
    let mcp_del_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({ "action": "delete", "serverId": mcp_id }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&mcp_del_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let mcp_del_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({ "action": "delete", "serverId": mcp_id }),
        )
        .await;
    assert!(mcp_del_ok["result"].get("isError").is_none());
    assert!(service::list_mcp_servers(&h.db).await.unwrap().is_empty());

    // --- Agent Connections ---
    // 6. Create agent denied -> PERMISSION_DENIED
    h.approve_permissions.store(false, Ordering::SeqCst);
    let agent_create_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({
                "action": "create",
                "name": "Custom Agent",
                "transport": "stdio",
                "config": {
                    "command": "my-agent",
                    "env": { "ANTHROPIC_API_KEY": "sk-ant-secret-456" }
                }
            }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&agent_create_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );
    assert!(service::list_agent_connections(&h.db)
        .await
        .unwrap()
        .is_empty());

    // 7. Create agent approved -> secrets redacted in approval card, response, and app_list_agents
    h.clear_events();
    h.approve_permissions.store(true, Ordering::SeqCst);
    let agent_create_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({
                "action": "create",
                "name": "Custom Agent",
                "transport": "stdio",
                "config": {
                    "command": "my-agent",
                    "env": { "ANTHROPIC_API_KEY": "sk-ant-secret-456" }
                },
                "setDefault": true
            }),
        )
        .await;
    assert!(agent_create_ok["result"].get("isError").is_none());
    assert!(!agent_create_ok.to_string().contains("sk-ant-secret-456"));
    let agent_perm_evs = h.permission_events();
    assert_eq!(agent_perm_evs.len(), 1);
    assert!(!agent_perm_evs[0].to_string().contains("sk-ant-secret-456"));
    let agent_id = parse_tool_text(&agent_create_ok)["data"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let agent_list = h
        .call_tool(Some(&caller.id), "app_list_agents", json!({}))
        .await;
    assert!(!agent_list.to_string().contains("sk-ant-secret-456"));
    let agent_item = &parse_tool_text(&agent_list)["data"]["agents"][0];
    assert_eq!(agent_item["isDefault"], true);
    assert_eq!(
        agent_item["config"]["env"]["ANTHROPIC_API_KEY"],
        REDACTED_SECRET
    );

    // 8. Update agent enforces inline approval (deny then allow)
    h.approve_permissions.store(false, Ordering::SeqCst);
    let agent_upd_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({ "action": "update", "agentId": agent_id, "name": "Custom Agent v2" }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&agent_upd_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let agent_upd_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({ "action": "update", "agentId": agent_id, "name": "Custom Agent v2" }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&agent_upd_ok)["data"]["agent"]["name"],
        "Custom Agent v2"
    );

    // 9. Delete agent enforces inline approval (deny then allow)
    h.approve_permissions.store(false, Ordering::SeqCst);
    let agent_del_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({ "action": "delete", "agentId": agent_id }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&agent_del_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let agent_del_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_agent",
            json!({ "action": "delete", "agentId": agent_id }),
        )
        .await;
    assert!(agent_del_ok["result"].get("isError").is_none());
    assert!(service::list_agent_connections(&h.db)
        .await
        .unwrap()
        .is_empty());
    assert!(h.changed_scopes().contains(&"agents".to_string()));
}

#[tokio::test]
async fn app_control_mcp_oauth_list_connect_and_disconnect() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    // Spin up a tiny mock OAuth authorization server
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let base_bg = mock_base.clone();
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
                let mut content_len = 0usize;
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
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if content_len > 0 {
                    let mut buf = vec![0u8; content_len];
                    let _ = reader.read_exact(&mut buf).await;
                }
                let (status, body) = match (method.as_str(), target.as_str()) {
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
                    ("POST", "/register") => (201, json!({"client_id": "app-ctrl-client"}).to_string()),
                    _ => (404, "{}".to_string()),
                };
                let raw = format!(
                    "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                );
                let stream_ref = reader.into_inner();
                let _ = stream_ref.write_all(raw.as_bytes()).await;
                let _ = stream_ref.flush().await;
            });
        }
    });

    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "OAuth Caller".to_string(), None)
        .await
        .unwrap();

    // Create an OAuth HTTP MCP server via app_manage_mcp_server
    h.approve_permissions.store(true, Ordering::SeqCst);
    let created = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "create",
                "name": "cloudflare-oauth",
                "transport": "http",
                "config": {
                    "url": format!("{}/mcp", mock_base),
                    "headers": {},
                    "oauth": {
                        "enabled": true,
                        "clientSecret": "super_secret_oauth_val"
                    }
                }
            }),
        )
        .await;
    let created_data = parse_tool_text(&created);
    assert_eq!(created_data["ok"], json!(true));
    assert_eq!(created_data["data"]["mcpServer"]["oauthEnabled"], json!(true));
    assert!(!created.to_string().contains("super_secret_oauth_val"));
    let server_id = created_data["data"]["mcpServer"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // app_list_mcp_servers includes oauthEnabled + oauthStatus
    let listed = h
        .call_tool(
            Some(&caller.id),
            "app_list_mcp_servers",
            json!({ "query": "cloudflare-oauth" }),
        )
        .await;
    let listed_data = parse_tool_text(&listed);
    let srv_item = &listed_data["data"]["mcpServers"][0];
    assert_eq!(srv_item["oauthEnabled"], json!(true));
    assert_eq!(srv_item["oauthStatus"]["status"], json!("not_connected"));

    // connect_oauth starts discovery + DCR and returns authorizationUrl
    let connect_res = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "connect_oauth",
                "serverId": server_id
            }),
        )
        .await;
    let connect_data = parse_tool_text(&connect_res);
    assert_eq!(connect_data["ok"], json!(true));
    assert_eq!(connect_data["data"]["action"], json!("connect_oauth"));
    let auth_url = connect_data["data"]["authorizationUrl"]
        .as_str()
        .expect("authorizationUrl");
    assert!(auth_url.starts_with(&format!("{}/authorize?", mock_base)));

    // disconnect_oauth enforces inline approval (deny then allow)
    h.approve_permissions.store(false, Ordering::SeqCst);
    let disc_denied = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "disconnect_oauth",
                "serverId": server_id
            }),
        )
        .await;
    assert_eq!(
        parse_tool_text(&disc_denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    h.approve_permissions.store(true, Ordering::SeqCst);
    let disc_ok = h
        .call_tool(
            Some(&caller.id),
            "app_manage_mcp_server",
            json!({
                "action": "disconnect_oauth",
                "serverId": server_id
            }),
        )
        .await;
    assert_eq!(parse_tool_text(&disc_ok)["ok"], json!(true));
    assert_eq!(
        parse_tool_text(&disc_ok)["data"]["action"],
        json!("disconnect_oauth")
    );
}

#[test]
fn captain_tools_registry_schema_and_param_validation() {
    let cap_defs = captain_tool_definitions();
    let cap_arr = cap_defs.as_array().expect("captain tool definitions array");

    // 1. Captain tool definitions match CAPTAIN_TOOL_NAMES 1:1 with no duplicates
    assert_eq!(cap_arr.len(), CAPTAIN_TOOL_NAMES.len());
    let def_names: std::collections::HashSet<&str> = cap_arr
        .iter()
        .map(|t| t["name"].as_str().expect("tool name"))
        .collect();
    let const_names: std::collections::HashSet<&str> =
        CAPTAIN_TOOL_NAMES.iter().copied().collect();
    assert_eq!(def_names.len(), CAPTAIN_TOOL_NAMES.len());
    assert_eq!(def_names, const_names);
    assert!(def_names.contains("captain_manage_workstream"));
    assert!(def_names.contains("captain_delegate_to_project"));

    // Captain tools must not leak into general workspace or UI tool registries
    assert!(!WORKSPACE_TOOL_NAMES.contains(&"captain_manage_workstream"));
    assert!(!WORKSPACE_TOOL_NAMES.contains(&"captain_delegate_to_project"));
    let ui_defs = app_control_tool_definitions();
    let ui_names: std::collections::HashSet<&str> = ui_defs
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(!ui_names.contains("captain_manage_workstream"));
    assert!(!ui_names.contains("captain_delegate_to_project"));

    // 2. Verify captain_manage_workstream JSON schema shape
    let manage_def = cap_arr
        .iter()
        .find(|t| t["name"].as_str() == Some("captain_manage_workstream"))
        .expect("captain_manage_workstream schema");
    let schema = &manage_def["inputSchema"];
    assert_eq!(schema["required"], json!(["action"]));
    assert_eq!(
        schema["properties"]["action"]["enum"],
        json!([
            "dismiss_workstream",
            "restore_workstream",
            "set_workstream_status"
        ])
    );
    assert_eq!(
        schema["properties"]["status"]["enum"],
        json!(["ready", "merged", "failed"])
    );
    assert_eq!(schema["properties"]["sessionIds"]["maxItems"], json!(100));

    // 3. Valid parameter combinations
    for valid in [
        json!({ "action": "dismiss_workstream", "sessionId": "ws-1" }),
        json!({ "action": "dismiss_workstream", "sessionIds": ["ws-1", "ws-2"] }),
        json!({ "action": "restore_workstream", "sessionId": "ws-1" }),
        json!({ "action": "restore_workstream", "sessionIds": ["ws-1", "ws-2"] }),
        json!({ "action": "set_workstream_status", "sessionId": "ws-1", "status": "ready" }),
        json!({ "action": "set_workstream_status", "sessionId": "ws-1", "status": "merged" }),
        json!({ "action": "set_workstream_status", "sessionIds": ["ws-1", "ws-2"], "status": "failed" }),
    ] {
        assert!(
            validate_tool_params("captain_manage_workstream", &valid).is_ok(),
            "expected valid params for {}",
            valid
        );
    }

    // 4. Invalid parameter combinations
    let too_many_ids: Vec<String> = (0..101).map(|i| format!("ws-{}", i)).collect();
    for invalid in [
        json!({}),
        json!({ "action": "delete_workstream", "sessionId": "ws-1" }),
        json!({ "action": "dismiss_workstream" }),
        json!({ "action": "dismiss_workstream", "sessionIds": [] }),
        json!({ "action": "dismiss_workstream", "sessionIds": [""] }),
        json!({ "action": "dismiss_workstream", "sessionIds": [123] }),
        json!({ "action": "dismiss_workstream", "sessionIds": too_many_ids }),
        json!({ "action": "set_workstream_status", "sessionId": "ws-1" }),
        json!({ "action": "set_workstream_status", "sessionId": "ws-1", "status": "archived" }),
        json!({ "action": "dismiss_workstream", "sessionId": "ws-1", "extra": true }),
    ] {
        assert_eq!(
            validate_tool_params("captain_manage_workstream", &invalid)
                .unwrap_err()
                .code,
            "INVALID_PARAMS",
            "expected INVALID_PARAMS for {}",
            invalid
        );
    }
}

#[test]
fn captain_tool_registry_and_delegate_to_project_validation() {
    let cap_tools = captain_tool_definitions();
    let cap_tools = cap_tools.as_array().expect("captain tool definitions array");

    // Every registered Captain tool definition must match CAPTAIN_TOOL_NAMES 1:1.
    assert_eq!(cap_tools.len(), CAPTAIN_TOOL_NAMES.len());
    let def_names: std::collections::HashSet<&str> = cap_tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    let const_names: std::collections::HashSet<&str> =
        CAPTAIN_TOOL_NAMES.iter().copied().collect();
    assert_eq!(def_names.len(), CAPTAIN_TOOL_NAMES.len());
    assert_eq!(def_names, const_names);
    assert!(def_names.contains("captain_delegate_to_project"));

    // Valid parameter combinations for captain_delegate_to_project
    assert!(validate_tool_params(
        "captain_delegate_to_project",
        &json!({
            "projectId": "proj-1",
            "goal": "Implement OAuth callback",
            "title": "OAuth Callback",
            "focus": "Keep token storage encrypted"
        })
    )
    .is_ok());
    assert!(validate_tool_params(
        "captain_delegate_to_project",
        &json!({
            "projectName": "Alpha",
            "task": "Fix flaky integration test"
        })
    )
    .is_ok());

    // Missing projectId/projectName
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({ "goal": "No project specified" })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );

    // Missing goal/task
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({ "projectId": "proj-1" })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );

    // Unknown key rejected
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({
                "projectId": "proj-1",
                "goal": "Do work",
                "unknownField": true
            })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );

    // Oversized goal, title, focus rejected
    let long_goal = "a".repeat(32_001);
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({ "projectId": "proj-1", "goal": long_goal })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
    let long_title = "t".repeat(161);
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({ "projectId": "proj-1", "goal": "ok", "title": long_title })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
    let long_focus = "f".repeat(1_001);
    assert_eq!(
        validate_tool_params(
            "captain_delegate_to_project",
            &json!({ "projectId": "proj-1", "goal": "ok", "focus": long_focus })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
}
