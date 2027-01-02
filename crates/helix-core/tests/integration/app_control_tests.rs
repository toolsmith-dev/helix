use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Notify};

use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};

use helix_core::app_control::mcp::{
    app_control_tool_definitions, app_control_tool_definitions_for_config,
    app_control_workspace_tool_definitions, captain_tool_definitions, validate_tool_params,
    AppControlMcpServer, WORKSPACE_TOOL_NAMES,
};
use helix_core::captain::{
    list_captain_workstreams, list_pending_captain_events, persist_pending_captain_event,
    CaptainChildEventKind, CaptainPendingChildEvent, CaptainWorkstreamState, CAPTAIN_TOOL_NAMES,
};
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
    self, resolve_app_control_mcp_descriptor, AcpSessionManager, CachedAcpSession,
    PendingPermission, TurnMetricInput,
};
use helix_core::terminal::{save_terminal_config, TerminalConfig};
use helix_core::worker::CreateSessionWorkerOptions;
use helix_core::worker_nodes::{
    create_worker_node, UpsertWorkerNodeInput, WORKER_KIND_REMOTE_HELIX,
};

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
            "app_send_prompt",
            json!({ "sessionId": caller.id, "prompt": "hi", "interrupt": true }),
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

    // Durable Captain pending events for the cancelled session must be cleared through
    // the app-control Stop surface (`ctx.db`), not just the in-memory buffer.
    let durable_event = CaptainPendingChildEvent {
        captain_session_id: old_sess.id.clone(),
        child_session_id: "durable-child".to_string(),
        child_title: "Durable Child".to_string(),
        project_id: old_sess.project_id.clone(),
        project_name: None,
        worktree_branch: None,
        event_kind: CaptainChildEventKind::TurnCompleted,
        summary: Some("pending before app_cancel_session".to_string()),
        timestamp: Utc::now().to_rfc3339(),
        requeue_on_loop_guard: false,
    };
    persist_pending_captain_event(&h.db, &durable_event)
        .await
        .expect("persist durable captain event");
    assert_eq!(
        list_pending_captain_events(&h.db, Some(&old_sess.id), false)
            .await
            .expect("list pending before cancel")
            .len(),
        1
    );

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
    assert!(
        list_pending_captain_events(&h.db, Some(&old_sess.id), false)
            .await
            .expect("list pending after cancel")
            .is_empty(),
        "app_cancel_session must clear durable Captain pending events"
    );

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
async fn agent_authored_prompts_persist_render_markdown_metadata() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        r#"{"command":"claude"}"#.to_string(),
        None,
    )
    .await
    .unwrap();
    let caller = service::create_session(
        &h.db,
        None,
        "Captain Caller".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    // app_create_session persists its prompt as a markdown-rendered visible user message.
    let created = h
        .call_tool(
            Some(&caller.id),
            "app_create_session",
            json!({
                "title": "Markdown child task",
                "agentId": agent.id,
                "prompt": "## Task\n\n**Investigate** `SessionView`\n\n1. First step\n2. Second step"
            }),
        )
        .await;
    assert!(
        created["result"].get("isError").is_none(),
        "app_create_session should succeed: {}",
        created
    );
    let created_data = parse_tool_text(&created)["data"].clone();
    let child_id = created_data["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let child_msgs = service::list_messages_for_session(&h.db, child_id.clone())
        .await
        .unwrap();
    let child_user_msg = child_msgs
        .iter()
        .find(|m| m.role == "user")
        .expect("app_create_session prompt must be persisted as a user message");
    assert_eq!(child_user_msg.visibility, "visible");
    let child_meta: Value = serde_json::from_str(
        child_user_msg
            .metadata_json
            .as_deref()
            .expect("prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(child_meta["renderMarkdown"], json!(true));

    // app_send_prompt persists its prompt with the same flag.
    let target = service::create_session(
        &h.db,
        None,
        "Existing Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let sent = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "**Follow up** with `details`"
            }),
        )
        .await;
    assert!(
        sent["result"].get("isError").is_none(),
        "app_send_prompt should succeed: {}",
        sent
    );
    let target_msgs = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let sent_user_msg = target_msgs
        .iter()
        .rev()
        .find(|m| m.role == "user")
        .expect("app_send_prompt must persist a user message");
    assert_eq!(sent_user_msg.visibility, "visible");
    let sent_meta: Value = serde_json::from_str(
        sent_user_msg
            .metadata_json
            .as_deref()
            .expect("prompt metadata_json"),
    )
    .unwrap();
    assert_eq!(sent_meta["renderMarkdown"], json!(true));

    // app_answer_question persists its answer (including custom free-form text) with the flag.
    let answered = h
        .call_tool(
            Some(&caller.id),
            "app_answer_question",
            json!({
                "sessionId": target.id,
                "answer": "**Use** `cargo test`"
            }),
        )
        .await;
    assert!(
        answered["result"].get("isError").is_none(),
        "app_answer_question should succeed: {}",
        answered
    );
    let target_msgs = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let answer_msg = target_msgs
        .iter()
        .rev()
        .find(|m| m.role == "user" && m.content.contains("cargo test"))
        .expect("app_answer_question must persist a user answer message");
    assert_eq!(answer_msg.visibility, "visible");
    let answer_meta: Value = serde_json::from_str(
        answer_msg
            .metadata_json
            .as_deref()
            .expect("answer metadata_json"),
    )
    .unwrap();
    assert_eq!(answer_meta["renderMarkdown"], json!(true));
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

#[test]
fn app_manage_project_schema_properties_all_pass_allowlist() {
    let tools = app_control_workspace_tool_definitions();
    let manage_project = tools
        .as_array()
        .expect("workspace tools array")
        .iter()
        .find(|t| t["name"] == "app_manage_project")
        .expect("app_manage_project tool definition");
    let props = manage_project["inputSchema"]["properties"]
        .as_object()
        .expect("app_manage_project inputSchema.properties");

    for (key, schema) in props {
        let mut args = serde_json::Map::new();
        args.insert("action".to_string(), json!("update"));
        if key != "action" {
            let sample = match schema["type"].as_str() {
                Some("boolean") => json!(true),
                Some("array") => json!([]),
                _ => json!("sample"),
            };
            args.insert(key.clone(), sample);
        }
        let res = validate_tool_params("app_manage_project", &Value::Object(args));
        assert!(
            res.is_ok(),
            "app_manage_project schema property '{}' was rejected by validate_tool_params: {:?}",
            key,
            res.err()
        );
    }
}

#[tokio::test]
async fn app_manage_project_mcp_worktree_base_branch_lifecycle_and_validation() {
    let h = WorkspaceHarness::start(true, true).await;
    let caller = service::create_session(&h.db, None, "Caller".to_string(), None)
        .await
        .unwrap();

    // 1. create with worktreeBaseBranch: "develop" persists cleanly through full MCP dispatch
    let create_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "create",
                "name": "Worktree Base Project",
                "workingDir": "C:/dev/wt-base",
                "worktreeBaseBranch": "develop"
            }),
        )
        .await;
    assert!(
        create_resp["result"].get("isError").is_none(),
        "create failed: {}",
        create_resp
    );
    let created = parse_tool_text(&create_resp)["data"]["project"].clone();
    let proj_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["worktreeBaseBranch"], json!("develop"));
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch
            .as_deref(),
        Some("develop")
    );

    // 2. update with worktreeBaseBranch: "origin/release" updates cleanly
    let update_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update",
                "projectId": proj_id,
                "worktreeBaseBranch": "origin/release"
            }),
        )
        .await;
    assert!(
        update_resp["result"].get("isError").is_none(),
        "update failed: {}",
        update_resp
    );
    let updated = parse_tool_text(&update_resp)["data"]["project"].clone();
    assert_eq!(updated["worktreeBaseBranch"], json!("origin/release"));
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch
            .as_deref(),
        Some("origin/release")
    );

    // 3. update with invalid git ref fails with git ref validation error (NOT Unknown or disallowed parameter)
    let bad_update_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update",
                "projectId": proj_id,
                "worktreeBaseBranch": "--upload-pack=evil"
            }),
        )
        .await;
    assert_eq!(bad_update_resp["result"]["isError"], true);
    let bad_update_err = parse_tool_text(&bad_update_resp)["error"].clone();
    assert_eq!(bad_update_err["code"], "INVALID_PARAMS");
    let bad_update_msg = bad_update_err["message"].as_str().unwrap_or("");
    assert!(
        !bad_update_msg.contains("Unknown or disallowed parameter"),
        "expected git ref validation error, got: {}",
        bad_update_msg
    );
    assert!(
        bad_update_msg.contains("Invalid worktree base branch")
            || bad_update_msg.contains("cannot start with '-'"),
        "unexpected validation error message: {}",
        bad_update_msg
    );
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch
            .as_deref(),
        Some("origin/release"),
        "stored worktree_base_branch must remain unchanged after rejected update"
    );

    // 4. update_config with invalid git ref fails with git ref validation error and leaves stored value unchanged
    let bad_cfg_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update_config",
                "projectId": proj_id,
                "worktreeBaseBranch": "--upload-pack=evil"
            }),
        )
        .await;
    assert_eq!(bad_cfg_resp["result"]["isError"], true);
    let bad_cfg_err = parse_tool_text(&bad_cfg_resp)["error"].clone();
    assert_eq!(bad_cfg_err["code"], "INVALID_PARAMS");
    let bad_cfg_msg = bad_cfg_err["message"].as_str().unwrap_or("");
    assert!(
        !bad_cfg_msg.contains("Unknown or disallowed parameter"),
        "expected git ref validation error, got: {}",
        bad_cfg_msg
    );
    assert!(
        bad_cfg_msg.contains("Invalid worktree base branch")
            || bad_cfg_msg.contains("cannot start with '-'"),
        "unexpected validation error message: {}",
        bad_cfg_msg
    );
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch
            .as_deref(),
        Some("origin/release"),
        "stored worktree_base_branch must remain unchanged after rejected update_config"
    );

    // 5. update_config with worktreeBaseBranch: null clears back to None
    let clear_null_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update_config",
                "projectId": proj_id,
                "worktreeBaseBranch": null
            }),
        )
        .await;
    assert!(
        clear_null_resp["result"].get("isError").is_none(),
        "clear via null failed: {}",
        clear_null_resp
    );
    let cleared_null = parse_tool_text(&clear_null_resp)["data"]["project"].clone();
    assert!(cleared_null["worktreeBaseBranch"].is_null());
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch,
        None
    );

    // 6. Set again via update_config, then clear via empty string ""
    let set_again_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update_config",
                "projectId": proj_id,
                "worktreeBaseBranch": "release/v2"
            }),
        )
        .await;
    assert!(
        set_again_resp["result"].get("isError").is_none(),
        "set via update_config failed: {}",
        set_again_resp
    );
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch
            .as_deref(),
        Some("release/v2")
    );

    let clear_empty_resp = h
        .call_tool(
            Some(&caller.id),
            "app_manage_project",
            json!({
                "action": "update_config",
                "projectId": proj_id,
                "worktreeBaseBranch": ""
            }),
        )
        .await;
    assert!(
        clear_empty_resp["result"].get("isError").is_none(),
        "clear via empty string failed: {}",
        clear_empty_resp
    );
    let cleared_empty = parse_tool_text(&clear_empty_resp)["data"]["project"].clone();
    assert!(cleared_empty["worktreeBaseBranch"].is_null());
    assert_eq!(
        service::get_project(&h.db, proj_id.clone())
            .await
            .unwrap()
            .worktree_base_branch,
        None
    );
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

// ===========================================================================
// Captain Session Control (Issue #216) Backend Tests
// ===========================================================================

fn sample_captain_config_options() -> Vec<SessionConfigOption> {
    vec![
        SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: "claude-sonnet-4".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "claude-sonnet-4".to_string(),
                    name: "Sonnet 4".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "claude-opus-4".to_string(),
                    name: "Opus 4".to_string(),
                    description: None,
                    group: None,
                },
            ],
        },
        SessionConfigOption {
            id: "mode".to_string(),
            name: "Mode".to_string(),
            category: Some("mode".to_string()),
            kind: "select".to_string(),
            current_value: "default".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "default".to_string(),
                    name: "Default".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "plan".to_string(),
                    name: "Plan".to_string(),
                    description: None,
                    group: None,
                },
            ],
        },
        SessionConfigOption {
            id: "thought_level".to_string(),
            name: "Thought level".to_string(),
            category: Some("thought_level".to_string()),
            kind: "select".to_string(),
            current_value: "medium".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "low".to_string(),
                    name: "Low".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "medium".to_string(),
                    name: "Medium".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "high".to_string(),
                    name: "High".to_string(),
                    description: None,
                    group: None,
                },
            ],
        },
    ]
}

