use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::service::AcpSessionManager;
use helix_server::{build_router, ServerState};

async fn start_test_server() -> (String, String, helix_core::db::Db, Arc<AcpSessionManager>) {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let state = ServerState::with_shared(db.clone(), Arc::clone(&acp_manager));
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
            "deviceId": "test-device",
            "deviceName": "Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token, db, acp_manager)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "rpc {} failed with status {}",
        cmd,
        resp.status()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn test_captain_mode_rpc_create_list_messages_and_live_state() {
    let (base_url, token, db, _acp) = start_test_server().await;
    let client = reqwest::Client::new();

    // Create project
    let proj = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Captain Project",
            "description": "",
            "instructions": "",
            "workingDir": "/tmp/cap-proj"
        }),
    )
    .await;
    let project_id = proj["id"].as_str().unwrap().to_string();

    // Create project-scoped Captain session
    let proj_captain = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Captain · Captain Project",
            "sessionKind": "captain"
        }),
    )
    .await;
    assert_eq!(proj_captain["session_kind"], json!("captain"));
    assert_eq!(proj_captain["project_id"], json!(project_id));

    // Create workspace-wide Captain session
    let ws_captain = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": null,
            "title": "Workspace Captain",
            "sessionKind": "captain"
        }),
    )
    .await;
    assert_eq!(ws_captain["session_kind"], json!("captain"));
    assert!(ws_captain["project_id"].is_null());

    let ws_id = ws_captain["id"].as_str().unwrap().to_string();

    // Insert 1 visible message and 1 internal message
    let _ = rpc(
        &client,
        &base_url,
        &token,
        "create_message",
        json!({
            "sessionId": ws_id,
            "role": "user",
            "content": "Coordinate across projects"
        }),
    )
    .await;
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, visibility, created_at) VALUES (?, ?, 'assistant', 'internal scratch', '[]', 'internal', CURRENT_TIMESTAMP)",
    )
    .bind("internal-msg-1")
    .bind(&ws_id)
    .execute(&db)
    .await
    .unwrap();

    // Default list_messages_for_session excludes internal messages
    let visible = rpc(
        &client,
        &base_url,
        &token,
        "list_messages_for_session",
        json!({ "sessionId": ws_id }),
    )
    .await;
    assert_eq!(visible.as_array().unwrap().len(), 1);
    assert_eq!(visible[0]["visibility"], json!("visible"));

    // includeInternal: true returns both visible and internal messages
    let all = rpc(
        &client,
        &base_url,
        &token,
        "list_messages_for_session",
        json!({ "sessionId": ws_id, "includeInternal": true }),
    )
    .await;
    assert_eq!(all.as_array().unwrap().len(), 2);

    // get_captain_live_state returns idle state
    let live = rpc(
        &client,
        &base_url,
        &token,
        "get_captain_live_state",
        json!({ "sessionId": ws_id }),
    )
    .await;
    assert_eq!(live["sessionId"], json!(ws_id));
    assert_eq!(live["state"], json!("idle"));
    assert_eq!(live["activeChildCount"], json!(0));
}

#[tokio::test]
async fn test_captain_workstreams_and_forwarded_permission_rpc() {
    let (base_url, token, db, acp) = start_test_server().await;
    let client = reqwest::Client::new();

    let proj = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "RPC Workstreams Project",
            "description": "",
            "instructions": "",
            "workingDir": "/tmp/rpc-ws"
        }),
    )
    .await;
    let project_id = proj["id"].as_str().unwrap().to_string();

    let captain = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Captain RPC",
            "sessionKind": "captain"
        }),
    )
    .await;
    let captain_id = captain["id"].as_str().unwrap().to_string();

    let child = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Child Feature A"
        }),
    )
    .await;
    let child_id = child["id"].as_str().unwrap().to_string();
    sqlx::query("UPDATE sessions SET parent_session_id = ?, worktree_branch = ? WHERE id = ?")
        .bind(&captain_id)
        .bind("feat/feature-a")
        .bind(&child_id)
        .execute(&db)
        .await
        .unwrap();

    // Register a pending permission on the child with Captain parent metadata
    let (tx, rx) = tokio::sync::oneshot::channel();
    let request_id = "rpc-perm-child-1".to_string();
    let mut payload = json!({
        "requestId": request_id,
        "sessionId": child_id,
        "title": "Run tests",
        "toolName": "bash",
        "options": [
            { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
            { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
        ]
    });
    helix_core::captain::enrich_child_permission_payload(&db, &child_id, &mut payload)
        .await
        .expect("enrich child perm payload");

    acp.pending_permissions.lock().await.insert(
        request_id.clone(),
        helix_core::service::PendingPermission {
            session_id: child_id.clone(),
            project_id: Some(project_id.clone()),
            tool_name: "bash".to_string(),
            event_payload: payload,
            created_at: chrono::Utc::now(),
            tx,
        },
    );

    // list_captain_workstreams RPC returns the child with pending permission flag
    let workstreams = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_workstreams",
        json!({ "sessionId": captain_id }),
    )
    .await;
    let arr = workstreams.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["sessionId"], json!(child_id));
    assert_eq!(arr[0]["worktreeBranch"], json!("feat/feature-a"));
    assert_eq!(arr[0]["hasPendingPermission"], json!(true));
    assert_eq!(arr[0]["parentSessionId"], json!(captain_id));

    // list_all_workstreams RPC returns cross-project Captain workstreams
    let all_workstreams = rpc(
        &client,
        &base_url,
        &token,
        "list_all_workstreams",
        json!({ "projectId": project_id, "includeDismissed": true }),
    )
    .await;
    let all_arr = all_workstreams.as_array().unwrap();
    assert_eq!(all_arr.len(), 1);
    assert_eq!(all_arr[0]["sessionId"], json!(child_id));
    assert_eq!(all_arr[0]["parentSessionId"], json!(captain_id));
    assert_eq!(all_arr[0]["hasPendingPermission"], json!(true));

    // get_session_live_state on Captain returns the forwarded child permission
    let live = rpc(
        &client,
        &base_url,
        &token,
        "get_session_live_state",
        json!({ "sessionId": captain_id }),
    )
    .await;
    let perms = live["pendingPermissions"].as_array().unwrap();
    assert_eq!(perms.len(), 1);
    assert_eq!(perms[0]["parentSessionId"], json!(captain_id));
    assert_eq!(perms[0]["childSessionTitle"], json!("Child Feature A"));

    // Approve via respond_permission RPC from Captain thread
    let _ = rpc(
        &client,
        &base_url,
        &token,
        "respond_permission",
        json!({
            "requestId": request_id,
            "optionId": "allow"
        }),
    )
    .await;

    let decision = rx.await.expect("child permission resolved");
    assert_eq!(decision.as_deref(), Some("allow"));
}

