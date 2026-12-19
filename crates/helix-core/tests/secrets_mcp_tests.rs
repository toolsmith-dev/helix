use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use sqlx::query;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::models::SecretsAccessConfig;
use helix_core::secrets::{
    load_secrets_access_config, resolve_secrets_access_enabled, save_secrets_access_config,
    secret_permission_tool_key,
};
use helix_core::secrets_mcp::{SecretsMcpContext, SecretsMcpServer};
use helix_core::service::{
    self, create_project, create_session, list_secret_permission_rules,
    resolve_secrets_mcp_descriptor, respond_permission, update_project_secrets_access,
    AcpSessionManager,
};
use helix_core::teamwork::TeamworkSessionBinding;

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

async fn post_mcp(
    srv: &SecretsMcpServer,
    project_id: Option<&str>,
    session_id: Option<&str>,
    body: Value,
) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", srv.port))
        .await
        .expect("connect mcp");
    let body_str = body.to_string();
    let mut params = Vec::new();
    if let Some(pid) = project_id {
        params.push(format!("project_id={}", pid));
    }
    if let Some(sid) = session_id {
        params.push(format!("session_id={}", sid));
    }
    let target = if params.is_empty() {
        "/mcp".to_string()
    } else {
        format!("/mcp?{}", params.join("&"))
    };
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target,
        srv.port,
        srv.bearer_token(),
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

fn start_ctx(db: &helix_core::db::Db, acp: &AcpSessionManager) -> SecretsMcpContext {
    SecretsMcpContext {
        db: db.clone(),
        secret_store: Arc::clone(&acp.secret_store),
        pending_permissions: Arc::clone(&acp.pending_permissions),
        session_allowed_tools: Arc::clone(&acp.session_allowed_tools),
        teamwork_session_bindings: Arc::clone(&acp.teamwork_session_bindings),
        session_console_logs: Arc::clone(&acp.session_console_logs),
    }
}

#[tokio::test]
async fn secrets_access_config_defaults_disabled_and_persists() {
    let db = init_memory_db().await.expect("init db");

    let initial = load_secrets_access_config(&db).await;
    assert!(!initial.enabled);

    let saved = save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .expect("save enabled");
    assert!(saved.enabled);
    assert!(load_secrets_access_config(&db).await.enabled);

    let disabled = save_secrets_access_config(&db, SecretsAccessConfig { enabled: false })
        .await
        .expect("save disabled");
    assert!(!disabled.enabled);
    assert!(!load_secrets_access_config(&db).await.enabled);
}

