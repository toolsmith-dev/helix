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
async fn rpc_automations_and_task_queue_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let token = "test-auto-queue-rpc-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "test-dev",
        "Test Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let project = service::create_project(
        &db,
        "RPC Queue Project".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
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

    // 1. preview_cron_schedule
    let preview = rpc_call(
        &client,
        &base,
        token,
        "preview_cron_schedule",
        json!({ "cronExpression": "0 9 * * 1-5", "timezone": "UTC", "count": 3 }),
    )
    .await;
    assert_eq!(preview["valid"], true);
    assert_eq!(preview["nextRuns"].as_array().unwrap().len(), 3);

    // 2. create_automation & list_automations & toggle_automation_enabled
    let auto = rpc_call(
        &client,
        &base,
        token,
        "create_automation",
        json!({
            "input": {
                "name": "Weekday Standup Summary",
                "projectId": project.id,
                "promptTemplate": "Summarize PRs for {{project}} on {{date}}",
                "cronExpression": "0 9 * * 1-5",
                "timezone": "UTC",
                "enabled": true
            }
        }),
    )
    .await;
    let auto_id = auto["id"].as_str().unwrap().to_string();
    assert_eq!(auto["name"], "Weekday Standup Summary");

    let autos = rpc_call(
        &client,
        &base,
        token,
        "list_automations",
        json!({ "projectId": project.id }),
    )
    .await;
    assert_eq!(autos.as_array().unwrap().len(), 1);

    let toggled = rpc_call(
        &client,
        &base,
        token,
        "toggle_automation_enabled",
        json!({ "id": auto_id, "enabled": false }),
    )
    .await;
    assert_eq!(toggled["enabled"], false);

    // 3. Task Queue Config & CRUD & Cancel / Retry / Link PR
    let cfg = rpc_call(
        &client,
        &base,
        token,
        "update_project_task_queue_config",
        json!({
            "projectId": project.id,
            "input": { "maxConcurrency": 3, "autoStart": false }
        }),
    )
    .await;
    assert_eq!(cfg["maxConcurrency"], 3);
    assert_eq!(cfg["autoStart"], false);

    let task = rpc_call(
        &client,
        &base,
        token,
        "create_queued_task",
        json!({
            "input": {
                "projectId": project.id,
                "title": "Implement health endpoint",
                "prompt": "Add /healthz route with tests",
                "priority": 1
            }
        }),
    )
    .await;
    let task_id = task["id"].as_str().unwrap().to_string();
    assert_eq!(task["status"], "queued");

    let cancelled = rpc_call(
        &client,
        &base,
        token,
        "cancel_queued_task",
        json!({ "id": task_id }),
    )
    .await;
    assert_eq!(cancelled["status"], "cancelled");

    let retried = rpc_call(
        &client,
        &base,
        token,
        "retry_queued_task",
        json!({ "id": task_id }),
    )
    .await;
    assert_eq!(retried["status"], "queued");

    let linked = rpc_call(
        &client,
        &base,
        token,
        "link_queued_task_pr",
        json!({ "id": task_id, "prUrl": "https://github.com/org/repo/pull/10", "markDone": true }),
    )
    .await;
    assert_eq!(linked["status"], "done");
    assert_eq!(linked["prUrl"], "https://github.com/org/repo/pull/10");

    rpc_call(
        &client,
        &base,
        token,
        "delete_automation",
        json!({ "id": auto_id }),
    )
    .await;

    server.abort();
}
