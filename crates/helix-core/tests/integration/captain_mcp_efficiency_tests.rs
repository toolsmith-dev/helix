use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::app_control::mcp::{
    app_control_workspace_tool_definitions, captain_tool_definitions,
    session_wakeup_tool_definitions, validate_tool_params, AppControlMcpServer,
};
use helix_core::app_control::{save_app_control_config, AppControlConfig, AppControlManager};
use helix_core::captain::build_captain_system_prompt;
use helix_core::captain_wakeups::{schedule_captain_wakeup, ScheduleCaptainWakeupInput};
use helix_core::db::init_memory_db;
use helix_core::models::{SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER};
use helix_core::service::{self, AcpSessionManager};
use helix_core::wakeups_mcp::WakeupsMcpServer;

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
    let resp_str = String::from_utf8_lossy(&resp);
    let (_, body_part) = resp_str.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(body_part).expect("valid json-rpc response")
}

fn parse_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("tool text must be json")
}

fn parse_tool_data(resp: &Value) -> Value {
    assert!(
        resp["result"].get("isError").is_none(),
        "expected non-error tool call, got: {}",
        resp
    );
    let parsed = parse_tool_text(resp);
    assert_eq!(parsed["ok"], json!(true), "expected ok=true, got: {}", parsed);
    parsed["data"].clone()
}

fn sample_config_options() -> Vec<SessionConfigOption> {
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
                    name: "Claude Sonnet 4".to_string(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "claude-opus-4".to_string(),
                    name: "Claude Opus 4".to_string(),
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
            name: "Thought Level".to_string(),
            category: Some("thought_level".to_string()),
            kind: "select".to_string(),
            current_value: "high".to_string(),
            options: vec![
                ConfigOptionChoice {
                    value: "low".to_string(),
                    name: "Low".to_string(),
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

fn simple_wakeup_input(delay_seconds: i64, reason: &str, dedupe_key: &str) -> ScheduleCaptainWakeupInput {
    ScheduleCaptainWakeupInput {
        delay_seconds,
        reason: reason.to_string(),
        dedupe_key: Some(dedupe_key.to_string()),
        interval_seconds: None,
        max_fires: None,
        check_command: None,
        check_cwd: None,
        wake_on: None,
        max_checks: None,
        check_timeout_seconds: None,
        stale_after_seconds: None,
        cooldown_seconds: None,
        validate: None,
    }
}

#[test]
fn mcp_schemas_and_validators_advertise_captain_efficiency_params() {
    let ws_tools = app_control_workspace_tool_definitions();
    let ws_arr = ws_tools.as_array().expect("workspace tools array");

    let status_tool = ws_arr
        .iter()
        .find(|t| t["name"] == "app_get_session_status")
        .expect("app_get_session_status schema");
    let status_props = status_tool["inputSchema"]["properties"]
        .as_object()
        .expect("status properties");
    assert!(status_props.contains_key("includeConfigOptions"));
    assert!(status_props.contains_key("recentMessageLimit"));
    assert!(status_props.contains_key("fullLastMessage"));
    assert!(status_props.contains_key("messageLimit"));

    let create_tool = ws_arr
        .iter()
        .find(|t| t["name"] == "app_create_session")
        .expect("app_create_session schema");
    let create_props = create_tool["inputSchema"]["properties"]
        .as_object()
        .expect("create properties");
    assert!(create_props.contains_key("includeConfigOptions"));

    for (label, defs, tool_name) in [
        (
            "workspace",
            app_control_workspace_tool_definitions(),
            "app_list_wakeups",
        ),
        (
            "session_wakeups",
            session_wakeup_tool_definitions(),
            "app_list_wakeups",
        ),
        ("captain", captain_tool_definitions(), "captain_list_wakeups"),
    ] {
        let arr = defs.as_array().expect("tool defs array");
        let tool = arr
            .iter()
            .find(|t| t["name"] == tool_name)
            .unwrap_or_else(|| panic!("{} missing {}", label, tool_name));
        let props = tool["inputSchema"]["properties"]
            .as_object()
            .expect("list wakeups properties");
        assert!(
            props.contains_key("sessionId"),
            "{} {} must expose sessionId",
            label,
            tool_name
        );
        assert!(
            props.contains_key("includeChildren"),
            "{} {} must expose includeChildren",
            label,
            tool_name
        );
    }

    // Valid params accepted
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({
            "sessionId": "s1",
            "includeConfigOptions": false,
            "recentMessageLimit": 0,
            "fullLastMessage": true
        })
    )
    .is_ok());
    assert!(validate_tool_params(
        "app_create_session",
        &json!({ "title": "Lean Child", "includeConfigOptions": false })
    )
    .is_ok());
    assert!(validate_tool_params("app_list_wakeups", &json!({})).is_ok());
    assert!(validate_tool_params("app_list_wakeups", &json!({ "sessionId": "child-1" })).is_ok());
    assert!(
        validate_tool_params("app_list_wakeups", &json!({ "includeChildren": true })).is_ok()
    );
    assert!(
        validate_tool_params("captain_list_wakeups", &json!({ "includeChildren": true })).is_ok()
    );

    // Invalid types / ranges rejected
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": "s1", "recentMessageLimit": 51 })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": "s1", "recentMessageLimit": -1 })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": "s1", "includeConfigOptions": "false" })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_get_session_status",
        &json!({ "sessionId": "s1", "fullLastMessage": 1 })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_create_session",
        &json!({ "includeConfigOptions": "no" })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_list_wakeups",
        &json!({ "includeChildren": "yes" })
    )
    .is_err());
    assert!(validate_tool_params("app_list_wakeups", &json!({ "unknown": true })).is_err());
}