async fn seed_captain_and_child(
    h: &WorkspaceHarness,
    agent_id: &str,
    project_id: Option<String>,
    title: &str,
) -> (
    helix_core::models::Session,
    helix_core::models::Session,
) {
    let captain = service::create_session_with_worker_and_kind(
        &h.db,
        project_id.clone(),
        "Captain Under Test".to_string(),
        Some(agent_id.to_string()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let child = service::create_session(
        &h.db,
        project_id,
        title.to_string(),
        Some(agent_id.to_string()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&h.db)
        .await
        .unwrap();
    let child = service::get_session(&h.db, child.id).await.unwrap();
    (captain, child)
}

#[derive(Clone)]
struct PromptGate {
    started: Arc<Notify>,
    release: Arc<Notify>,
}

#[derive(Default)]
struct MockCompletionTransport {
    reject_config: bool,
    prompts: Option<Arc<Mutex<Vec<String>>>>,
    prompt_gate: Option<PromptGate>,
}

#[async_trait]
impl Transport for MockCompletionTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        self.request_response_with_handlers(request, Box::new(|_| {}), None, None)
            .await
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let parsed: Value = serde_json::from_str(&request).unwrap_or(Value::Null);
        let req_id = parsed
            .get("id")
            .and_then(|id| id.as_u64())
            .unwrap_or(1);
        let method = parsed
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("");

        if method == "session/set_config_option" {
            if self.reject_config {
                return Ok(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {
                        "code": -32000,
                        "message": "Rejected by mock agent"
                    }
                })
                .to_string());
            }
            let config_id = parsed
                .get("params")
                .and_then(|p| p.get("configId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let value = parsed
                .get("params")
                .and_then(|p| p.get("value"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut options = sample_captain_config_options();
            let normalized = config_id.replace('_', "").to_ascii_lowercase();
            for opt in &mut options {
                let opt_id = opt.id.replace('_', "").to_ascii_lowercase();
                let matches = opt_id == normalized
                    || (normalized == "effort"
                        && matches!(opt_id.as_str(), "thoughtlevel" | "effortlevel"));
                if matches {
                    opt.current_value = value.to_string();
                }
            }
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "configOptions": options }
            })
            .to_string());
        }

        let prompt_text = parsed
            .get("params")
            .and_then(|p| p.get("prompt"))
            .and_then(|arr| arr.as_array())
            .and_then(|arr| arr.first())
            .and_then(|block| block.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();
        if method == "session/prompt" {
            if let Some(prompts) = &self.prompts {
                if let Ok(mut guard) = prompts.lock() {
                    guard.push(prompt_text.clone());
                }
            }
            if let Some(gate) = &self.prompt_gate {
                gate.started.notify_one();
                gate.release.notified().await;
            }
        }

        if prompt_text.contains("errcredits") {
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32000,
                    "message": "AI credits balance is too low to continue"
                }
            })
            .to_string());
        }

        let (text, stop_reason) = if prompt_text.contains("credits") {
            (
                "AI credits balance is too low to continue",
                "end_turn",
            )
        } else if prompt_text.contains("quota please") {
            (
                "You have exceeded your quota for this plan.",
                "end_turn",
            )
        } else if prompt_text.contains("keywords") {
            (
                "The docs explain rate limit handling, tool error recovery, and quota limit policies.",
                "end_turn",
            )
        } else if prompt_text.contains("cancel") {
            ("", "cancelled")
        } else if prompt_text.contains("/compact") {
            ("Context compacted successfully.", "end_turn")
        } else {
            ("Normal completion", "end_turn")
        };

        if !text.is_empty() {
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-mock-session",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": text }
                    }
                }
            })
            .to_string();
            on_notification(notification);
        }

        Ok(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "stopReason": stop_reason }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

async fn insert_mock_cached_session(h: &WorkspaceHarness, agent_id: &str, session_id: &str) {
    insert_mock_cached_session_custom(
        h,
        agent_id,
        session_id,
        Vec::new(),
        MockCompletionTransport::default(),
    )
    .await;
}

async fn insert_mock_cached_session_custom(
    h: &WorkspaceHarness,
    agent_id: &str,
    session_id: &str,
    config_options: Vec<SessionConfigOption>,
    transport: MockCompletionTransport,
) {
    let client = Arc::new(AcpClient::from_transport(Arc::new(transport)));
    h._acp.sessions.lock().await.insert(
        session_id.to_string(),
        CachedAcpSession {
            agent_id: agent_id.to_string(),
            client,
            acp_session_id: "acp-mock-session".to_string(),
            config_options,
            context_sent: true,
            needs_context_reinjection: false,
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
            supports_session_list: false,
            supports_session_load: false,
            supports_session_resume: false,
            supports_session_fork: false,
            working_dir: std::env::temp_dir()
                .join(format!("helix-app-control-test-{}", session_id))
                .to_string_lossy()
                .to_string(),
            last_activity: Arc::new(Mutex::new(std::time::Instant::now())),
        },
    );
}