#[tokio::test]
async fn policy_resolution_and_project_override_validation() {
    let off = SecretsAccessConfig { enabled: false };
    let on = SecretsAccessConfig { enabled: true };

    assert!(!resolve_secrets_access_enabled(&off, None));
    assert!(resolve_secrets_access_enabled(&off, Some("enabled")));
    assert!(!resolve_secrets_access_enabled(&off, Some("disabled")));

    assert!(resolve_secrets_access_enabled(&on, None));
    assert!(!resolve_secrets_access_enabled(&on, Some("disabled")));
    assert!(resolve_secrets_access_enabled(&on, Some("enabled")));

    assert_eq!(secret_permission_tool_key("GITHUB_TOKEN"), "secret:GITHUB_TOKEN");

    let db = init_memory_db().await.expect("init db");
    let proj = create_project(
        &db,
        "Demo".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
        .await
        .expect("create project");
    assert_eq!(proj.secrets_access_mode, None);

    let enabled_proj =
        update_project_secrets_access(&db, proj.id.clone(), Some("enabled".into()))
            .await
            .expect("enable project");
    assert_eq!(enabled_proj.secrets_access_mode.as_deref(), Some("enabled"));

    let disabled_proj =
        update_project_secrets_access(&db, proj.id.clone(), Some("disabled".into()))
            .await
            .expect("disable project");
    assert_eq!(
        disabled_proj.secrets_access_mode.as_deref(),
        Some("disabled")
    );

    let inherit_proj = update_project_secrets_access(&db, proj.id.clone(), None)
        .await
        .expect("inherit project");
    assert_eq!(inherit_proj.secrets_access_mode, None);

    let invalid = update_project_secrets_access(&db, proj.id.clone(), Some("invalid".into())).await;
    assert!(invalid.is_err());
}

#[tokio::test]
async fn resolve_secrets_mcp_descriptor_respects_effective_policy() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let (sink, _events) = RecordingSink::new();
    let sink_dyn: Arc<dyn EventSink> = sink;

    let proj = create_project(
        &db,
        "P1".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
        .await
        .expect("create project");

    // Global off + project inherit -> None
    let hidden = resolve_secrets_mcp_descriptor(
        &db,
        &acp,
        Some(&proj.id),
        "sess-1",
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(hidden.is_none());

    // Global off + project enabled -> Some
    update_project_secrets_access(&db, proj.id.clone(), Some("enabled".into()))
        .await
        .unwrap();
    let desc = resolve_secrets_mcp_descriptor(
        &db,
        &acp,
        Some(&proj.id),
        "sess-1",
        Some(&sink_dyn),
        true,
    )
    .await
    .expect("descriptor should exist when project override is enabled");
    assert_eq!(desc["name"], "helix-secrets");
    let url = desc["url"].as_str().expect("url");
    assert!(url.contains(&format!("project_id={}", proj.id)));
    assert!(url.contains("session_id=sess-1"));

    // Global on + project disabled -> None
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();
    update_project_secrets_access(&db, proj.id.clone(), Some("disabled".into()))
        .await
        .unwrap();
    let hidden_override = resolve_secrets_mcp_descriptor(
        &db,
        &acp,
        Some(&proj.id),
        "sess-1",
        Some(&sink_dyn),
        true,
    )
    .await;
    assert!(hidden_override.is_none());

    // Global on + standalone session (no project) -> Some
    let standalone =
        resolve_secrets_mcp_descriptor(&db, &acp, None, "sess-standalone", Some(&sink_dyn), true)
            .await
            .expect("standalone descriptor");
    assert_eq!(standalone["name"], "helix-secrets");
}

#[tokio::test]
async fn mcp_initialize_ping_and_tools_list() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), None)
        .await
        .expect("start mcp");

    let init = post_mcp(
        &srv,
        None,
        None,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "helix-secrets");

    let ping = post_mcp(
        &srv,
        None,
        None,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "ping", "params": {} }),
    )
    .await;
    assert_eq!(ping["result"], json!({}));

    let listed = post_mcp(
        &srv,
        None,
        None,
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {} }),
    )
    .await;
    let tools = listed["result"]["tools"].as_array().expect("tools");
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(names, vec!["secrets_list", "secrets_get"]);
}