#[tokio::test]
async fn app_get_session_status_supports_lean_and_full_last_message_options() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let manager = Arc::new(AppControlManager::default());
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();

    let agent = service::create_agent_connection(
        &db,
        "Review Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    acp.probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_config_options());

    let project = service::create_project(
        &db,
        "Efficiency Project".to_string(),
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
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let child = service::create_session(
        &db,
        Some(project.id.clone()),
        "PR Reviewer".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child.id)
        .execute(&db)
        .await
        .unwrap();

    service::create_message(
        &db,
        child.id.clone(),
        "user".to_string(),
        "Review PR #900 thoroughly.".to_string(),
        None,
    )
    .await
    .unwrap();
    service::create_message(
        &db,
        child.id.clone(),
        "tool".to_string(),
        json!({ "title": "gh pr diff 900", "status": "completed", "output": "ok" }).to_string(),
        None,
    )
    .await
    .unwrap();

    // >4,800-char assistant message with critical ### Blockers at the very top
    let blockers_header =
        "### Blockers\n- `crates/helix-core/src/auth.rs:42`: Missing token expiry check.\n\n";
    let detailed_notes =
        "Checked file changes, error paths, edge cases, and concurrency locks.\n".repeat(75);
    let closing_summary =
        "\n### Verdict\nREQUEST_CHANGES — address the blocker above before merging PR #900.";
    let full_review = format!("{}{}{}", blockers_header, detailed_notes, closing_summary);
    assert!(
        full_review.chars().count() > 4_500,
        "test fixture must exceed default 4000-char tail summary cap"
    );

    service::create_message(
        &db,
        child.id.clone(),
        "assistant".to_string(),
        full_review.clone(),
        None,
    )
    .await
    .unwrap();

    let srv =
        AppControlMcpServer::start_with_acp(db.clone(), manager, Arc::downgrade(&acp), None)
            .await
            .expect("start app_control mcp");

    // 1. Default args preserve backwards-compatible behavior
    let default_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "app_get_session_status",
                "arguments": { "sessionId": child.id }
            }
        }),
    )
    .await;
    let default_data = parse_tool_data(&default_resp);
    assert_eq!(
        default_data["configOptions"].as_array().unwrap().len(),
        3,
        "default call must keep configOptions"
    );
    assert_eq!(
        default_data["recentMessages"].as_array().unwrap().len(),
        3,
        "default call must keep recentMessages"
    );
    let default_last = default_data["lastAssistantMessage"].as_str().unwrap();
    assert!(
        default_last.chars().count() <= 4_000,
        "default lastAssistantMessage should stay capped at 4000 chars, got {}",
        default_last.chars().count()
    );
    assert!(
        !default_last.contains("### Blockers"),
        "default tail summary truncates leading ### Blockers when message > 4000 chars"
    );

    // 2. Lean + fullLastMessage=true call
    let lean_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_get_session_status",
                "arguments": {
                    "sessionId": child.id,
                    "includeConfigOptions": false,
                    "recentMessageLimit": 0,
                    "fullLastMessage": true
                }
            }
        }),
    )
    .await;
    let lean_data = parse_tool_data(&lean_resp);
    assert!(
        lean_data.get("configOptions").is_none(),
        "configOptions must be omitted when includeConfigOptions=false, got: {}",
        lean_data
    );
    assert_eq!(lean_data["resolvedModel"], "claude-sonnet-4");
    assert_eq!(lean_data["activeModel"], "claude-sonnet-4");
    assert_eq!(lean_data["resolvedMode"], "default");
    assert_eq!(lean_data["thoughtLevel"], "high");
    assert_eq!(lean_data["effortLevel"], "high");
    assert_eq!(lean_data["totalMessageCount"], 3);
    assert_eq!(
        lean_data["recentMessages"].as_array().unwrap().len(),
        0,
        "recentMessages must be empty when recentMessageLimit=0"
    );
    let full_last = lean_data["lastAssistantMessage"].as_str().unwrap();
    assert_eq!(full_last, full_review.trim());
    assert!(full_last.contains("### Blockers"));
    assert!(full_last.contains("REQUEST_CHANGES"));

    // 3. recentMessageLimit takes precedence over messageLimit
    let limited_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "app_get_session_status",
                "arguments": {
                    "sessionId": child.id,
                    "messageLimit": 5,
                    "recentMessageLimit": 1
                }
            }
        }),
    )
    .await;
    let limited_data = parse_tool_data(&limited_resp);
    assert_eq!(limited_data["recentMessages"].as_array().unwrap().len(), 1);
    assert_eq!(limited_data["recentMessages"][0]["role"], "assistant");

    // 4. fullLastMessage still enforces generous 24,000-char safety cap
    let huge_review = "x".repeat(26_000);
    service::create_message(
        &db,
        child.id.clone(),
        "assistant".to_string(),
        huge_review,
        None,
    )
    .await
    .unwrap();
    let capped_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_get_session_status",
                "arguments": {
                    "sessionId": child.id,
                    "includeConfigOptions": false,
                    "recentMessageLimit": 0,
                    "fullLastMessage": true
                }
            }
        }),
    )
    .await;
    let capped_data = parse_tool_data(&capped_resp);
    let capped_last = capped_data["lastAssistantMessage"].as_str().unwrap();
    assert_eq!(capped_last.chars().count(), 24_001); // 24,000 chars + trailing ellipsis
    assert!(capped_last.ends_with('…'));
}