#[tokio::test]
async fn session_status_exposes_resolved_config_completion_and_pending_actions() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Config Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Config Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        Some("allow_all".to_string()),
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent.id,
        Some(project.id.clone()),
        "Config Child",
    )
    .await;
    query("UPDATE sessions SET pending_context_mode = 'compacted' WHERE id = ?")
        .bind(&child.id)
        .execute(&h.db)
        .await
        .unwrap();
    let child = service::get_session(&h.db, child.id.clone()).await.unwrap();

    service::record_turn_metric(
        &h.db,
        TurnMetricInput {
            session_id: child.id.clone(),
            project_id: Some(project.id.clone()),
            agent_connection_id: Some(agent.id.clone()),
            agent_name: Some(agent.name.clone()),
            model_id: Some("claude-sonnet-4".to_string()),
            steps: 2,
            llm_ms: 120,
            tool_ms: 10,
            ttft_ms: Some(40),
            input_tokens: 100,
            output_tokens: 25,
            cached_read_tokens: 0,
            total_tokens: 125,
            context_used: Some(2500),
            context_size: Some(10000),
            created_at: None,
        },
    )
    .await
    .unwrap();

    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    assert!(
        status["result"].get("isError").is_none(),
        "status failed: {}",
        status
    );
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["resolvedMode"], "default");
    assert_eq!(data["thoughtLevel"], "medium");
    assert_eq!(data["effortLevel"], "medium");
    assert_eq!(data["contextMode"], "compacted");
    assert_eq!(data["contextPercent"], 25);
    assert_eq!(data["permissionPolicy"], "allow_all");
    assert_eq!(data["session"]["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["session"]["resolvedMode"], "default");
    assert_eq!(data["session"]["contextMode"], "compacted");
    let config_options = data["configOptions"].as_array().expect("configOptions array");
    assert_eq!(config_options.len(), 3);
    let model_option = config_options
        .iter()
        .find(|o| o["id"] == "model")
        .expect("model option");
    assert_eq!(model_option["currentValue"], "claude-sonnet-4");
    assert_eq!(model_option["options"].as_array().unwrap().len(), 2);
    assert_eq!(data["completionState"], "idle");
    assert!(data["completionError"].is_null());
    assert!(data["failureCategory"].is_null());
    assert_eq!(data["pendingActionType"], "none");
    assert!(data["pendingActionId"].is_null());

    // Pending ask_question -> pendingActionType=question with message id.
    let question_message = service::create_message(
        &h.db,
        child.id.clone(),
        "tool".to_string(),
        json!({
            "name": "ask_question",
            "questions": [{ "question": "Proceed with deployment?" }]
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();
    let question_status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let question_data = parse_tool_text(&question_status)["data"].clone();
    assert_eq!(question_data["pendingActionType"], "question");
    assert_eq!(question_data["pendingActionId"], question_message.id);
    assert!(question_data["pendingQuestions"].is_object());

    // Pending permission takes precedence with its requestId.
    let (tx, _rx) = oneshot::channel::<Option<String>>();
    h._acp.pending_permissions.lock().await.insert(
        "perm-123".to_string(),
        PendingPermission {
            session_id: child.id.clone(),
            project_id: Some(project.id.clone()),
            tool_name: "bash".to_string(),
            event_payload: json!({
                "requestId": "perm-123",
                "sessionId": child.id,
                "title": "Run shell command"
            }),
            created_at: Utc::now(),
            tx,
        },
    );
    let permission_status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let permission_data = parse_tool_text(&permission_status)["data"].clone();
    assert_eq!(permission_data["pendingActionType"], "permission");
    assert_eq!(permission_data["pendingActionId"], "perm-123");
    assert_eq!(permission_data["pendingPermissionCount"], 1);

    // Completed state persists and is reflected in status + session row.
    service::record_session_completion(&h._acp, &h.db, &child.id, "completed", None, None).await;
    let completed_status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let completed_data = parse_tool_text(&completed_status)["data"].clone();
    assert_eq!(completed_data["completionState"], "completed");
    assert!(completed_data["completionError"].is_null());
    assert!(completed_data["failureCategory"].is_null());
    let persisted = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert_eq!(persisted.completion_state.as_deref(), Some("completed"));
}

#[tokio::test]
async fn set_session_config_option_validates_and_updates_status_and_lists() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Configurable Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Configurable Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent.id,
        Some(project.id.clone()),
        "Configurable Child",
    )
    .await;
    let unrelated = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Unrelated Session".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();

    // Set by display name -> canonical model id.
    let set_model = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert!(
        set_model["result"].get("isError").is_none(),
        "set model failed: {}",
        set_model
    );
    let model_data = parse_tool_text(&set_model)["data"].clone();
    assert_eq!(model_data["configId"], "model");
    assert_eq!(model_data["value"], "claude-opus-4");
    assert_eq!(model_data["resolvedModel"], "claude-opus-4");
    let model_opt = model_data["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "model")
        .expect("model option in response");
    assert_eq!(model_opt["currentValue"], "claude-opus-4");

    // Idle session: override stored in memory without a live ACP process.
    assert!(!h._acp.sessions.lock().await.contains_key(&child.id));
    {
        let overrides = h._acp.session_config_overrides.lock().await;
        assert_eq!(
            overrides
                .get(&child.id)
                .and_then(|m| m.get("model"))
                .map(String::as_str),
            Some("claude-opus-4")
        );
    }

    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["resolvedModel"], "claude-opus-4");
    assert_eq!(status_data["session"]["resolvedModel"], "claude-opus-4");

    // Mode + thought (via 'effort' alias) + contextMode.
    let set_mode = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "mode", "value": "plan" }),
        )
        .await;
    assert!(set_mode["result"].get("isError").is_none());
    let mode_data = parse_tool_text(&set_mode)["data"].clone();
    assert_eq!(mode_data["resolvedMode"], "plan");

    let set_thought = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "effort", "value": "high" }),
        )
        .await;
    assert!(
        set_thought["result"].get("isError").is_none(),
        "set effort failed: {}",
        set_thought
    );
    let thought_data = parse_tool_text(&set_thought)["data"].clone();
    assert_eq!(thought_data["configId"], "thought_level");
    assert_eq!(thought_data["value"], "high");
    assert_eq!(thought_data["thoughtLevel"], "high");
    assert_eq!(thought_data["effortLevel"], "high");

    let set_context = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "contextMode", "value": "compacted" }),
        )
        .await;
    assert!(
        set_context["result"].get("isError").is_none(),
        "set contextMode failed: {}",
        set_context
    );
    let context_data = parse_tool_text(&set_context)["data"].clone();
    assert_eq!(context_data["configId"], "contextMode");
    assert_eq!(context_data["value"], "compacted");
    assert_eq!(context_data["contextMode"], "compacted");

    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["resolvedModel"], "claude-opus-4");
    assert_eq!(status_data["resolvedMode"], "plan");
    assert_eq!(status_data["thoughtLevel"], "high");
    assert_eq!(status_data["effortLevel"], "high");
    assert_eq!(status_data["contextMode"], "compacted");
    let child_row = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert_eq!(child_row.pending_context_mode.as_deref(), Some("compacted"));

    // R1: app_list_sessions child summaries include resolved model/mode.
    let listed = h
        .call_tool(
            Some(&captain.id),
            "app_list_sessions",
            json!({ "childrenOnly": true }),
        )
        .await;
    let listed_data = parse_tool_text(&listed)["data"].clone();
    let listed_child = listed_data["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .find(|s| s["id"] == child.id)
        .expect("child should be listed");
    assert_eq!(listed_child["resolvedModel"], "claude-opus-4");
    assert_eq!(listed_child["resolvedMode"], "plan");

    // Edge cases: unknown configId, invalid enum value, non-child, non-Captain caller, no caller.
    let unknown = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "bogus", "value": "x" }),
        )
        .await;
    assert_eq!(unknown["result"]["isError"], true);
    let unknown_payload = parse_tool_text(&unknown);
    assert_eq!(unknown_payload["error"]["code"], "INVALID_PARAMS");
    assert!(unknown_payload["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("Unknown config option"));

    let bad_mode = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "mode", "value": "yolo" }),
        )
        .await;
    assert_eq!(bad_mode["result"]["isError"], true);
    let bad_mode_payload = parse_tool_text(&bad_mode);
    assert_eq!(bad_mode_payload["error"]["code"], "INVALID_PARAMS");
    assert!(bad_mode_payload["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("Valid values"));

    let bad_context = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "contextMode", "value": "weird" }),
        )
        .await;
    assert_eq!(bad_context["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&bad_context)["error"]["code"],
        "INVALID_PARAMS"
    );

    let non_child = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": unrelated.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert_eq!(non_child["result"]["isError"], true);
    let non_child_payload = parse_tool_text(&non_child);
    assert_eq!(non_child_payload["error"]["code"], "PERMISSION_DENIED");
    assert!(non_child_payload["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("not a child"));

    let standard_caller = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Standard Caller".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let standard_target = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Standard Target".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&standard_caller.id)
        .bind(&standard_target.id)
        .execute(&h.db)
        .await
        .unwrap();
    let non_captain = h
        .call_tool(
            Some(&standard_caller.id),
            "app_set_session_config_option",
            json!({ "sessionId": standard_target.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert_eq!(non_captain["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&non_captain)["error"]["code"],
        "PERMISSION_DENIED"
    );

    let no_context = h
        .call_tool(
            None,
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert_eq!(no_context["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&no_context)["error"]["code"],
        "PERMISSION_DENIED"
    );
}

#[tokio::test]
async fn get_session_config_options_returns_agent_catalog_and_empty_fallback() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Catalog Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Catalog Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent.id,
        Some(project.id.clone()),
        "Catalog Child",
    )
    .await;

    let catalog = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_config_options",
            json!({ "sessionId": child.id }),
        )
        .await;
    assert!(
        catalog["result"].get("isError").is_none(),
        "catalog failed: {}",
        catalog
    );
    let data = parse_tool_text(&catalog)["data"].clone();
    assert_eq!(data["sessionId"], child.id);
    assert_eq!(data["agentConnectionId"], agent.id);
    assert_eq!(data["agentName"], "Catalog Agent");
    assert_eq!(
        data["availableModels"],
        json!(["claude-sonnet-4", "claude-opus-4"])
    );
    assert_eq!(data["availableModes"], json!(["default", "plan"]));
    assert_eq!(data["configOptions"].as_array().unwrap().len(), 3);
    assert_eq!(data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["resolvedMode"], "default");
    assert_eq!(data["thoughtLevel"], "medium");
    assert_eq!(data["effortLevel"], "medium");
    assert_eq!(data["permissionPolicy"], "ask");
    let context_modes = data["contextModeOptions"].as_array().unwrap();
    assert!(context_modes.iter().any(|m| m == "compacted"));
    assert!(context_modes.iter().any(|m| m == "fresh"));

    // Agent without probed options -> graceful empty catalog.
    let unprobed_agent = service::create_agent_connection(
        &h.db,
        "Unprobed Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let unprobed_session = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Unprobed Child".to_string(),
        Some(unprobed_agent.id.clone()),
    )
    .await
    .unwrap();
    let unprobed_catalog = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_config_options",
            json!({ "sessionId": unprobed_session.id }),
        )
        .await;
    assert!(unprobed_catalog["result"].get("isError").is_none());
    let unprobed_data = parse_tool_text(&unprobed_catalog)["data"].clone();
    assert_eq!(unprobed_data["configOptions"], json!([]));
    assert_eq!(unprobed_data["availableModels"], json!([]));
    assert_eq!(unprobed_data["availableModes"], json!([]));
    assert!(unprobed_data["resolvedModel"].is_null());
}

#[tokio::test]
async fn list_agents_includes_available_models_modes_and_config_options() {
    let h = WorkspaceHarness::start(true, true).await;
    let probed_agent = service::create_agent_connection(
        &h.db,
        "Probed Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let unprobed_agent = service::create_agent_connection(
        &h.db,
        "Unprobed Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(probed_agent.id.clone(), sample_captain_config_options());

    let resp = h.call_tool(None, "app_list_agents", json!({})).await;
    assert!(resp["result"].get("isError").is_none());
    let agents_data = parse_tool_text(&resp)["data"]["agents"]
        .as_array()
        .expect("agents array")
        .clone();
    let probed_item = agents_data
        .iter()
        .find(|a| a["id"] == probed_agent.id)
        .expect("probed agent");
    assert_eq!(
        probed_item["availableModels"],
        json!(["claude-sonnet-4", "claude-opus-4"])
    );
    assert_eq!(probed_item["availableModes"], json!(["default", "plan"]));
    assert_eq!(probed_item["configOptions"].as_array().unwrap().len(), 3);
    let unprobed_item = agents_data
        .iter()
        .find(|a| a["id"] == unprobed_agent.id)
        .expect("unprobed agent");
    assert_eq!(unprobed_item["availableModels"], json!([]));
    assert_eq!(unprobed_item["availableModes"], json!([]));
    assert_eq!(unprobed_item["configOptions"], json!([]));
}

#[tokio::test]
async fn create_session_validates_config_and_persists_resolved_values() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Create Config Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Create Config Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &h.db,
        Some(project.id.clone()),
        "Create Config Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let before_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions")
        .fetch_one(&h.db)
        .await
        .unwrap();

    // Invalid model is rejected up-front via MCP isError and creates no session.
    let bad_model = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Bad Model Child",
                "model": "does-not-exist"
            }),
        )
        .await;
    assert_eq!(bad_model["result"]["isError"], true, "bad model: {}", bad_model);
    let bad_model_payload = parse_tool_text(&bad_model);
    assert_eq!(bad_model_payload["error"]["code"], "INVALID_PARAMS");
    assert!(bad_model_payload["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("Invalid value"));
    let after_bad_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions")
        .fetch_one(&h.db)
        .await
        .unwrap();
    assert_eq!(before_count, after_bad_count);

    let bad_mode = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Bad Mode Child",
                "mode": "yolo"
            }),
        )
        .await;
    assert_eq!(bad_mode["result"]["isError"], true);
    assert_eq!(parse_tool_text(&bad_mode)["error"]["code"], "INVALID_PARAMS");

    let bad_thought = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Bad Thought Child",
                "thoughtLevel": "extreme"
            }),
        )
        .await;
    assert_eq!(bad_thought["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&bad_thought)["error"]["code"],
        "INVALID_PARAMS"
    );

    let bad_context = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Bad Context Child",
                "contextMode": "sideways"
            }),
        )
        .await;
    assert_eq!(bad_context["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&bad_context)["error"]["code"],
        "INVALID_PARAMS"
    );

    let valid = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Configured Child",
                "model": "Opus 4",
                "mode": "plan",
                "thoughtLevel": "high",
                "effortLevel": "high",
                "contextMode": "recent"
            }),
        )
        .await;
    assert!(
        valid["result"].get("isError").is_none(),
        "valid create failed: {}",
        valid
    );
    let data = parse_tool_text(&valid)["data"].clone();
    assert_eq!(data["session"]["parentSessionId"], captain.id);
    assert_eq!(data["session"]["resolvedModel"], "claude-opus-4");
    assert_eq!(data["session"]["resolvedMode"], "plan");
    assert_eq!(data["session"]["thoughtLevel"], "high");
    assert_eq!(data["session"]["effortLevel"], "high");
    assert_eq!(data["session"]["contextMode"], "recent");
    assert_eq!(data["resolvedModel"], "claude-opus-4");
    assert_eq!(data["resolvedMode"], "plan");
    assert_eq!(data["thoughtLevel"], "high");
    assert_eq!(data["effortLevel"], "high");
    assert_eq!(data["contextMode"], "recent");
    let response_options = data["configOptions"].as_array().expect("configOptions");
    let response_model = response_options
        .iter()
        .find(|o| o["id"] == "model")
        .expect("model option");
    assert_eq!(response_model["currentValue"], "claude-opus-4");
    let response_mode = response_options
        .iter()
        .find(|o| o["id"] == "mode")
        .expect("mode option");
    assert_eq!(response_mode["currentValue"], "plan");
    let response_thought = response_options
        .iter()
        .find(|o| o["id"] == "thought_level")
        .expect("thought option");
    assert_eq!(response_thought["currentValue"], "high");

    let created_id = data["session"]["id"].as_str().unwrap().to_string();
    let child_row = service::get_session(&h.db, created_id.clone()).await.unwrap();
    assert_eq!(child_row.resolved_model.as_deref(), Some("claude-opus-4"));
    assert_eq!(child_row.resolved_mode.as_deref(), Some("plan"));
    assert_eq!(child_row.resolved_thought_level.as_deref(), Some("high"));
    assert_eq!(child_row.resolved_effort_level.as_deref(), Some("high"));
    assert_eq!(child_row.pending_context_mode.as_deref(), Some("recent"));
    {
        let overrides = h._acp.session_config_overrides.lock().await;
        let child_overrides = overrides
            .get(&created_id)
            .expect("create-time overrides stored");
        assert_eq!(
            child_overrides.get("model").map(String::as_str),
            Some("claude-opus-4")
        );
        assert_eq!(
            child_overrides.get("mode").map(String::as_str),
            Some("plan")
        );
        assert_eq!(
            child_overrides.get("thought_level").map(String::as_str),
            Some("high")
        );
    }

    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": created_id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["resolvedModel"], "claude-opus-4");
    assert_eq!(status_data["resolvedMode"], "plan");
    assert_eq!(status_data["thoughtLevel"], "high");
    assert_eq!(status_data["effortLevel"], "high");
    assert_eq!(status_data["contextMode"], "recent");

    // effortLevel alias alone works.
    let alias_create = h
        .call_tool(
            Some(&captain.id),
            "app_create_session",
            json!({
                "projectId": project.id,
                "agentId": agent.id,
                "title": "Alias Child",
                "effortLevel": "low"
            }),
        )
        .await;
    assert!(
        alias_create["result"].get("isError").is_none(),
        "alias create failed: {}",
        alias_create
    );
    let alias_data = parse_tool_text(&alias_create)["data"].clone();
    assert_eq!(alias_data["session"]["effortLevel"], "low");
    assert_eq!(alias_data["session"]["thoughtLevel"], "low");
}

#[tokio::test]
async fn credits_and_quota_failures_are_classified_on_status_and_live_state() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Completion Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let session = service::create_session(
        &h.db,
        None,
        "Completion Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    insert_mock_cached_session(&h, &agent.id, &session.id).await;

    // Normal turn -> completed.
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "normal please".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "completed");
    assert!(data["completionError"].is_null());
    assert!(data["failureCategory"].is_null());

    // A normal answer that merely discusses quota policy stays completed.
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "discuss quota policy".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "completed");
    assert_eq!(data["failureCategory"], Value::Null);

    // A normal reply containing "rate limit", "tool error", and "quota limit"
    // must stay completed (no broad substring classification of assistant text).
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "keywords please".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "completed");
    assert!(data["completionError"].is_null());
    assert_eq!(data["failureCategory"], Value::Null);
    let persisted = service::get_session(&h.db, session.id.clone()).await.unwrap();
    assert_eq!(persisted.completion_state.as_deref(), Some("completed"));
    assert!(persisted.completion_error.is_none());
    assert!(persisted.failure_category.is_none());

    // Credits message in assistant text -> credits_exceeded / credits.
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "credits please".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "credits_exceeded");
    assert_eq!(data["failureCategory"], "credits");
    assert!(data["completionError"]
        .as_str()
        .unwrap_or("")
        .contains("AI credits balance is too low to continue"));
    let live = service::get_session_live_state(&h._acp, session.id.clone())
        .await
        .expect("live state after completion");
    assert_eq!(live.completion_state.as_deref(), Some("credits_exceeded"));
    assert_eq!(live.failure_category.as_deref(), Some("credits"));
    assert!(live
        .completion_error
        .unwrap_or_default()
        .contains("AI credits balance is too low"));
    let persisted = service::get_session(&h.db, session.id.clone()).await.unwrap();
    assert_eq!(persisted.completion_state.as_deref(), Some("credits_exceeded"));
    assert_eq!(persisted.failure_category.as_deref(), Some("credits"));

    // Quota message -> quota_exceeded / quota.
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "quota please".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "quota_exceeded");
    assert_eq!(data["failureCategory"], "quota");
    assert!(data["completionError"]
        .as_str()
        .unwrap_or("")
        .to_lowercase()
        .contains("quota"));

    // Cancelled turn -> cancelled / user_cancel.
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "cancel please".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "cancelled");
    assert_eq!(data["failureCategory"], "user_cancel");
    assert!(data["completionError"].is_null());

    // Prompt error branch -> credits_exceeded / credits/error populated.
    let err = service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "errcredits please".to_string(),
        None,
    )
    .await;
    assert!(err.is_err(), "error branch should return Err");
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "credits_exceeded");
    assert_eq!(data["failureCategory"], "credits");
    assert!(data["completionError"]
        .as_str()
        .unwrap_or("")
        .contains("AI credits balance is too low to continue"));
    let persisted = service::get_session(&h.db, session.id.clone()).await.unwrap();
    assert_eq!(persisted.completion_state.as_deref(), Some("credits_exceeded"));
    assert_eq!(persisted.failure_category.as_deref(), Some("credits"));
    assert!(persisted
        .completion_error
        .unwrap_or_default()
        .contains("AI credits balance is too low"));
}