#[tokio::test]
async fn test_captain_planning_sessions_http_and_rpc() {
    let (base_url, token, _db, _acp) = start_test_server().await;
    let client = reqwest::Client::new();

    let proj = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Plan HTTP Repo",
            "description": "",
            "instructions": "",
            "workingDir": "/tmp/plan-http-repo"
        }),
    )
    .await;
    let project_id = proj["id"].as_str().unwrap().to_string();

    let captain = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": null,
            "title": "Workspace Captain",
            "sessionKind": "captain"
        }),
    )
    .await;
    let captain_id = captain["id"].as_str().unwrap().to_string();

    // Create a planning session via create_session RPC
    let plan = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Grill Me: Issue 135",
            "sessionKind": "planning",
            "parentSessionId": captain_id
        }),
    )
    .await;
    assert_eq!(plan["session_kind"], json!("planning"));
    assert_eq!(plan["parent_session_id"], json!(captain_id));
    assert_eq!(plan["project_id"], json!(project_id));
    let plan_id = plan["id"].as_str().unwrap().to_string();

    // Create a normal workstream child for comparison
    let ws = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Build Feature",
            "sessionKind": "standard",
            "parentSessionId": captain_id
        }),
    )
    .await;
    let ws_id = ws["id"].as_str().unwrap().to_string();

    // list_captain_plans RPC returns ONLY the planning session
    let rpc_plans = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_plans",
        json!({ "sessionId": captain_id }),
    )
    .await;
    let rpc_plans_arr = rpc_plans.as_array().unwrap();
    assert_eq!(rpc_plans_arr.len(), 1);
    assert_eq!(rpc_plans_arr[0]["id"], json!(plan_id));

    // GET /api/sessions/{id}/plans HTTP endpoint returns ONLY the planning session
    let http_resp = client
        .get(format!("{}/api/sessions/{}/plans", base_url, captain_id))
        .bearer_auth(&token)
        .header("X-Helix-Device-Id", "test-device")
        .send()
        .await
        .unwrap();
    assert!(http_resp.status().is_success());
    let http_plans: Value = http_resp.json().await.unwrap();
    let http_plans_arr = http_plans.as_array().unwrap();
    assert_eq!(http_plans_arr.len(), 1);
    assert_eq!(http_plans_arr[0]["id"], json!(plan_id));

    // list_captain_workstreams RPC excludes the planning session
    let workstreams = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_workstreams",
        json!({ "sessionId": captain_id }),
    )
    .await;
    let ws_arr = workstreams.as_array().unwrap();
    assert_eq!(ws_arr.len(), 1);
    assert_eq!(ws_arr[0]["sessionId"], json!(ws_id));

    // delete_session removes the planning draft cleanly
    let _ = rpc(
        &client,
        &base_url,
        &token,
        "delete_session",
        json!({ "id": plan_id }),
    )
    .await;

    let rpc_plans_after = rpc(
        &client,
        &base_url,
        &token,
        "list_captain_plans",
        json!({ "sessionId": captain_id }),
    )
    .await;
    assert_eq!(rpc_plans_after.as_array().unwrap().len(), 0);
}