#[tokio::test]
async fn app_create_session_omits_config_options_when_requested() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let manager = Arc::new(AppControlManager::default());
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();

    let agent = service::create_agent_connection(
        &db,
        "Create Agent".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .unwrap();
    acp.probed_options
        .lock()
        .await
        .insert(agent.id.clone(), sample_config_options());

    let project = service::create_project(
        &db,
        "Create Project".to_string(),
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
        &db,
        Some(project.id.clone()),
        "Captain".to_string(),
        Some(agent.id.clone()),
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let srv =
        AppControlMcpServer::start_with_acp(db.clone(), manager, Arc::downgrade(&acp), None)
            .await
            .expect("start app_control mcp");

    // 1. Default call includes configOptions
    let default_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "app_create_session",
                "arguments": {
                    "projectId": project.id,
                    "title": "Default Child",
                    "model": "claude-opus-4",
                    "mode": "plan"
                }
            }
        }),
    )
    .await;
    let default_data = parse_tool_data(&default_resp);
    assert_eq!(default_data["configOptions"].as_array().unwrap().len(), 3);
    assert_eq!(default_data["resolvedModel"], "claude-opus-4");
    assert_eq!(default_data["resolvedMode"], "plan");

    // 2. Lean call with includeConfigOptions=false omits configOptions while preserving session & resolved fields
    let lean_resp = post_mcp(
        srv.port,
        srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_create_session",
                "arguments": {
                    "projectId": project.id,
                    "title": "Lean Child",
                    "model": "claude-opus-4",
                    "mode": "plan",
                    "thoughtLevel": "high",
                    "includeConfigOptions": false
                }
            }
        }),
    )
    .await;
    let lean_data = parse_tool_data(&lean_resp);
    assert!(
        lean_data.get("configOptions").is_none(),
        "configOptions must be omitted when includeConfigOptions=false, got: {}",
        lean_data
    );
    assert_eq!(lean_data["session"]["title"], "Lean Child");
    assert_eq!(lean_data["resolvedModel"], "claude-opus-4");
    assert_eq!(lean_data["resolvedMode"], "plan");
    assert_eq!(lean_data["thoughtLevel"], "high");
    assert_eq!(lean_data["queued"], false);
    assert_eq!(lean_data["promptDispatched"], false);
}