#[tokio::test]
async fn manage_session_supports_compact_and_switch_agent_in_same_worktree() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent_a = service::create_agent_connection(
        &h.db,
        "Agent Alpha".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let agent_b = service::create_agent_connection(
        &h.db,
        "Agent Beta".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent_a.id.clone(), sample_captain_config_options());
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Switch Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent_a.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent_a.id,
        Some(project.id.clone()),
        "Switch Child",
    )
    .await;
    let unrelated = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Unrelated Session".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    let non_captain_caller = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Non-Captain Caller".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    let non_captain_child = service::create_session(
        &h.db,
        Some(project.id.clone()),
        "Non-Captain Child".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&non_captain_caller.id)
        .bind(&non_captain_child.id)
        .execute(&h.db)
        .await
        .unwrap();
    let worktree_branch = "feat/keep-worktree-branch".to_string();
    let worktree_path = std::env::temp_dir()
        .join("helix-switch-agent-worktree")
        .to_string_lossy()
        .to_string();
    query("UPDATE sessions SET worktree_branch = ?, worktree_path = ? WHERE id = ?")
        .bind(&worktree_branch)
        .bind(&worktree_path)
        .bind(&child.id)
        .execute(&h.db)
        .await
        .unwrap();

    // Compact unsupported by agent -> ACTION_FAILED.
    h._acp.probed_available_commands.lock().await.insert(
        agent_a.id.clone(),
        vec![helix_core::acp::protocol::AvailableCommand {
            name: "plan".to_string(),
            description: String::new(),
            input_hint: None,
        }],
    );
    let compact = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": child.id }),
        )
        .await;
    assert_eq!(compact["result"]["isError"], true);
    let compact_payload = parse_tool_text(&compact);
    assert_eq!(compact_payload["error"]["code"], "ACTION_FAILED");
    let compact_message = compact_payload["error"]["message"]
        .as_str()
        .unwrap_or("");
    assert!(
        compact_message.contains("does not advertise /compact support."),
        "expected unsupported /compact error, got: {}",
        compact_message
    );
    assert!(!compact_message.contains("Missing command"));

    // Compact/switch_agent are Captain child-scoped: non-child targets are rejected.
    let non_child_compact = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": unrelated.id }),
        )
        .await;
    assert_eq!(non_child_compact["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&non_child_compact)["error"]["code"],
        "PERMISSION_DENIED"
    );
    let non_child_switch = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({
                "action": "switch_agent",
                "sessionId": unrelated.id,
                "agentConnectionId": agent_b.id
            }),
        )
        .await;
    assert_eq!(non_child_switch["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&non_child_switch)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // Non-Captain callers cannot mutate even their own child sessions.
    let non_captain_compact = h
        .call_tool(
            Some(&non_captain_caller.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": non_captain_child.id }),
        )
        .await;
    assert_eq!(non_captain_compact["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&non_captain_compact)["error"]["code"],
        "PERMISSION_DENIED"
    );
    let non_captain_switch = h
        .call_tool(
            Some(&non_captain_caller.id),
            "app_manage_session",
            json!({
                "action": "switch_agent",
                "sessionId": non_captain_child.id,
                "agentConnectionId": agent_b.id
            }),
        )
        .await;
    assert_eq!(non_captain_switch["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&non_captain_switch)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // Compact cannot target the calling session itself.
    let self_compact = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": captain.id }),
        )
        .await;
    assert_eq!(self_compact["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&self_compact)["error"]["code"],
        "SELF_TARGET_FORBIDDEN"
    );

    // switch_agent to the same agent is rejected.
    let same_agent = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({
                "action": "switch_agent",
                "sessionId": child.id,
                "agentConnectionId": agent_a.id
            }),
        )
        .await;
    assert_eq!(same_agent["result"]["isError"], true);
    assert_eq!(
        parse_tool_text(&same_agent)["error"]["code"],
        "INVALID_PARAMS"
    );

    // switch_agent keeps the worktree and takes over with handoff context.
    let switched = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({
                "action": "switch_agent",
                "sessionId": child.id,
                "agentConnectionId": agent_b.id,
                "contextMode": "recent"
            }),
        )
        .await;
    assert!(
        switched["result"].get("isError").is_none(),
        "switch_agent failed: {}",
        switched
    );
    let data = parse_tool_text(&switched)["data"].clone();
    assert_eq!(data["ok"], true);
    assert_eq!(data["action"], "switch_agent");
    assert_eq!(data["agentConnectionId"], agent_b.id);
    assert_eq!(data["agentName"], "Agent Beta");
    assert_eq!(data["session"]["agentConnectionId"], agent_b.id);
    assert_eq!(data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["session"]["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["worktreeBranch"], worktree_branch);
    assert_eq!(data["worktreePath"], worktree_path);
    assert_eq!(data["session"]["worktreeBranch"], worktree_branch);
    assert_eq!(data["session"]["worktreePath"], worktree_path);
    assert_eq!(data["contextMode"], "recent");
    let handoff_message_id = data["handoffMessageId"]
        .as_str()
        .expect("handoff message id")
        .to_string();

    let updated = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert_eq!(updated.agent_connection_id.as_deref(), Some(agent_b.id.as_str()));
    assert_eq!(updated.worktree_branch.as_deref(), Some(worktree_branch.as_str()));
    assert_eq!(updated.worktree_path.as_deref(), Some(worktree_path.as_str()));
    assert_eq!(updated.pending_context_mode.as_deref(), Some("recent"));
    let messages = service::list_messages_for_session(&h.db, child.id.clone())
        .await
        .unwrap();
    assert!(messages.iter().any(|m| m.role == "handoff" && m.id == handoff_message_id));
}

#[tokio::test]
async fn set_session_config_option_live_rejection_rolls_back_override() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Rejecting Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Reject Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent.id,
        Some(project.id.clone()),
        "Reject Child",
    )
    .await;
    insert_mock_cached_session_custom(
        &h,
        &agent.id,
        &child.id,
        sample_captain_config_options(),
        MockCompletionTransport {
            reject_config: true,
            prompts: None,
            prompt_gate: None,
        },
    )
    .await;

    let rejected = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": child.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert_eq!(
        rejected["result"]["isError"], true,
        "expected live rejection: {}",
        rejected
    );
    let rejected_payload = parse_tool_text(&rejected);
    assert_eq!(rejected_payload["error"]["code"], "ACTION_FAILED");
    assert!(rejected_payload["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("Rejected by mock agent"));

    // Rejected change must not leak into overrides or cached/status values.
    {
        let overrides = h._acp.session_config_overrides.lock().await;
        assert!(
            !overrides
                .get(&child.id)
                .map(|m| m.contains_key("model"))
                .unwrap_or(false),
            "rejected override persisted: {:?}",
            overrides.get(&child.id)
        );
    }
    {
        let sessions = h._acp.sessions.lock().await;
        let cached = sessions.get(&child.id).expect("cached session");
        let model = cached
            .config_options
            .iter()
            .find(|o| o.id == "model")
            .expect("cached model option");
        assert_eq!(model.current_value, "claude-sonnet-4");
    }
    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(status_data["session"]["resolvedModel"], "claude-sonnet-4");
    let listed = status_data["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "model")
        .expect("model option");
    assert_eq!(listed["currentValue"], "claude-sonnet-4");
    let persisted = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert_ne!(persisted.resolved_model.as_deref(), Some("claude-opus-4"));
}

#[tokio::test]
async fn manage_session_compact_succeeds_and_awaits_compact_turn() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Compact Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    h._acp.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![helix_core::acp::protocol::AvailableCommand {
            name: "compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );
    let project = service::create_project(
        &h.db,
        "Compact Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent.id,
        Some(project.id.clone()),
        "Compact Child",
    )
    .await;
    let prompts = Arc::new(Mutex::new(Vec::new()));
    insert_mock_cached_session_custom(
        &h,
        &agent.id,
        &child.id,
        sample_captain_config_options(),
        MockCompletionTransport {
            reject_config: false,
            prompts: Some(Arc::clone(&prompts)),
            prompt_gate: None,
        },
    )
    .await;

    let compact = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": child.id }),
        )
        .await;
    assert!(
        compact["result"].get("isError").is_none(),
        "compact failed: {}",
        compact
    );
    let data = parse_tool_text(&compact)["data"].clone();
    assert_eq!(data["ok"], true);
    assert_eq!(data["action"], "compact");
    assert_eq!(data["compacted"], true);
    assert_eq!(data["awaited"], true);
    {
        let recorded = prompts.lock().unwrap().clone();
        assert!(
            recorded.iter().any(|p| p == "/compact"),
            "expected /compact prompt, got {:?}",
            recorded
        );
    }
    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["completionState"], "completed");
}

fn sessions_app_control_payloads(events: &Mutex<Vec<(String, Value)>>) -> Vec<Value> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|(event, _)| event == APP_CONTROL_CHANGED_EVENT)
        .filter(|(_, payload)| payload["scope"] == "sessions")
        .map(|(_, payload)| payload.clone())
        .collect()
}

async fn wait_until<F: Fn() -> bool>(predicate: F, label: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if predicate() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {}",
            label
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn reused_child_workstream_marks_running_and_emits_sessions_events_while_turn_is_active() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Reused Workstream Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let (captain, child) =
        seed_captain_and_child(&h, &agent.id, None, "Reused Workstream Child").await;

    // Existing assistant output makes the completed child report Ready initially.
    service::create_message(
        &h.db,
        child.id.clone(),
        "assistant".to_string(),
        "Initial review complete".to_string(),
        None,
    )
    .await
    .unwrap();

    let gate = PromptGate {
        started: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    insert_mock_cached_session_custom(
        &h,
        &agent.id,
        &child.id,
        Vec::new(),
        MockCompletionTransport {
            reject_config: false,
            prompts: None,
            prompt_gate: Some(gate.clone()),
        },
    )
    .await;

    let initial = list_captain_workstreams(&h.db, &h._acp, &captain.id)
        .await
        .unwrap();
    let initial_ws = initial
        .iter()
        .find(|ws| ws.session_id == child.id)
        .expect("seeded child workstream");
    assert!(!initial_ws.is_running);
    assert_eq!(initial_ws.state, CaptainWorkstreamState::Ready);

    h.clear_events();
    let sent = h
        .call_tool(
            Some(&captain.id),
            "app_send_prompt",
            json!({
                "sessionId": child.id,
                "prompt": "Address the review findings"
            }),
        )
        .await;
    assert!(
        sent["result"].get("isError").is_none(),
        "app_send_prompt should succeed: {}",
        sent
    );

    // The mock transport blocks inside session/prompt; the turn must already be active.
    tokio::time::timeout(Duration::from_secs(5), gate.started.notified())
        .await
        .expect("mock session/prompt should start");

    let during = list_captain_workstreams(&h.db, &h._acp, &captain.id)
        .await
        .unwrap();
    let during_ws = during
        .iter()
        .find(|ws| ws.session_id == child.id)
        .expect("child workstream while running");
    assert!(
        during_ws.is_running,
        "workstream should report is_running while the turn is active"
    );
    assert_eq!(during_ws.state, CaptainWorkstreamState::Running);

    let start_payloads = sessions_app_control_payloads(&h.events);
    // Regression: old code emitted only handle_send_prompt's early event before
    // the turn inserted into active_turns, so there was no turn-start emission.
    assert!(
        start_payloads.len() >= 2,
        "expected handle_send_prompt's early event plus the turn-start event, got scopes {:?}",
        h.changed_scopes()
    );
    for payload in &start_payloads {
        assert_eq!(payload, &json!({ "scope": "sessions" }));
    }
    let sessions_while_running = start_payloads.len();

    gate.release.notify_one();
    wait_until(
        || {
            !h._acp
                .active_turns
                .lock()
                .unwrap()
                .contains_key(&child.id)
        },
        "active turn removal",
    )
    .await;

    let finish_payloads = sessions_app_control_payloads(&h.events);
    assert!(
        finish_payloads.len() > sessions_while_running,
        "expected a finish sessions app-control-changed event on turn end, got scopes {:?}",
        h.changed_scopes()
    );
    for payload in &finish_payloads {
        assert_eq!(payload, &json!({ "scope": "sessions" }));
    }

    let after = list_captain_workstreams(&h.db, &h._acp, &captain.id)
        .await
        .unwrap();
    let after_ws = after
        .iter()
        .find(|ws| ws.session_id == child.id)
        .expect("child workstream after completion");
    assert!(!after_ws.is_running);
    assert_eq!(after_ws.state, CaptainWorkstreamState::Ready);

    let messages = service::list_messages_for_session(&h.db, child.id.clone())
        .await
        .unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "assistant" && m.content == "Normal completion"),
        "expected the follow-up response to be persisted: {:?}",
        messages
    );
}

#[tokio::test]
async fn pre_prompt_cancellation_records_cancelled_completion() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Precancel Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_captain_config_options());
    let session = service::create_session(
        &h.db,
        None,
        "Precancel Test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    insert_mock_cached_session(&h, &agent.id, &session.id).await;
    h._acp
        .pre_prompt_cancels
        .lock()
        .unwrap()
        .insert(session.id.clone());
    service::send_prompt(
        None,
        &h.db,
        &h._acp,
        session.id.clone(),
        "will be cancelled".to_string(),
        None,
    )
    .await
    .unwrap();
    let status = h
        .call_tool(None, "app_get_session_status", json!({ "sessionId": session.id }))
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "cancelled");
    assert_eq!(data["failureCategory"], "user_cancel");
    assert!(data["completionError"].is_null());
}