#[tokio::test]
async fn secrets_list_returns_metadata_only_and_enforces_policy() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    acp.secret_store
        .create_secret(&db, "STRIPE_KEY", "sk_live_very_secret_123", "Stripe API key")
        .await
        .unwrap();

    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), None)
        .await
        .expect("start mcp");

    // Disabled by default
    let denied = post_mcp(
        &srv,
        None,
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "secrets_list", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(denied["result"]["isError"], true);
    assert!(denied["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("SECRETS_ACCESS_DISABLED"));

    // Enable globally
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();

    let ok = post_mcp(
        &srv,
        None,
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "secrets_list", "arguments": {} }
        }),
    )
    .await;
    assert!(ok["result"].get("isError").is_none());
    let raw_text = ok["result"]["content"][0]["text"].as_str().unwrap();
    assert!(!raw_text.contains("sk_live_very_secret_123"));
    let items = parse_tool_text(&ok);
    assert_eq!(
        items,
        json!([{ "name": "STRIPE_KEY", "description": "Stripe API key" }])
    );

    // Disable mid-session -> immediate rejection
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: false })
        .await
        .unwrap();
    let denied_again = post_mcp(
        &srv,
        None,
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "secrets_list", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(denied_again["result"]["isError"], true);
    assert!(denied_again["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("SECRETS_ACCESS_DISABLED"));
}

#[tokio::test]
async fn secrets_get_disabled_and_unknown_secret() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), None)
        .await
        .expect("start mcp");

    let disabled = post_mcp(
        &srv,
        None,
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "secrets_get", "arguments": { "name": "MISSING" } }
        }),
    )
    .await;
    assert_eq!(disabled["result"]["isError"], true);
    assert!(disabled["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("SECRETS_ACCESS_DISABLED"));

    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();

    let not_found = post_mcp(
        &srv,
        None,
        Some("sess-1"),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "secrets_get", "arguments": { "name": "MISSING" } }
        }),
    )
    .await;
    assert_eq!(not_found["result"]["isError"], true);
    assert!(not_found["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("SECRET_NOT_FOUND"));
}

#[tokio::test]
async fn secrets_get_ignores_allow_all_wildcards_emits_teamwork_metadata_and_never_logs_value() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();

    let proj = create_project(
        &db,
        "AllowAllProj".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, Some(proj.id.clone()), "Worker".into(), None)
        .await
        .unwrap();

    // Enable project allow_all, session_allow_all, and wildcard '*' rules
    query("UPDATE projects SET permission_policy = 'allow_all' WHERE id = ?")
        .bind(&proj.id)
        .execute(&db)
        .await
        .unwrap();
    acp.session_allow_all.lock().await.insert(sess.id.clone());
    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('r1', 'project', ?, '*', '2026-01-01T00:00:00Z')",
    )
    .bind(&proj.id)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('r2', 'global', NULL, '*', '2026-01-01T00:00:00Z')",
    )
    .execute(&db)
    .await
    .unwrap();

    // Bind Teamwork worker metadata
    acp.teamwork_session_bindings.lock().await.insert(
        sess.id.clone(),
        TeamworkSessionBinding::Worker {
            run_id: "run-99".to_string(),
            task_id: "task-id-1".to_string(),
            task_key: "T1".to_string(),
            role: "backend_engineer".to_string(),
            parent_session_id: "parent-sess-1".to_string(),
        },
    );

    let secret_plaintext = "super-sensitive-token-xyz-987";
    acp.secret_store
        .create_secret(&db, "DEPLOY_TOKEN", secret_plaintext, "CI deploy token")
        .await
        .unwrap();

    let db_resp = db.clone();
    let acp_resp = Arc::clone(&acp);
    let (sink, events) = RecordingSink::with_responder(move |event, payload| {
        if event == "acp-permission-request" {
            let req_id = payload["requestId"].as_str().unwrap().to_string();
            let db_inner = db_resp.clone();
            let acp_inner = Arc::clone(&acp_resp);
            tokio::spawn(async move {
                let _ = respond_permission(
                    &db_inner,
                    &acp_inner,
                    req_id,
                    Some("allow".to_string()),
                    Some("once".to_string()),
                )
                .await;
            });
        }
    });
    let sink_dyn: Arc<dyn EventSink> = sink;

    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), Some(sink_dyn))
        .await
        .expect("start mcp");

    let resp = post_mcp(
        &srv,
        Some(&proj.id),
        Some(&sess.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "secrets_get",
                "arguments": { "name": "deploy_token", "reason": "authenticate deploy CLI" }
            }
        }),
    )
    .await;

    assert!(resp["result"].get("isError").is_none());
    let data = parse_tool_text(&resp);
    assert_eq!(data["name"], "DEPLOY_TOKEN");
    assert_eq!(data["value"], secret_plaintext);

    // Verify permission request payload
    let captured = events.lock().unwrap().clone();
    let perm_events: Vec<&Value> = captured
        .iter()
        .filter(|(e, _)| e == "acp-permission-request")
        .map(|(_, p)| p)
        .collect();
    assert_eq!(perm_events.len(), 1);
    let perm = perm_events[0];
    assert_eq!(perm["kind"], "secret");
    assert_eq!(perm["toolName"], "secret:DEPLOY_TOKEN");
    assert_eq!(perm["rawInput"]["secretName"], "DEPLOY_TOKEN");
    assert_eq!(perm["rawInput"]["description"], "CI deploy token");
    assert_eq!(perm["rawInput"]["reason"], "authenticate deploy CLI");
    assert_eq!(perm["parentSessionId"], "parent-sess-1");
    assert_eq!(perm["teamworkRunId"], "run-99");
    assert_eq!(perm["taskKey"], "T1");
    assert_eq!(perm["workerRole"], "backend_engineer");

    // Verify console logs NEVER contain the decrypted secret value
    let logs = acp.session_console_logs.lock().unwrap();
    if let Some(entries) = logs.get(&sess.id) {
        for entry in entries {
            assert!(
                !entry.text.contains(secret_plaintext),
                "console log leaked secret value: {}",
                entry.text
            );
        }
    }
    for (ev_name, payload) in &captured {
        if ev_name != "acp-permission-request" {
            assert!(
                !payload.to_string().contains(secret_plaintext),
                "event {} leaked secret value",
                ev_name
            );
        }
    }
}