#[tokio::test]
async fn app_list_wakeups_supports_session_id_and_include_children_across_mcp_servers() {
    let db = init_memory_db().await.expect("init db");
    let acp = Arc::new(AcpSessionManager::default());
    let manager = Arc::new(AppControlManager::default());
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .unwrap();

    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let child_merge = service::create_session_with_worker_and_kind(
        &db,
        None,
        "PR #410 Merge Helper".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child_merge.id)
        .execute(&db)
        .await
        .unwrap();

    let child_release = service::create_session_with_worker_and_kind(
        &db,
        None,
        "v1.4 Release Watcher".to_string(),
        None,
        None,
        Some(SESSION_KIND_HELPER.to_string()),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
        .bind(&captain.id)
        .bind(&child_release.id)
        .execute(&db)
        .await
        .unwrap();

    let unrelated = service::create_session(&db, None, "Unrelated Chat".to_string(), None)
        .await
        .unwrap();

    // Schedule pending wakeups with distinct fire times to verify soonest-first ordering
    let wk_merge = schedule_captain_wakeup(
        &db,
        &child_merge.id,
        simple_wakeup_input(30, "Wait for PR #410 CI green", "pr-410"),
    )
    .await
    .unwrap();
    let wk_captain = schedule_captain_wakeup(
        &db,
        &captain.id,
        simple_wakeup_input(60, "Check overall release status", "captain-check"),
    )
    .await
    .unwrap();
    let wk_release = schedule_captain_wakeup(
        &db,
        &child_release.id,
        simple_wakeup_input(90, "Wait for tag build artifacts", "v1.4-build"),
    )
    .await
    .unwrap();
    let _wk_unrelated = schedule_captain_wakeup(
        &db,
        &unrelated.id,
        simple_wakeup_input(15, "Unrelated timer", "unrelated"),
    )
    .await
    .unwrap();

    let app_srv =
        AppControlMcpServer::start_with_acp(db.clone(), manager, Arc::downgrade(&acp), None)
            .await
            .expect("start helix-app");
    let wakeups_srv = WakeupsMcpServer::start(db.clone(), None)
        .await
        .expect("start helix-wakeups");

    // Verify helix-wakeups tools/list exposes new optional parameters
    let wk_tools_resp = post_mcp(
        wakeups_srv.port,
        wakeups_srv.bearer_token(),
        Some(&captain.id),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    let wk_list_tool = wk_tools_resp["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "app_list_wakeups")
        .expect("app_list_wakeups in helix-wakeups");
    assert!(wk_list_tool["inputSchema"]["properties"]
        .get("sessionId")
        .is_some());
    assert!(wk_list_tool["inputSchema"]["properties"]
        .get("includeChildren")
        .is_some());

    // 1. Default no-arg call stays strictly scoped to calling session
    for (port, token) in [
        (app_srv.port, app_srv.bearer_token()),
        (wakeups_srv.port, wakeups_srv.bearer_token()),
    ] {
        let resp = post_mcp(
            port,
            token,
            Some(&captain.id),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "app_list_wakeups", "arguments": {} }
            }),
        )
        .await;
        let data = parse_tool_data(&resp);
        assert_eq!(data["sessionId"], captain.id);
        assert_eq!(data["count"], 1);
        assert_eq!(data["wakeups"][0]["id"], wk_captain.id);
    }

    // 2. sessionId targeting a child session works on both helix-app and helix-wakeups
    for (port, token) in [
        (app_srv.port, app_srv.bearer_token()),
        (wakeups_srv.port, wakeups_srv.bearer_token()),
    ] {
        let resp = post_mcp(
            port,
            token,
            Some(&captain.id),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "app_list_wakeups",
                    "arguments": { "sessionId": child_merge.id }
                }
            }),
        )
        .await;
        let data = parse_tool_data(&resp);
        assert_eq!(data["sessionId"], child_merge.id);
        assert_eq!(data["sessionTitle"], "PR #410 Merge Helper");
        assert_eq!(data["count"], 1);
        assert_eq!(data["wakeups"][0]["id"], wk_merge.id);
        assert_eq!(data["wakeups"][0]["sessionId"], child_merge.id);
        assert_eq!(data["wakeups"][0]["sessionTitle"], "PR #410 Merge Helper");
    }

    // 3. includeChildren=true returns Captain + direct children ordered soonest-first (excluding unrelated)
    for (port, token, tool_name) in [
        (app_srv.port, app_srv.bearer_token(), "app_list_wakeups"),
        (
            app_srv.port,
            app_srv.bearer_token(),
            "captain_list_wakeups",
        ),
        (
            wakeups_srv.port,
            wakeups_srv.bearer_token(),
            "app_list_wakeups",
        ),
    ] {
        let resp = post_mcp(
            port,
            token,
            Some(&captain.id),
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": tool_name,
                    "arguments": { "includeChildren": true }
                }
            }),
        )
        .await;
        let data = parse_tool_data(&resp);
        assert_eq!(data["sessionId"], captain.id);
        assert_eq!(data["includeChildren"], true);
        assert_eq!(data["count"], 3);
        let wakeups = data["wakeups"].as_array().unwrap();
        let ids: Vec<&str> = wakeups.iter().filter_map(|w| w["id"].as_str()).collect();
        assert_eq!(
            ids,
            vec![
                wk_merge.id.as_str(),
                wk_captain.id.as_str(),
                wk_release.id.as_str()
            ],
            "wakeups should be ordered soonest-first and exclude unrelated sessions"
        );
        assert_eq!(wakeups[0]["sessionId"], child_merge.id);
        assert_eq!(wakeups[0]["sessionTitle"], "PR #410 Merge Helper");
        assert_eq!(wakeups[1]["sessionId"], captain.id);
        assert_eq!(wakeups[1]["sessionTitle"], "Workspace Captain");
        assert_eq!(wakeups[2]["sessionId"], child_release.id);
        assert_eq!(wakeups[2]["sessionTitle"], "v1.4 Release Watcher");
    }

    // 4. Sandboxed helix-wakeups denies non-parent inspecting an unrelated session
    let denied = post_mcp(
        wakeups_srv.port,
        wakeups_srv.bearer_token(),
        Some(&child_merge.id),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "app_list_wakeups",
                "arguments": { "sessionId": unrelated.id }
            }
        }),
    )
    .await;
    assert_eq!(denied["result"]["isError"], json!(true));
    assert_eq!(
        parse_tool_text(&denied)["error"]["code"],
        "PERMISSION_DENIED"
    );

    // 5. Nonexistent sessionId returns NOT_FOUND
    let missing = post_mcp(
        app_srv.port,
        app_srv.bearer_token(),
        Some(&captain.id),
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "app_list_wakeups",
                "arguments": { "sessionId": "does-not-exist" }
            }
        }),
    )
    .await;
    assert_eq!(missing["result"]["isError"], json!(true));
    assert_eq!(parse_tool_text(&missing)["error"]["code"], "NOT_FOUND");
}