async fn start_remote_control_peer(
    initial_options: Vec<SessionConfigOption>,
) -> (String, Arc<Mutex<Vec<Value>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let options_state = Arc::new(Mutex::new(initial_options));
    let set_calls = Arc::new(Mutex::new(Vec::<Value>::new()));

    let options_state_srv = Arc::clone(&options_state);
    let set_calls_srv = Arc::clone(&set_calls);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let options_state = Arc::clone(&options_state_srv);
            let set_calls = Arc::clone(&set_calls_srv);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end: Option<usize> = None;
                let mut content_length: usize = 0;
                loop {
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            for line in hdr.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        if raw.len() >= he + content_length {
                            break;
                        }
                    }
                }
                let req_str = String::from_utf8_lossy(&raw).to_string();
                let req_line = req_str.lines().next().unwrap_or("");
                let body_str = header_end
                    .map(|he| String::from_utf8_lossy(&raw[he..]).to_string())
                    .unwrap_or_default();

                let (status, body) = if req_line.starts_with("GET /api/health") {
                    (
                        "200 OK",
                        json!({ "ok": true, "environmentId": "env-app-control-remote" })
                            .to_string(),
                    )
                } else if req_line.starts_with("POST /api/rpc/probe_agent_config_options") {
                    (
                        "200 OK",
                        serde_json::to_string(&*options_state.lock().unwrap()).unwrap(),
                    )
                } else if req_line.starts_with("POST /api/rpc/set_session_config_option") {
                    let body: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                    let config_id = body.get("configId").and_then(Value::as_str).unwrap_or("");
                    let value = body.get("value").and_then(Value::as_str).unwrap_or("");
                    let mut options = options_state.lock().unwrap();
                    let normalized = config_id.replace('_', "").to_ascii_lowercase();
                    for opt in options.iter_mut() {
                        let opt_id = opt.id.replace('_', "").to_ascii_lowercase();
                        let matches = opt_id == normalized
                            || (normalized == "effort"
                                && matches!(opt_id.as_str(), "thoughtlevel" | "effortlevel"));
                        if matches {
                            opt.current_value = value.to_string();
                        }
                    }
                    let serialized = serde_json::to_string(&*options).unwrap();
                    drop(options);
                    set_calls.lock().unwrap().push(body);
                    ("200 OK", serialized)
                } else if req_line.starts_with("POST /api/rpc/get_session_live_state") {
                    (
                        "200 OK",
                        json!({
                            "sessionId": "remote-sid",
                            "isRunning": false,
                            "startedAtMs": 0,
                            "streamingText": "",
                            "streamingThought": "",
                            "toolCalls": [],
                            "plan": [],
                            "subagents": [],
                            "compactions": [],
                            "pendingPermissions": [],
                            "consoleEntries": [],
                            "acpLogs": [],
                            "completionState": "credits_exceeded",
                            "completionError": "AI credits balance is too low to continue",
                            "failureCategory": "credits"
                        })
                        .to_string(),
                    )
                } else {
                    ("404 Not Found", json!({ "error": "not found" }).to_string())
                };
                let response = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });

    (base_url, set_calls)
}

#[tokio::test]
async fn remote_worker_child_status_config_and_compact_scoping() {
    let h = WorkspaceHarness::start(true, true).await;
    let (peer_url, set_calls) = start_remote_control_peer(sample_captain_config_options()).await;
    let node = create_worker_node(
        &h.db,
        &h._acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Test Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: peer_url,
            auth_token: Some("tok-remote-test".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let project = service::create_project(
        &h.db,
        "Remote Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let captain = service::create_session_with_worker_and_kind(
        &h.db,
        Some(project.id.clone()),
        "Remote Captain".to_string(),
        None,
        None,
        Some("captain".to_string()),
    )
    .await
    .unwrap();
    let remote_child = service::create_session_with_worker(
        &h.db,
        Some(project.id.clone()),
        "Remote Child".to_string(),
        Some("remote-agent-1".to_string()),
        Some(CreateSessionWorkerOptions {
            worker_node_id: Some(node.id.clone()),
            remote_working_dir: Some("/remote/repo".to_string()),
            remote_sync_mode: Some("existing_path".to_string()),
            save_project_mapping: Some(false),
        }),
    )
    .await
    .unwrap();
    query("UPDATE sessions SET parent_session_id = ?, remote_session_id = 'remote-sid' WHERE id = ?")
        .bind(&captain.id)
        .bind(&remote_child.id)
        .execute(&h.db)
        .await
        .unwrap();

    // M1/M4 remote status resolves remote config catalog and uses remote live completion.
    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": remote_child.id }),
        )
        .await;
    assert!(
        status["result"].get("isError").is_none(),
        "remote status failed: {}",
        status
    );
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["configOptions"].as_array().unwrap().len(), 3);
    assert_eq!(data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(data["resolvedMode"], "default");
    assert_eq!(data["completionState"], "credits_exceeded");
    assert_eq!(data["failureCategory"], "credits");
    assert!(data["completionError"]
        .as_str()
        .unwrap_or("")
        .contains("AI credits balance is too low"));
    assert_eq!(data["session"]["completionState"], "credits_exceeded");

    // M3 remote catalog identifies the remote agent + worker node.
    let catalog = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_config_options",
            json!({ "sessionId": remote_child.id }),
        )
        .await;
    assert!(
        catalog["result"].get("isError").is_none(),
        "remote catalog failed: {}",
        catalog
    );
    let catalog_data = parse_tool_text(&catalog)["data"].clone();
    assert_eq!(catalog_data["agentConnectionId"], "remote-agent-1");
    assert_eq!(catalog_data["workerNodeId"], node.id);
    assert_eq!(
        catalog_data["availableModels"],
        json!(["claude-sonnet-4", "claude-opus-4"])
    );
    assert_eq!(catalog_data["availableModes"], json!(["default", "plan"]));

    // M2 remote live config change is forwarded to the bound worker and reflected afterwards.
    let set = h
        .call_tool(
            Some(&captain.id),
            "app_set_session_config_option",
            json!({ "sessionId": remote_child.id, "configId": "model", "value": "Opus 4" }),
        )
        .await;
    assert!(
        set["result"].get("isError").is_none(),
        "remote set failed: {}",
        set
    );
    let set_data = parse_tool_text(&set)["data"].clone();
    assert_eq!(set_data["value"], "claude-opus-4");
    assert_eq!(set_data["resolvedModel"], "claude-opus-4");
    {
        let calls = set_calls.lock().unwrap().clone();
        assert!(
            calls.iter().any(|c| c["sessionId"] == "remote-sid"
                && c["configId"] == "model"
                && c["value"] == "claude-opus-4"),
            "expected remote set_session_config_option call, got {:?}",
            calls
        );
    }
    let after_set = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": remote_child.id }),
        )
        .await;
    let after_set_data = parse_tool_text(&after_set)["data"].clone();
    assert_eq!(after_set_data["resolvedModel"], "claude-opus-4");

    // R4 remote compact returns an actionable local-only error mentioning the worker.
    let compact = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({ "action": "compact", "sessionId": remote_child.id }),
        )
        .await;
    assert_eq!(compact["result"]["isError"], true);
    let compact_payload = parse_tool_text(&compact);
    assert_eq!(compact_payload["error"]["code"], "ACTION_FAILED");
    let compact_message = compact_payload["error"]["message"]
        .as_str()
        .unwrap_or("");
    assert!(
        compact_message.contains("only supported for local sessions"),
        "got: {}",
        compact_message
    );
    assert!(
        compact_message.contains("Remote Test Worker"),
        "got: {}",
        compact_message
    );
}

async fn assert_status_idle(h: &WorkspaceHarness, captain_id: &str, session_id: &str) {
    let status = h
        .call_tool(
            Some(captain_id),
            "app_get_session_status",
            json!({ "sessionId": session_id }),
        )
        .await;
    let data = parse_tool_text(&status)["data"].clone();
    assert_eq!(data["completionState"], "idle");
    assert!(data["completionError"].is_null());
    assert!(data["failureCategory"].is_null());
    assert_eq!(data["session"]["completionState"], "idle");
    assert!(data["session"]["completionError"].is_null());
    assert!(data["session"]["failureCategory"].is_null());
}