#[tokio::test]
async fn secrets_get_scopes_once_session_project_global() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();

    let proj1 = create_project(
        &db,
        "P1".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let proj2 = create_project(
        &db,
        "P2".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess1 = create_session(&db, Some(proj1.id.clone()), "S1".into(), None)
        .await
        .unwrap();
    let sess2 = create_session(&db, Some(proj1.id.clone()), "S2".into(), None)
        .await
        .unwrap();
    let sess_p2 = create_session(&db, Some(proj2.id.clone()), "S3".into(), None)
        .await
        .unwrap();

    acp.secret_store
        .create_secret(&db, "ONCE_KEY", "val-once", "")
        .await
        .unwrap();
    acp.secret_store
        .create_secret(&db, "SESS_KEY", "val-sess", "")
        .await
        .unwrap();
    acp.secret_store
        .create_secret(&db, "OTHER_KEY", "val-other", "")
        .await
        .unwrap();
    acp.secret_store
        .create_secret(&db, "PROJ_KEY", "val-proj", "")
        .await
        .unwrap();
    acp.secret_store
        .create_secret(&db, "GLOBAL_KEY", "val-global", "")
        .await
        .unwrap();

    let next_scope = Arc::new(Mutex::new("once".to_string()));
    let prompt_count = Arc::new(Mutex::new(0usize));

    let db_resp = db.clone();
    let acp_resp = Arc::clone(&acp);
    let scope_ref = Arc::clone(&next_scope);
    let count_ref = Arc::clone(&prompt_count);
    let (sink, _events) = RecordingSink::with_responder(move |event, payload| {
        if event == "acp-permission-request" {
            *count_ref.lock().unwrap() += 1;
            let req_id = payload["requestId"].as_str().unwrap().to_string();
            let chosen_scope = scope_ref.lock().unwrap().clone();
            let db_inner = db_resp.clone();
            let acp_inner = Arc::clone(&acp_resp);
            tokio::spawn(async move {
                let _ = respond_permission(
                    &db_inner,
                    &acp_inner,
                    req_id,
                    Some("allow".to_string()),
                    Some(chosen_scope),
                )
                .await;
            });
        }
    });
    let sink_dyn: Arc<dyn EventSink> = sink;

    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), Some(sink_dyn))
        .await
        .expect("start mcp");

    // 1. "once" -> prompts every time
    *next_scope.lock().unwrap() = "once".to_string();
    let r1 = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "ONCE_KEY" } } }),
    )
    .await;
    assert_eq!(parse_tool_text(&r1)["value"], "val-once");
    let r2 = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "ONCE_KEY" } } }),
    )
    .await;
    assert_eq!(parse_tool_text(&r2)["value"], "val-once");
    assert_eq!(*prompt_count.lock().unwrap(), 2);

    // 2. "session_tool" -> second call in same session auto-approved; different secret still prompts
    *next_scope.lock().unwrap() = "session_tool".to_string();
    let _ = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "SESS_KEY" } } }),
    )
    .await;
    assert_eq!(*prompt_count.lock().unwrap(), 3);

    // Same session, case-insensitive -> no prompt
    let r_sess_cached = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "sess_key" } } }),
    )
    .await;
    assert_eq!(parse_tool_text(&r_sess_cached)["value"], "val-sess");
    assert_eq!(*prompt_count.lock().unwrap(), 3);

    // Different secret in same session -> still prompts
    let _ = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "OTHER_KEY" } } }),
    )
    .await;
    assert_eq!(*prompt_count.lock().unwrap(), 4);

    // 3. "project_tool" -> persists rule; different session in same project auto-approved; different project prompts
    *next_scope.lock().unwrap() = "project_tool".to_string();
    let _ = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "PROJ_KEY" } } }),
    )
    .await;
    assert_eq!(*prompt_count.lock().unwrap(), 5);

    // Same project, different session -> no prompt
    let r_proj_cached = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess2.id),
        json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "PROJ_KEY" } } }),
    )
    .await;
    assert_eq!(parse_tool_text(&r_proj_cached)["value"], "val-proj");
    assert_eq!(*prompt_count.lock().unwrap(), 5);

    // Different project -> prompts
    *next_scope.lock().unwrap() = "once".to_string();
    let _ = post_mcp(
        &srv,
        Some(&proj2.id),
        Some(&sess_p2.id),
        json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "PROJ_KEY" } } }),
    )
    .await;
    assert_eq!(*prompt_count.lock().unwrap(), 6);

    // 4. "global_tool" -> persists global rule; any project/session auto-approved
    *next_scope.lock().unwrap() = "global_tool".to_string();
    let _ = post_mcp(
        &srv,
        Some(&proj1.id),
        Some(&sess1.id),
        json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "GLOBAL_KEY" } } }),
    )
    .await;
    assert_eq!(*prompt_count.lock().unwrap(), 7);

    let r_global_cached = post_mcp(
        &srv,
        Some(&proj2.id),
        Some(&sess_p2.id),
        json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": { "name": "secrets_get", "arguments": { "name": "GLOBAL_KEY" } } }),
    )
    .await;
    assert_eq!(parse_tool_text(&r_global_cached)["value"], "val-global");
    assert_eq!(*prompt_count.lock().unwrap(), 7);

    // Verify list_secret_permission_rules returns only secret:* rules
    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('non-sec', 'global', NULL, 'bash', '2026-01-01T00:00:00Z')",
    )
    .execute(&db)
    .await
    .unwrap();
    let secret_rules = list_secret_permission_rules(&db).await.unwrap();
    assert_eq!(secret_rules.len(), 2);
    assert!(secret_rules.iter().all(|r| r.tool_name.starts_with("secret:")));
}