#[tokio::test]
async fn captain_system_prompt_includes_lean_mcp_and_jargon_free_user_copy_rules() {
    let db = init_memory_db().await.expect("init db");
    let captain = service::create_session_with_worker_and_kind(
        &db,
        None,
        "Workspace Captain".to_string(),
        None,
        None,
        Some(SESSION_KIND_CAPTAIN.to_string()),
    )
    .await
    .unwrap();

    let prompt = build_captain_system_prompt(&captain, None);

    // Lean MCP call guidance
    assert!(
        prompt.contains("includeConfigOptions: false")
            && prompt.contains("recentMessageLimit: 0")
            && prompt.contains("fullLastMessage: true"),
        "Captain prompt must instruct lean app_get_session_status / app_create_session flags:\n{}",
        prompt
    );
    assert!(
        prompt.contains("app_list_wakeups") && prompt.contains("includeChildren: true"),
        "Captain prompt must mention child-aware app_list_wakeups:\n{}",
        prompt
    );

    // Jargon-free user-facing copy guidance
    assert!(
        prompt.contains("captain_post_message")
            && prompt.contains("suggestedActions")
            && prompt.contains("natural and human-readable")
            && prompt.contains("0-token helix-wakeups"),
        "Captain prompt must warn against exposing internal wakeup/tool jargon in user-facing copy:\n{}",
        prompt
    );

    // Clickable link guidance
    assert!(
        prompt.contains("file:///")
            && prompt.contains("Clickable links for everything shareable"),
        "Captain prompt must require clickable local file and GitHub links:\n{}",
        prompt
    );
}