async fn assert_listed_has_no_completion(
    h: &WorkspaceHarness,
    captain_id: &str,
    session_id: &str,
) {
    let listed = h
        .call_tool(
            Some(captain_id),
            "app_list_sessions",
            json!({ "childrenOnly": true }),
        )
        .await;
    let listed_data = parse_tool_text(&listed)["data"].clone();
    let listed_child = listed_data["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .find(|s| s["id"] == session_id)
        .expect("child should be listed")
        .clone();
    assert!(listed_child["completionState"].is_null());
    assert!(listed_child["completionError"].is_null());
    assert!(listed_child["failureCategory"].is_null());
}

#[tokio::test]
async fn switch_and_update_clear_stale_persisted_completion_state() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent_a = service::create_agent_connection(
        &h.db,
        "Completion Agent A".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let agent_b = service::create_agent_connection(
        &h.db,
        "Completion Agent B".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent_a.id.clone(), sample_captain_config_options());
    h._acp
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), sample_captain_config_options());
    let project = service::create_project(
        &h.db,
        "Completion Reset Project".to_string(),
        String::new(),
        String::new(),
        String::new(),
        Some(agent_a.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let (captain, child) = seed_captain_and_child(
        &h,
        &agent_a.id,
        Some(project.id.clone()),
        "Completion Reset Child",
    )
    .await;


    // Stale persisted + live completion is visible initially.
    service::record_session_completion(
        &h._acp,
        &h.db,
        &child.id,
        "credits_exceeded",
        Some("AI credits balance is too low to continue"),
        Some("credits"),
    )
    .await;
    let status = h
        .call_tool(
            Some(&captain.id),
            "app_get_session_status",
            json!({ "sessionId": child.id }),
        )
        .await;
    let status_data = parse_tool_text(&status)["data"].clone();
    assert_eq!(status_data["completionState"], "credits_exceeded");
    assert_eq!(status_data["failureCategory"], "credits");
    let listed = h
        .call_tool(
            Some(&captain.id),
            "app_list_sessions",
            json!({ "childrenOnly": true }),
        )
        .await;
    let listed_child = parse_tool_text(&listed)["data"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == child.id)
        .unwrap()
        .clone();
    assert_eq!(listed_child["completionState"], "credits_exceeded");

    // update_session_agent clears both in-memory and persisted completion state.
    let updated = service::update_session_agent(
        &h.db,
        &h._acp,
        child.id.clone(),
        Some(agent_b.id.clone()),
    )
    .await
    .unwrap();
    assert!(updated.completion_state.is_none());
    assert!(updated.completion_error.is_none());
    assert!(updated.failure_category.is_none());
    assert_status_idle(&h, &captain.id, &child.id).await;
    assert_listed_has_no_completion(&h, &captain.id, &child.id).await;

    // update_session_project clears persisted completion state too.
    service::record_session_completion(
        &h._acp,
        &h.db,
        &child.id,
        "failed",
        Some("Quota exhausted"),
        Some("quota"),
    )
    .await;
    let updated = service::update_session_project(
        &h.db,
        &h._acp,
        child.id.clone(),
        Some(project.id.clone()),
        false,
    )
    .await
    .unwrap();
    assert!(updated.completion_state.is_none());
    assert!(updated.completion_error.is_none());
    assert!(updated.failure_category.is_none());
    assert_status_idle(&h, &captain.id, &child.id).await;
    assert_listed_has_no_completion(&h, &captain.id, &child.id).await;

    // switch_agent (switch_session_context) clears stale completion state.
    service::record_session_completion(
        &h._acp,
        &h.db,
        &child.id,
        "failed",
        Some("Old tool error"),
        Some("tool_error"),
    )
    .await;
    let switched = h
        .call_tool(
            Some(&captain.id),
            "app_manage_session",
            json!({
                "action": "switch_agent",
                "sessionId": child.id,
                "agentConnectionId": agent_a.id,
                "contextMode": "fresh"
            }),
        )
        .await;
    assert!(
        switched["result"].get("isError").is_none(),
        "switch_agent failed: {}",
        switched
    );
    let switched_data = parse_tool_text(&switched)["data"].clone();
    assert!(switched_data["session"]["completionState"].is_null());
    assert!(switched_data["session"]["failureCategory"].is_null());
    let row = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert!(row.completion_state.is_none());
    assert!(row.completion_error.is_none());
    assert!(row.failure_category.is_none());
    assert_status_idle(&h, &captain.id, &child.id).await;
    assert_listed_has_no_completion(&h, &captain.id, &child.id).await;

    // disconnect cleanup also clears persisted completion state.
    service::record_session_completion(
        &h._acp,
        &h.db,
        &child.id,
        "failed",
        Some("Old model error"),
        Some("model_error"),
    )
    .await;
    service::disconnect_session_acp(&h.db, &h._acp, child.id.clone())
        .await
        .unwrap();
    let row = service::get_session(&h.db, child.id.clone()).await.unwrap();
    assert!(row.completion_state.is_none());
    assert!(row.completion_error.is_none());
    assert!(row.failure_category.is_none());
    assert_status_idle(&h, &captain.id, &child.id).await;
}

#[test]
fn completion_and_config_option_heuristics_prefer_explicit_signals() {
    // Normal end_turn replies mentioning keywords stay completed.
    let (state, error, category) = service::classify_turn_completion(
        false,
        "end_turn",
        "Check the rate limit docs and the tool error example.",
        &[],
    );
    assert_eq!(state, "completed");
    assert!(error.is_none());
    assert!(category.is_none());

    // Anchored real credits/quota terminal content is still classified.
    let (state, error, category) = service::classify_turn_completion(
        false,
        "end_turn",
        "AI credits balance is too low to continue",
        &[],
    );
    assert_eq!(state, "credits_exceeded");
    assert_eq!(category.as_deref(), Some("credits"));
    assert!(error.unwrap().contains("AI credits balance is too low"));

    // Explicit error notifications are authoritative even with end_turn.
    let (state, _error, category) = service::classify_turn_completion(
        false,
        "end_turn",
        "",
        &["HTTP 429 rate limit exceeded".to_string()],
    );
    assert_eq!(state, "failed");
    assert_eq!(category.as_deref(), Some("rate_limit"));

    // Category/id classification outranks fuzzy name matching.
    let thinking_mode = SessionConfigOption {
        id: "thinking".to_string(),
        name: "Thinking mode".to_string(),
        category: Some("thought".to_string()),
        kind: "select".to_string(),
        current_value: "medium".to_string(),
        options: vec![],
    };
    assert!(!service::is_mode_config_option(&thinking_mode));
    assert!(service::is_thought_config_option(&thinking_mode));
    let actual_mode = SessionConfigOption {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        category: Some("mode".to_string()),
        kind: "select".to_string(),
        current_value: "default".to_string(),
        options: vec![],
    };
    assert!(service::is_mode_config_option(&actual_mode));
    assert!(!service::is_thought_config_option(&actual_mode));
}

#[test]
fn session_control_tool_param_validation() {
    assert!(validate_tool_params(
        "app_set_session_config_option",
        &json!({ "sessionId": "s1", "configId": "model", "value": "m1" })
    )
    .is_ok());
    assert_eq!(
        validate_tool_params(
            "app_set_session_config_option",
            &json!({ "sessionId": "s1", "configId": "model" })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
    assert_eq!(
        validate_tool_params(
            "app_set_session_config_option",
            &json!({ "sessionId": "s1", "configId": "model", "value": "m1", "extra": true })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
    assert!(validate_tool_params(
        "app_get_session_config_options",
        &json!({ "sessionId": "s1" })
    )
    .is_ok());

    assert!(validate_tool_params(
        "app_create_session",
        &json!({ "model": "m1", "mode": "plan", "thoughtLevel": "high", "contextMode": "recent" })
    )
    .is_ok());
    assert_eq!(
        validate_tool_params("app_create_session", &json!({ "contextMode": "sideways" }))
            .unwrap_err()
            .code,
        "INVALID_PARAMS"
    );

    assert!(validate_tool_params(
        "app_manage_session",
        &json!({ "action": "compact", "sessionId": "s1" })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_manage_session",
        &json!({
            "action": "switch_agent",
            "sessionId": "s1",
            "agentConnectionId": "a1",
            "contextMode": "fresh"
        })
    )
    .is_ok());
    assert_eq!(
        validate_tool_params(
            "app_manage_session",
            &json!({ "action": "switch_agent", "sessionId": "s1" })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
    assert_eq!(
        validate_tool_params(
            "app_manage_session",
            &json!({ "action": "switch_agent", "sessionId": "s1", "agentName": "a", "contextMode": "bogus" })
        )
        .unwrap_err()
        .code,
        "INVALID_PARAMS"
    );
}

#[test]
fn app_send_prompt_interrupt_schema_and_validation() {
    let defs = app_control_workspace_tool_definitions();
    let send_prompt = defs
        .as_array()
        .expect("workspace tool definitions array")
        .iter()
        .find(|tool| tool["name"] == "app_send_prompt")
        .expect("app_send_prompt schema");
    let interrupt = &send_prompt["inputSchema"]["properties"]["interrupt"];
    assert_eq!(interrupt["type"], json!("boolean"));
    let interrupt_desc = interrupt["description"].as_str().unwrap_or_default();
    assert!(interrupt_desc.contains("false"));
    assert!(interrupt_desc.contains("cancel"));
    assert!(interrupt_desc.contains("remote"));

    let base = json!({ "sessionId": "s1", "prompt": "hello" });
    assert!(validate_tool_params("app_send_prompt", &base).is_ok());
    assert!(validate_tool_params(
        "app_send_prompt",
        &json!({ "sessionId": "s1", "prompt": "hello", "interrupt": true })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_send_prompt",
        &json!({ "sessionId": "s1", "prompt": "hello", "interrupt": false })
    )
    .is_ok());
    let err = validate_tool_params(
        "app_send_prompt",
        &json!({ "sessionId": "s1", "prompt": "hello", "interrupt": "yes" }),
    )
    .expect_err("non-boolean interrupt must be rejected");
    assert_eq!(err.code, "INVALID_PARAMS");
    assert!(err.message.contains("interrupt"));
    assert!(err.message.contains("boolean"));
    assert!(validate_tool_params(
        "app_send_prompt",
        &json!({ "sessionId": "s1", "prompt": "hello", "interrupt": true, "bogus": 1 })
    )
    .is_err());
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InterruptFirstTurnMode {
    Immediate,
    WaitForCancel,
    WaitForRelease,
}

struct InterruptMockTransport {
    prompts: Arc<Mutex<Vec<String>>>,
    prompt_blocks: Arc<Mutex<Vec<Vec<Value>>>>,
    cancel_count: AtomicUsize,
    prompt_count: AtomicUsize,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
    cancel_received: Arc<Notify>,
    first_turn_mode: InterruptFirstTurnMode,
}

impl InterruptMockTransport {
    fn new(first_turn_mode: InterruptFirstTurnMode) -> Arc<Self> {
        Arc::new(Self {
            prompts: Arc::new(Mutex::new(Vec::new())),
            prompt_blocks: Arc::new(Mutex::new(Vec::new())),
            cancel_count: AtomicUsize::new(0),
            prompt_count: AtomicUsize::new(0),
            first_started: Arc::new(Notify::new()),
            release_first: Arc::new(Notify::new()),
            cancel_received: Arc::new(Notify::new()),
            first_turn_mode,
        })
    }

    fn prompts(&self) -> Vec<String> {
        self.prompts.lock().unwrap().clone()
    }

    fn prompt_blocks(&self) -> Vec<Vec<Value>> {
        self.prompt_blocks.lock().unwrap().clone()
    }

    fn cancel_count(&self) -> usize {
        self.cancel_count.load(Ordering::SeqCst)
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }
}

#[async_trait]
impl Transport for InterruptMockTransport {
    async fn send(&self, message: String) -> TransportResult<()> {
        if let Ok(v) = serde_json::from_str::<Value>(&message) {
            if v.get("method").and_then(|m| m.as_str()) == Some("session/cancel") {
                self.cancel_count.fetch_add(1, Ordering::SeqCst);
                self.cancel_received.notify_one();
            }
        }
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        self.request_response_with_handlers(request, Box::new(|_| {}), None, None)
            .await
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let parsed: Value = serde_json::from_str(&request).unwrap_or(Value::Null);
        let req_id = Self::extract_id(&request);
        let method = parsed
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("");
        if method != "session/prompt" {
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {}
            })
            .to_string());
        }

        let blocks = parsed
            .get("params")
            .and_then(|p| p.get("prompt"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let prompt_text = blocks
            .first()
            .and_then(|block| block.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();
        if let Ok(mut guard) = self.prompts.lock() {
            guard.push(prompt_text.clone());
        }
        if let Ok(mut guard) = self.prompt_blocks.lock() {
            guard.push(blocks);
        }
        let turn = self.prompt_count.fetch_add(1, Ordering::SeqCst);
        let mut stop_reason = "end_turn";
        if turn == 0 {
            self.first_started.notify_one();
            match self.first_turn_mode {
                InterruptFirstTurnMode::Immediate => {}
                InterruptFirstTurnMode::WaitForCancel => {
                    self.cancel_received.notified().await;
                    stop_reason = "cancelled";
                }
                InterruptFirstTurnMode::WaitForRelease => {
                    self.release_first.notified().await;
                }
            }
        }

        if stop_reason != "cancelled" {
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-mock-session",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": format!("reply:{}", prompt_text) }
                    }
                }
            })
            .to_string();
            on_notification(notification);
        }

        Ok(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "stopReason": stop_reason }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

async fn insert_interrupt_cached_session(
    h: &WorkspaceHarness,
    agent_id: &str,
    session_id: &str,
    transport: Arc<dyn Transport>,
) {
    let client = Arc::new(AcpClient::from_transport(transport));
    h._acp.sessions.lock().await.insert(
        session_id.to_string(),
        CachedAcpSession {
            agent_id: agent_id.to_string(),
            client,
            acp_session_id: "acp-mock-session".to_string(),
            config_options: Vec::new(),
            context_sent: true,
            needs_context_reinjection: false,
            supports_images: false,
            supports_audio: false,
            supports_embedded_context: false,
            supports_session_list: false,
            supports_session_load: false,
            supports_session_resume: false,
            supports_session_fork: false,
            working_dir: std::env::temp_dir()
                .join(format!("helix-app-control-interrupt-{}", session_id))
                .to_string_lossy()
                .to_string(),
            last_activity: Arc::new(Mutex::new(std::time::Instant::now())),
        },
    );
}

async fn seed_interrupt_test(
    transport: Arc<dyn Transport>,
) -> (
    WorkspaceHarness,
    helix_core::models::AgentConnection,
    helix_core::models::Session,
    helix_core::models::Session,
) {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Interrupt Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let caller = service::create_session(
        &h.db,
        None,
        "Captain Interrupt Caller".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let target = service::create_session(
        &h.db,
        None,
        "Interrupt Target".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    insert_interrupt_cached_session(&h, &agent.id, &target.id, transport).await;
    (h, agent, caller, target)
}

#[tokio::test]
async fn app_send_prompt_interrupt_busy_cancels_active_turn_and_delivers_prompt_once() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::WaitForCancel);
    let transport_dyn: Arc<dyn Transport> = transport.clone();
    let (h, _agent, caller, target) = seed_interrupt_test(transport_dyn).await;

    let started = transport.first_started.notified();
    let first = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "long running first turn"
            }),
        )
        .await;
    assert!(
        first["result"].get("isError").is_none(),
        "first app_send_prompt should succeed: {}",
        first
    );
    let first_data = parse_tool_text(&first)["data"].clone();
    assert_eq!(first_data["dispatched"], json!(true));
    assert_eq!(first_data["queued"], json!(false));
    assert_eq!(first_data["interrupted"], json!(false));
    assert!(first_data.get("pendingMessageId").is_none());
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .expect("first turn should reach the transport");

    let second = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "**urgent steer** for the busy child",
                "interrupt": true
            }),
        )
        .await;
    assert!(
        second["result"].get("isError").is_none(),
        "interrupt app_send_prompt should succeed: {}",
        second
    );
    let second_data = parse_tool_text(&second)["data"].clone();
    assert_eq!(second_data["sessionId"], json!(target.id));
    assert_eq!(second_data["title"], json!("Interrupt Target"));
    assert_eq!(second_data["dispatched"], json!(true));
    assert_eq!(second_data["interrupted"], json!(true));
    assert_eq!(second_data["queued"], json!(false));
    assert!(
        second_data["pendingMessageId"].as_str().is_some(),
        "busy interrupt response should expose pendingMessageId: {}",
        second_data
    );

    wait_until(
        || {
            transport.prompts().len() >= 2
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "interrupted prompt delivery",
    )
    .await;

    assert_eq!(transport.cancel_count(), 1);
    let prompts = transport.prompts();
    assert!(
        prompts[1].contains("urgent steer"),
        "expected interrupted prompt to be delivered after cancel, got: {:?}",
        prompts
    );
    let pending = service::get_pending_messages(&h._acp, target.id.clone());
    assert!(pending.items.is_empty());
    assert!(pending.priority_id.is_none());

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let urgent_rows: Vec<_> = messages
        .iter()
        .filter(|m| m.role == "user" && m.content.contains("urgent steer"))
        .collect();
    assert_eq!(
        urgent_rows.len(),
        1,
        "interrupt prompt must be persisted once, got messages: {:?}",
        messages
            .iter()
            .map(|m| (m.role.as_str(), m.content.as_str()))
            .collect::<Vec<_>>()
    );
    assert_eq!(urgent_rows[0].visibility, "visible");
    let meta: Value =
        serde_json::from_str(urgent_rows[0].metadata_json.as_deref().expect("metadata_json"))
            .unwrap();
    assert_eq!(meta["renderMarkdown"], json!(true));
}

#[tokio::test]
async fn app_send_prompt_default_and_false_queue_without_cancelling() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::WaitForRelease);
    let transport_dyn: Arc<dyn Transport> = transport.clone();
    let (h, _agent, caller, target) = seed_interrupt_test(transport_dyn).await;

    let started = transport.first_started.notified();
    let first = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "busy turn"
            }),
        )
        .await;
    assert!(first["result"].get("isError").is_none());
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .expect("first turn should reach the transport");

    let default_queued = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "queued by default"
            }),
        )
        .await;
    assert!(
        default_queued["result"].get("isError").is_none(),
        "default app_send_prompt should succeed: {}",
        default_queued
    );
    let default_data = parse_tool_text(&default_queued)["data"].clone();
    assert_eq!(default_data["dispatched"], json!(true));
    assert_eq!(default_data["queued"], json!(true));
    assert_eq!(default_data["interrupted"], json!(false));
    assert!(default_data.get("pendingMessageId").is_none());

    let false_queued = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "queued with explicit false",
                "interrupt": false
            }),
        )
        .await;
    assert!(
        false_queued["result"].get("isError").is_none(),
        "interrupt=false app_send_prompt should succeed: {}",
        false_queued
    );
    let false_data = parse_tool_text(&false_queued)["data"].clone();
    assert_eq!(false_data["queued"], json!(true));
    assert_eq!(false_data["interrupted"], json!(false));
    assert!(false_data.get("pendingMessageId").is_none());

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        transport.prompts(),
        vec!["busy turn"],
        "queued prompts must not start while the active turn holds the session prompt lock"
    );
    assert_eq!(
        transport.cancel_count(),
        0,
        "default/false send must not cancel the active turn"
    );

    transport.release_first.notify_waiters();
    wait_until(
        || {
            transport.prompts().len() >= 3
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "queued prompts draining after active turn completes",
    )
    .await;
    assert_eq!(transport.cancel_count(), 0);
    let prompts = transport.prompts();
    assert!(prompts.iter().any(|p| p.contains("queued by default")));
    assert!(prompts.iter().any(|p| p.contains("queued with explicit false")));
}

