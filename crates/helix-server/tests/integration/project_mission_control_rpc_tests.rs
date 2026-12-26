use std::sync::Arc;

use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager};
use helix_server::{build_router, ServerState};
use serde_json::{json, Value};
use tokio::net::TcpListener;

async fn rpc_call(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    command: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{base}/api/rpc/{command}"))
        .bearer_auth(token)
        .header("X-Helix-Device-Id", "test-dev")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "RPC {command} failed ({status}): {text}"
    );
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

#[tokio::test]
async fn rpc_project_mission_control_metadata_rollup_and_global_queue_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let token = "test-mc-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let p1 = service::create_project(
        &db,
        "MC Alpha".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let p2 = service::create_project(
        &db,
        "MC Beta".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let state = ServerState::with_shared(db, Arc::new(AcpSessionManager::default()));
    let router = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. Metadata mutations
    let pinned = rpc_call(
        &client,
        &base,
        token,
        "set_project_pinned",
        json!({ "id": p2.id, "pinned": true }),
    )
    .await;
    assert_eq!(pinned["pinned"], true);

    let grouped = rpc_call(
        &client,
        &base,
        token,
        "set_project_group",
        json!({ "id": p1.id, "groupName": "Work" }),
    )
    .await;
    assert_eq!(grouped["group_name"], "Work");

    let paused = rpc_call(
        &client,
        &base,
        token,
        "set_project_lifecycle_status",
        json!({ "id": p1.id, "lifecycleStatus": "paused" }),
    )
    .await;
    assert_eq!(paused["lifecycle_status"], "paused");

    let meta = rpc_call(
        &client,
        &base,
        token,
        "update_project_metadata",
        json!({
            "id": p2.id,
            "input": { "accentColor": "#10b981", "sortOrder": 3 }
        }),
    )
    .await;
    assert_eq!(meta["accent_color"], "#10b981");
    assert_eq!(meta["sort_order"], 3);

    // 2. Reorder projects
    let reordered = rpc_call(
        &client,
        &base,
        token,
        "reorder_projects",
        json!({ "projectIds": [p1.id, p2.id] }),
    )
    .await;
    let arr = reordered.as_array().unwrap();
    assert_eq!(arr.len(), 2);
    // p2 is pinned so it stays first
    assert_eq!(arr[0]["id"], p2.id);

    // 3. Create queued task & check rollup + cross-project list
    let _task = rpc_call(
        &client,
        &base,
        token,
        "create_queued_task",
        json!({
            "input": {
                "projectId": p2.id,
                "title": "Ship Mission Control",
                "prompt": "Implement dashboard",
                "useWorktree": false
            }
        }),
    )
    .await;

    let rollup = rpc_call(&client, &base, token, "get_project_activity_rollup", json!({})).await;
    let summaries = rollup.as_array().unwrap();
    assert_eq!(summaries.len(), 2);
    let p2_summary = summaries
        .iter()
        .find(|s| s["projectId"] == p2.id)
        .unwrap();
    assert_eq!(p2_summary["queuedTasksCount"], 1);
    assert_eq!(p2_summary["healthState"], "queued_paused");

    let p1_summary = rpc_call(
        &client,
        &base,
        token,
        "get_project_activity_summary",
        json!({ "projectId": p1.id }),
    )
    .await;
    assert_eq!(p1_summary["healthState"], "paused");

    let all_tasks = rpc_call(
        &client,
        &base,
        token,
        "list_all_queued_tasks",
        json!({ "statuses": ["queued"] }),
    )
    .await;
    let task_arr = all_tasks.as_array().unwrap();
    assert_eq!(task_arr.len(), 1);
    assert_eq!(task_arr[0]["projectName"], "MC Beta");
    assert_eq!(task_arr[0]["projectAccentColor"], "#10b981");

    // 4. Global pause/resume
    let paused_state = rpc_call(&client, &base, token, "pause_all_task_queues", json!({})).await;
    assert_eq!(paused_state["globalPaused"], true);

    let cur_state = rpc_call(&client, &base, token, "get_global_task_queue_state", json!({})).await;
    assert_eq!(cur_state["globalPaused"], true);

    let resumed_state = rpc_call(&client, &base, token, "resume_all_task_queues", json!({})).await;
    assert_eq!(resumed_state["globalPaused"], false);

    server.abort();
}