#[tokio::test]
async fn secrets_get_deny_returns_error_and_does_not_persist_rule() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    save_secrets_access_config(&db, SecretsAccessConfig { enabled: true })
        .await
        .unwrap();

    let proj = create_project(
        &db,
        "P".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
        .await
        .unwrap();
    acp.secret_store
        .create_secret(&db, "DENIED_SECRET", "top-secret", "")
        .await
        .unwrap();

    let db_resp = db.clone();
    let acp_resp = Arc::clone(&acp);
    let (sink, _events) = RecordingSink::with_responder(move |event, payload| {
        if event == "acp-permission-request" {
            let req_id = payload["requestId"].as_str().unwrap().to_string();
            let db_inner = db_resp.clone();
            let acp_inner = Arc::clone(&acp_resp);
            tokio::spawn(async move {
                // Even if caller passes a persistent scope alongside "deny", no rule may be saved
                let _ = respond_permission(
                    &db_inner,
                    &acp_inner,
                    req_id,
                    Some("deny".to_string()),
                    Some("global_tool".to_string()),
                )
                .await;
            });
        }
    });
    let sink_dyn: Arc<dyn EventSink> = sink;

    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), Some(sink_dyn))
        .await
        .expect("start mcp");

    let resp = post_mcp(
        &srv,
        Some(&proj.id),
        Some("sess-deny"),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "secrets_get", "arguments": { "name": "DENIED_SECRET" } }
        }),
    )
    .await;

    assert_eq!(resp["result"]["isError"], true);
    let text = resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("SECRET_ACCESS_DENIED"));
    assert!(!text.contains("top-secret"));

    // Confirm no permission rule was persisted
    tokio::time::sleep(Duration::from_millis(20)).await;
    let rules = list_secret_permission_rules(&db).await.unwrap();
    assert!(rules.is_empty());
    assert!(acp.session_allowed_tools.lock().await.is_empty());
}

#[tokio::test]
async fn delete_secret_cleans_up_saved_permission_rules() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let proj = create_project(
        &db,
        "P".into(),
        "".into(),
        "".into(),
        "".into(),
        None,
        None,
        None,
    )
        .await
        .unwrap();

    let ephemeral = acp
        .secret_store
        .create_secret(&db, "EPHEMERAL_KEY", "val-1", "")
        .await
        .unwrap();
    let _keep = acp
        .secret_store
        .create_secret(&db, "KEEP_KEY", "val-2", "")
        .await
        .unwrap();

    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('r-proj', 'project', ?, 'secret:EPHEMERAL_KEY', '2026-01-01T00:00:00Z')",
    )
    .bind(&proj.id)
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('r-glob-lower', 'global', NULL, 'secret:ephemeral_key', '2026-01-01T00:00:00Z')",
    )
    .execute(&db)
    .await
    .unwrap();
    query(
        "INSERT INTO permission_rules (id, scope, project_id, tool_name, created_at) VALUES ('r-keep', 'global', NULL, 'secret:KEEP_KEY', '2026-01-01T00:00:00Z')",
    )
    .execute(&db)
    .await
    .unwrap();

    assert_eq!(list_secret_permission_rules(&db).await.unwrap().len(), 3);

    service::delete_secret(&db, &acp.secret_store, ephemeral.id)
        .await
        .expect("delete secret");

    let remaining = list_secret_permission_rules(&db).await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].tool_name, "secret:KEEP_KEY");
}

#[tokio::test]
async fn secrets_mcp_rejects_unauthenticated_and_origin_requests() {
    let db = init_memory_db().await.expect("init db");
    let acp = AcpSessionManager::default();
    let srv = SecretsMcpServer::start(start_ctx(&db, &acp), None)
        .await
        .expect("start mcp");

    let client = reqwest::Client::new();
    let unauth = client
        .post(srv.url())
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let with_origin = client
        .post(srv.url())
        .bearer_auth(srv.bearer_token())
        .header("Origin", "https://evil.example")
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(with_origin.status(), reqwest::StatusCode::FORBIDDEN);
}