#[tokio::test]
async fn app_send_prompt_interrupt_idle_dispatches_normally() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::Immediate);
    let transport_dyn: Arc<dyn Transport> = transport.clone();
    let (h, _agent, caller, target) = seed_interrupt_test(transport_dyn).await;

    let idle = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "idle interrupt prompt",
                "interrupt": true
            }),
        )
        .await;
    assert!(
        idle["result"].get("isError").is_none(),
        "idle interrupt app_send_prompt should succeed: {}",
        idle
    );
    let idle_data = parse_tool_text(&idle)["data"].clone();
    assert_eq!(idle_data["dispatched"], json!(true));
    assert_eq!(idle_data["interrupted"], json!(false));
    assert_eq!(idle_data["queued"], json!(false));
    assert!(idle_data.get("pendingMessageId").is_none());

    wait_until(
        || {
            transport.prompts().len() >= 1
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "idle interrupt prompt completion",
    )
    .await;
    assert_eq!(transport.prompts(), vec!["idle interrupt prompt"]);
    assert_eq!(transport.cancel_count(), 0);
    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let row = messages
        .iter()
        .find(|m| m.role == "user" && m.content.contains("idle interrupt prompt"))
        .expect("persisted idle interrupt prompt");
    assert_eq!(row.visibility, "visible");
    let meta: Value =
        serde_json::from_str(row.metadata_json.as_deref().expect("metadata_json")).unwrap();
    assert_eq!(meta["renderMarkdown"], json!(true));
}

#[tokio::test]
async fn app_send_prompt_interrupt_rejects_remote_worker_bound_session() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::Immediate);
    let transport_dyn: Arc<dyn Transport> = transport.clone();
    let (h, _agent, caller, target) = seed_interrupt_test(transport_dyn).await;
    let worker = create_worker_node(
        &h.db,
        &h._acp.secret_store,
        UpsertWorkerNodeInput {
            name: "Remote Interrupt Worker".to_string(),
            kind: WORKER_KIND_REMOTE_HELIX.to_string(),
            url: "http://127.0.0.1:1".to_string(),
            auth_token: Some("tok-remote-interrupt".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    query("UPDATE sessions SET worker_node_id = ? WHERE id = ?")
        .bind(&worker.id)
        .bind(&target.id)
        .execute(&h.db)
        .await
        .unwrap();

    let resp = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "do not persist on remote reject",
                "interrupt": true
            }),
        )
        .await;
    assert_eq!(resp["result"]["isError"], json!(true));
    let err = parse_tool_text(&resp)["error"].clone();
    assert_eq!(err["code"], json!("INVALID_PARAMS"));
    let message = err["message"].as_str().unwrap_or_default();
    assert!(message.contains("remote worker"), "error: {}", message);
    assert!(message.contains("Omit 'interrupt'"), "error: {}", message);

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    assert!(
        messages.is_empty(),
        "remote interrupt rejection must not persist a user row: {:?}",
        messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>()
    );
    assert_eq!(transport.prompts().len(), 0);
}

struct TempAttachmentFile {
    dir: std::path::PathBuf,
    path: std::path::PathBuf,
}

impl TempAttachmentFile {
    fn new(name: &str, bytes: &[u8]) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "helix-mcp-attachments-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        Self { dir, path }
    }

    fn new_sparse(name: &str, len: u64) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "helix-mcp-attachments-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(len).unwrap();
        Self { dir, path }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().to_string()
    }
}

impl Drop for TempAttachmentFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct TempAttachmentDir {
    path: std::path::PathBuf,
}

impl TempAttachmentDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "helix-mcp-attachments-dir-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().to_string()
    }
}

impl Drop for TempAttachmentDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn tiny_png_bytes() -> Vec<u8> {
    let img = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        2,
        2,
        image::Rgba([200, 30, 30, 255]),
    ));
    let mut cursor = std::io::Cursor::new(Vec::new());
    img.write_to(&mut cursor, image::ImageFormat::Png)
        .expect("encode png");
    cursor.into_inner()
}

fn parse_message_attachment_list(raw: &str) -> Vec<helix_core::service::PromptAttachment> {
    serde_json::from_str(raw).expect("valid message attachments json")
}

#[test]
fn mcp_create_session_and_send_prompt_schemas_expose_attachments() {
    let defs = app_control_workspace_tool_definitions();
    let arr = defs.as_array().expect("workspace tool definitions");
    for name in ["app_create_session", "app_send_prompt"] {
        let tool = arr
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("missing tool schema {}", name));
        let attachments = &tool["inputSchema"]["properties"]["attachments"];
        assert_eq!(attachments["type"], json!("array"), "{} attachments type", name);
        assert_eq!(attachments["maxItems"], json!(10), "{} maxItems", name);
        let props = attachments["items"]["properties"]
            .as_object()
            .expect("attachment item properties");
        for key in ["path", "id", "name", "mimeType"] {
            assert!(
                props.contains_key(key),
                "{} attachments schema missing {}",
                name,
                key
            );
        }
        let desc = tool["description"].as_str().unwrap_or_default();
        assert!(desc.contains("attachments"), "{} description", name);
        assert!(desc.contains("10 MiB"), "{} description size limit", name);
    }

    assert!(validate_tool_params(
        "app_create_session",
        &json!({
            "prompt": "hi",
            "attachments": [{ "path": "C:\\tmp\\a.png" }, { "id": "att-1" }]
        })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_send_prompt",
        &json!({
            "sessionId": "s1",
            "prompt": "hi",
            "attachments": [{ "path": "C:\\tmp\\a.png", "name": "a.png", "mimeType": "image/png" }]
        })
    )
    .is_ok());
    for bad in [
        json!({ "sessionId": "s1", "prompt": "hi", "attachments": "nope" }),
        json!({ "sessionId": "s1", "prompt": "hi", "attachments": [{ "path": "a", "id": "b" }] }),
        json!({ "sessionId": "s1", "prompt": "hi", "attachments": [{}] }),
        json!({ "sessionId": "s1", "prompt": "hi", "attachments": [{ "id": "a", "bogus": 1 }] }),
    ] {
        let err = validate_tool_params("app_send_prompt", &bad)
            .expect_err("invalid attachments schema must be rejected");
        assert_eq!(err.code, "INVALID_PARAMS");
    }
    let too_many: Vec<Value> = (0..11)
        .map(|i| json!({ "id": format!("att-{}", i) }))
        .collect();
    let err = validate_tool_params(
        "app_send_prompt",
        &json!({ "sessionId": "s1", "prompt": "hi", "attachments": too_many }),
    )
    .expect_err("more than 10 attachments must be rejected");
    assert_eq!(err.code, "INVALID_PARAMS");
}

#[tokio::test]
async fn app_create_session_attachments_persist_message_and_store_file() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Attachment Create Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let caller = service::create_session(
        &h.db,
        None,
        "Attachment Caller".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let png_bytes = tiny_png_bytes();
    let file = TempAttachmentFile::new("diagram.png", &png_bytes);

    let resp = h
        .call_tool(
            Some(&caller.id),
            "app_create_session",
            json!({
                "title": "Attachment Child",
                "agentId": agent.id,
                "prompt": "Inspect this screenshot",
                "attachments": [{ "path": file.path_str() }]
            }),
        )
        .await;
    assert!(
        resp["result"].get("isError").is_none(),
        "app_create_session should succeed: {}",
        resp
    );
    let data = parse_tool_text(&resp)["data"].clone();
    assert_eq!(data["attachmentCount"], json!(1));
    let child_id = data["session"]["id"].as_str().unwrap().to_string();

    let messages = service::list_messages_for_session(&h.db, child_id.clone())
        .await
        .unwrap();
    let user_messages: Vec<_> = messages.iter().filter(|m| m.role == "user").collect();
    assert_eq!(
        user_messages.len(),
        1,
        "create_session must persist exactly one user message, got {:?}",
        messages
            .iter()
            .map(|m| (m.role.as_str(), m.content.as_str()))
            .collect::<Vec<_>>()
    );
    let user_msg = user_messages[0];
    assert_eq!(user_msg.content, "Inspect this screenshot");
    assert_eq!(user_msg.visibility, "visible");
    let meta: Value =
        serde_json::from_str(user_msg.metadata_json.as_deref().expect("metadata_json")).unwrap();
    assert_eq!(meta["renderMarkdown"], json!(true));

    let atts = parse_message_attachment_list(&user_msg.attachments);
    assert_eq!(atts.len(), 1);
    let att = &atts[0];
    let att_id = att.id.clone().expect("stored attachment id");
    assert_eq!(att.kind, "image");
    assert_eq!(att.mime_type, "image/png");
    assert_eq!(att.name.as_deref(), Some("diagram.png"));
    assert_eq!(att.size, Some(png_bytes.len() as u64));
    assert!(att.data.is_empty(), "message metadata must not carry base64 data");

    let rec = helix_core::attachments::get_attachment(&h.db, &att_id)
        .await
        .unwrap()
        .expect("attachment record exists");
    assert_eq!(rec.session_id.as_deref(), Some(child_id.as_str()));
    assert_eq!(rec.message_id.as_deref(), Some(user_msg.id.as_str()));
    assert_eq!(rec.kind, "image");
    assert_eq!(rec.mime_type, "image/png");
    let blob_path = h
        ._acp
        .attachment_store
        .resolve_path(&rec.blob_rel_path)
        .unwrap();
    assert!(
        blob_path.is_file(),
        "attachment blob should exist on disk: {}",
        blob_path.display()
    );
    assert_eq!(std::fs::read(&blob_path).unwrap(), png_bytes);
}

#[tokio::test]
async fn app_send_prompt_attachments_idle_persist_and_forward_to_agent() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::Immediate);
    let (h, _agent, caller, target) = seed_interrupt_test(transport.clone()).await;
    let content = "attachment secret payload\nline two\n";
    let file = TempAttachmentFile::new("notes.txt", content.as_bytes());

    let resp = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "Review the attached notes",
                "attachments": [{ "path": file.path_str() }]
            }),
        )
        .await;
    assert!(
        resp["result"].get("isError").is_none(),
        "idle app_send_prompt should succeed: {}",
        resp
    );
    let data = parse_tool_text(&resp)["data"].clone();
    assert_eq!(data["attachmentCount"], json!(1));
    assert_eq!(data["dispatched"], json!(true));
    assert_eq!(data["queued"], json!(false));

    wait_until(
        || {
            transport.prompts().len() >= 1
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "idle attachment prompt completion",
    )
    .await;

    let blocks = transport.prompt_blocks();
    assert_eq!(blocks.len(), 1);
    assert_eq!(
        blocks[0].len(),
        2,
        "prompt should include text plus attachment block: {:?}",
        blocks[0]
    );
    let prompt_text = blocks[0]
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        prompt_text.contains("notes.txt"),
        "agent prompt should reference attachment name: {}",
        prompt_text
    );
    assert!(
        prompt_text.contains(content),
        "agent prompt should include attachment content: {}",
        prompt_text
    );

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let user_msg = messages
        .iter()
        .find(|m| m.role == "user")
        .expect("persisted user message");
    assert_eq!(user_msg.content, "Review the attached notes");
    assert_eq!(user_msg.visibility, "visible");
    let meta: Value =
        serde_json::from_str(user_msg.metadata_json.as_deref().expect("metadata_json")).unwrap();
    assert_eq!(meta["renderMarkdown"], json!(true));
    let atts = parse_message_attachment_list(&user_msg.attachments);
    assert_eq!(atts.len(), 1);
    let att = &atts[0];
    let att_id = att.id.clone().expect("stored attachment id");
    assert_eq!(att.kind, "file");
    assert_eq!(att.mime_type, "text/plain");
    assert_eq!(att.name.as_deref(), Some("notes.txt"));
    assert_eq!(att.size, Some(content.len() as u64));
    assert!(att.data.is_empty());
    let rec = helix_core::attachments::get_attachment(&h.db, &att_id)
        .await
        .unwrap()
        .expect("attachment record exists");
    assert!(h
        ._acp
        .attachment_store
        .resolve_path(&rec.blob_rel_path)
        .unwrap()
        .is_file());
}

#[tokio::test]
async fn app_send_prompt_attachments_busy_queue_preserves_pending_and_drained_prompt() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::WaitForRelease);
    let (h, _agent, caller, target) = seed_interrupt_test(transport.clone()).await;

    let started = transport.first_started.notified();
    let first = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({ "sessionId": target.id, "prompt": "long running busy turn" }),
        )
        .await;
    assert!(
        first["result"].get("isError").is_none(),
        "first app_send_prompt should succeed: {}",
        first
    );
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .expect("first turn should reach the transport");

    let content = "queued attachment body";
    let file = TempAttachmentFile::new("queued.txt", content.as_bytes());
    let second = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "queued prompt with file",
                "attachments": [{ "path": file.path_str() }]
            }),
        )
        .await;
    assert!(
        second["result"].get("isError").is_none(),
        "queued app_send_prompt should succeed: {}",
        second
    );
    let second_data = parse_tool_text(&second)["data"].clone();
    assert_eq!(second_data["dispatched"], json!(true));
    assert_eq!(second_data["queued"], json!(true));
    assert_eq!(second_data["attachmentCount"], json!(1));
    assert!(second_data.get("pendingMessageId").is_none());

    let pending = service::get_pending_messages(&h._acp, target.id.clone());
    assert_eq!(
        pending.items.len(),
        1,
        "busy queued prompt must be added to the pending queue"
    );
    let pending_item = &pending.items[0];
    assert_eq!(pending_item.text, "queued prompt with file");
    assert_eq!(pending_item.attachments.len(), 1);
    let pending_att = &pending_item.attachments[0];
    assert!(pending_att.id.is_some());
    assert_eq!(pending_att.kind, "file");
    assert_eq!(pending_att.mime_type, "text/plain");
    assert_eq!(pending_att.name.as_deref(), Some("queued.txt"));
    assert_eq!(pending_att.size, Some(content.len() as u64));

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let queued_rows: Vec<_> = messages
        .iter()
        .filter(|m| m.role == "user" && m.content == "queued prompt with file")
        .collect();
    assert_eq!(
        queued_rows.len(),
        1,
        "queued prompt should be persisted once before enqueueing"
    );
    assert_eq!(
        parse_message_attachment_list(&queued_rows[0].attachments).len(),
        1
    );

    transport.release_first.notify_waiters();
    wait_until(
        || {
            transport.prompts().len() >= 2
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "queued attachment prompt drain",
    )
    .await;

    let blocks = transport.prompt_blocks();
    assert!(blocks.len() >= 2, "expected two prompt turns: {:?}", blocks);
    let drained_prompt_text = blocks[1]
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(drained_prompt_text.contains("queued prompt with file"));
    assert!(
        drained_prompt_text.contains(content),
        "drained queued prompt must include attachment content: {}",
        drained_prompt_text
    );

    let messages_after = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let queued_rows_after: Vec<_> = messages_after
        .iter()
        .filter(|m| m.role == "user" && m.content == "queued prompt with file")
        .collect();
    assert_eq!(
        queued_rows_after.len(),
        1,
        "queued prompt must not be double persisted during drain"
    );
    let pending_after = service::get_pending_messages(&h._acp, target.id.clone());
    assert!(pending_after.items.is_empty());
    assert!(pending_after.priority_id.is_none());
}

#[tokio::test]
async fn app_send_prompt_attachments_interrupt_preserves_attachment_and_delivers_once() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::WaitForCancel);
    let (h, _agent, caller, target) = seed_interrupt_test(transport.clone()).await;

    let started = transport.first_started.notified();
    let first = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({ "sessionId": target.id, "prompt": "long running first turn" }),
        )
        .await;
    assert!(
        first["result"].get("isError").is_none(),
        "first app_send_prompt should succeed: {}",
        first
    );
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .expect("first turn should reach the transport");

    let content = "urgent interrupted attachment body";
    let file = TempAttachmentFile::new("urgent.txt", content.as_bytes());
    let second = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "urgent steer with file",
                "interrupt": true,
                "attachments": [{ "path": file.path_str() }]
            }),
        )
        .await;
    assert!(
        second["result"].get("isError").is_none(),
        "interrupt app_send_prompt should succeed: {}",
        second
    );
    let second_data = parse_tool_text(&second)["data"].clone();
    assert_eq!(second_data["interrupted"], json!(true));
    assert_eq!(second_data["queued"], json!(false));
    assert_eq!(second_data["attachmentCount"], json!(1));
    assert!(second_data["pendingMessageId"].as_str().is_some());

    wait_until(
        || {
            transport.prompts().len() >= 2
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "interrupted attachment prompt delivery",
    )
    .await;
    assert_eq!(transport.cancel_count(), 1);
    let blocks = transport.prompt_blocks();
    assert!(blocks.len() >= 2);
    let interrupted_prompt_text = blocks[1]
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(interrupted_prompt_text.contains("urgent steer with file"));
    assert!(
        interrupted_prompt_text.contains(content),
        "interrupted prompt must include attachment content: {}",
        interrupted_prompt_text
    );

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let urgent_rows: Vec<_> = messages
        .iter()
        .filter(|m| m.role == "user" && m.content == "urgent steer with file")
        .collect();
    assert_eq!(urgent_rows.len(), 1, "interrupt prompt must be persisted once");
    assert_eq!(urgent_rows[0].visibility, "visible");
    let atts = parse_message_attachment_list(&urgent_rows[0].attachments);
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0].kind, "file");
    assert_eq!(atts[0].mime_type, "text/plain");
    assert_eq!(atts[0].name.as_deref(), Some("urgent.txt"));
    let pending = service::get_pending_messages(&h._acp, target.id.clone());
    assert!(pending.items.is_empty());
    assert!(pending.priority_id.is_none());
}

#[tokio::test]
async fn app_send_prompt_attachment_id_links_existing_attachment_without_duplicating() {
    let transport = InterruptMockTransport::new(InterruptFirstTurnMode::Immediate);
    let (h, _agent, caller, target) = seed_interrupt_test(transport.clone()).await;
    let content = "linked attachment contents";
    let preuploaded = service::upload_attachment_bytes(
        &h.db,
        &h._acp,
        Some(target.id.clone()),
        content.as_bytes(),
        "text/plain".to_string(),
        Some("linked.txt".to_string()),
        Some("file".to_string()),
    )
    .await
    .unwrap();
    let preuploaded_id = preuploaded.id.clone().expect("preuploaded attachment id");

    let resp = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "Use the linked file",
                "attachments": [{ "id": preuploaded_id }]
            }),
        )
        .await;
    assert!(
        resp["result"].get("isError").is_none(),
        "id-linked app_send_prompt should succeed: {}",
        resp
    );
    let data = parse_tool_text(&resp)["data"].clone();
    assert_eq!(data["attachmentCount"], json!(1));

    wait_until(
        || {
            transport.prompts().len() >= 1
                && !h._acp.pending_messages.is_dispatching(&target.id)
                && !h._acp.active_turns.lock().unwrap().contains_key(&target.id)
        },
        "id linked prompt completion",
    )
    .await;

    let attachment_rows: i64 = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM attachments")
        .fetch_one(&h.db)
        .await
        .unwrap();
    assert_eq!(
        attachment_rows, 1,
        "linking an existing attachment must not duplicate the attachment row"
    );
    let rec = helix_core::attachments::get_attachment(&h.db, &preuploaded_id)
        .await
        .unwrap()
        .expect("original attachment record");
    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    let user_msg = messages
        .iter()
        .find(|m| m.role == "user")
        .expect("persisted user message");
    assert_eq!(rec.message_id.as_deref(), Some(user_msg.id.as_str()));

    let atts = parse_message_attachment_list(&user_msg.attachments);
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0].id.as_deref(), Some(preuploaded_id.as_str()));
    assert_eq!(atts[0].kind, "file");
    assert_eq!(atts[0].mime_type, "text/plain");
    assert_eq!(atts[0].name.as_deref(), Some("linked.txt"));
    assert_eq!(atts[0].size, Some(content.len() as u64));
    assert!(atts[0].data.is_empty());

    let blocks = transport.prompt_blocks();
    assert_eq!(blocks.len(), 1);
    let prompt_text = blocks[0]
        .iter()
        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        prompt_text.contains(content),
        "agent prompt must include linked attachment content: {}",
        prompt_text
    );
}

#[tokio::test]
async fn app_create_session_and_send_prompt_reject_invalid_attachments_before_side_effects() {
    let h = WorkspaceHarness::start(true, true).await;
    let agent = service::create_agent_connection(
        &h.db,
        "Invalid Attachment Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    let caller = service::create_session(
        &h.db,
        None,
        "Invalid Attachment Caller".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let target = service::create_session(
        &h.db,
        None,
        "Invalid Attachment Target".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    let dir = TempAttachmentDir::new();
    let oversized = TempAttachmentFile::new_sparse("huge.bin", 10 * 1024 * 1024 + 1);
    let missing = std::env::temp_dir().join(format!(
        "helix-mcp-missing-{}.txt",
        uuid::Uuid::new_v4().simple()
    ));
    assert!(!missing.exists());
    let valid_noprompt = TempAttachmentFile::new("noprompt.txt", b"hello prompt check");

    let cases: Vec<(String, &str)> = vec![
        (missing.to_string_lossy().to_string(), "does not exist"),
        ("relative-attachment.txt".to_string(), "absolute"),
        (dir.path_str(), "directory"),
        (oversized.path_str(), "too large"),
    ];
    let sessions_before: i64 = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sessions")
        .fetch_one(&h.db)
        .await
        .unwrap();

    for (idx, (path, expected)) in cases.iter().enumerate() {
        let send_resp = h
            .call_tool(
                Some(&caller.id),
                "app_send_prompt",
                json!({
                    "sessionId": target.id,
                    "prompt": format!("bad attachment {}", idx),
                    "attachments": [{ "path": path }]
                }),
            )
            .await;
        assert_eq!(
            send_resp["result"]["isError"],
            json!(true),
            "app_send_prompt should reject {}: {}",
            path,
            send_resp
        );
        let err = parse_tool_text(&send_resp)["error"].clone();
        assert_eq!(err["code"], json!("INVALID_PARAMS"), "error: {}", err);
        let message = err["message"].as_str().unwrap_or_default();
        assert!(
            message.contains(expected),
            "error for {} should mention '{}': {}",
            path,
            expected,
            message
        );

        let create_resp = h
            .call_tool(
                Some(&caller.id),
                "app_create_session",
                json!({
                    "title": "Invalid Attachment Child",
                    "agentId": agent.id,
                    "prompt": "bad create attachment",
                    "attachments": [{ "path": path }]
                }),
            )
            .await;
        assert_eq!(
            create_resp["result"]["isError"],
            json!(true),
            "app_create_session should reject {}: {}",
            path,
            create_resp
        );
        let err = parse_tool_text(&create_resp)["error"].clone();
        assert_eq!(err["code"], json!("INVALID_PARAMS"), "error: {}", err);
        let message = err["message"].as_str().unwrap_or_default();
        assert!(
            message.contains(expected),
            "error for {} should mention '{}': {}",
            path,
            expected,
            message
        );
    }

    let too_many: Vec<Value> = (0..11)
        .map(|_| json!({ "path": missing.to_string_lossy() }))
        .collect();
    let many_resp = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "too many attachments",
                "attachments": too_many
            }),
        )
        .await;
    assert_eq!(many_resp["result"]["isError"], json!(true));
    assert_eq!(
        parse_tool_text(&many_resp)["error"]["code"],
        json!("INVALID_PARAMS")
    );

    let missing_id_resp = h
        .call_tool(
            Some(&caller.id),
            "app_send_prompt",
            json!({
                "sessionId": target.id,
                "prompt": "missing id attachment",
                "attachments": [{ "id": "no-such-attachment" }]
            }),
        )
        .await;
    assert_eq!(missing_id_resp["result"]["isError"], json!(true));
    let missing_id_err = parse_tool_text(&missing_id_resp)["error"].clone();
    assert_eq!(missing_id_err["code"], json!("INVALID_PARAMS"));
    assert!(missing_id_err["message"]
        .as_str()
        .unwrap_or_default()
        .contains("not found"));

    let no_prompt_resp = h
        .call_tool(
            Some(&caller.id),
            "app_create_session",
            json!({
                "title": "Attachments Without Prompt",
                "agentId": agent.id,
                "attachments": [{ "path": valid_noprompt.path_str() }]
            }),
        )
        .await;
    assert_eq!(no_prompt_resp["result"]["isError"], json!(true));
    let no_prompt_err = parse_tool_text(&no_prompt_resp)["error"].clone();
    assert_eq!(no_prompt_err["code"], json!("INVALID_PARAMS"));
    assert!(no_prompt_err["message"]
        .as_str()
        .unwrap_or_default()
        .contains("prompt"));

    let messages = service::list_messages_for_session(&h.db, target.id.clone())
        .await
        .unwrap();
    assert!(
        messages.is_empty(),
        "invalid attachments must not create messages: {:?}",
        messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>()
    );
    let sessions_after: i64 = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sessions")
        .fetch_one(&h.db)
        .await
        .unwrap();
    assert_eq!(
        sessions_after, sessions_before,
        "invalid attachments must not create sessions"
    );
    let attachment_rows: i64 = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM attachments")
        .fetch_one(&h.db)
        .await
        .unwrap();
    assert_eq!(
        attachment_rows, 0,
        "invalid attachments must not create attachment rows"
    );
    let pending = service::get_pending_messages(&h._acp, target.id.clone());
    assert!(pending.items.is_empty());
    assert!(pending.priority_id.is_none());
}
