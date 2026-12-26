use std::sync::Arc;

use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_memory_db;
use helix_core::service::{self, AcpSessionManager};
use helix_core::webhooks::compute_hmac_sha256_hex;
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
async fn http_webhook_endpoint_and_rpc_end_to_end() {
    let db = init_memory_db().await.unwrap();
    let token = "test-webhook-rpc-token";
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
        "Webhook HTTP Project".to_string(),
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

    // 1. Create webhook automation via RPC
    let created = rpc_call(
        &client,
        &base,
        token,
        "create_automation",
        json!({
            "input": {
                "name": "PR Review Queue",
                "projectId": project.id,
                "triggerType": "webhook",
                "webhookProvider": "github",
                "executionMode": "enqueue_task",
                "promptTemplate": "Review PR #{{event.number}}: {{event.title}} ({{event.branch}})",
                "eventFilterJson": serde_json::to_string(&json!({
                    "eventTypes": ["pull_request"],
                    "actions": ["opened"]
                })).unwrap(),
                "enabled": true,
                "notifyOnFailure": true
            }
        }),
    )
    .await;
    let auto_id = created["id"].as_str().unwrap().to_string();
    let trigger_id = created["webhookTriggerId"].as_str().unwrap().to_string();
    assert_eq!(created["hasWebhookSecret"], true);
    assert_eq!(created["triggerType"], "webhook");

    // 2. Rotate secret via RPC
    let rotated = rpc_call(
        &client,
        &base,
        token,
        "rotate_automation_webhook_secret",
        json!({ "id": auto_id }),
    )
    .await;
    let secret = rotated["secret"].as_str().unwrap().to_string();
    assert!(secret.starts_with("whsec_"));

    // 3. Test webhook preview via RPC
    let sample_payload = json!({
        "action": "opened",
        "pull_request": {
            "number": 77,
            "title": "Add webhook support",
            "head": { "ref": "feat/webhooks" },
            "base": { "ref": "main" },
            "html_url": "https://github.com/acme/helix/pull/77"
        }
    });
    let sample_str = serde_json::to_string(&sample_payload).unwrap();
    let preview = rpc_call(
        &client,
        &base,
        token,
        "test_automation_webhook",
        json!({
            "input": {
                "automationId": auto_id,
                "headers": { "X-GitHub-Event": "pull_request" },
                "payloadJson": sample_str
            }
        }),
    )
    .await;
    assert_eq!(preview["validPayload"], true);
    assert_eq!(preview["matchedFilter"], true);
    assert_eq!(
        preview["renderedPrompt"],
        "Review PR #77: Add webhook support (feat/webhooks)"
    );

    // 4. Unknown trigger_id -> 404
    let not_found = client
        .post(format!("{base}/api/webhooks/whk_does_not_exist"))
        .body(sample_str.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(not_found.status(), reqwest::StatusCode::NOT_FOUND);

    // 5. Invalid signature -> 401 + persistent failure notification
    let bad_resp = client
        .post(format!("{base}/api/webhooks/{trigger_id}"))
        .header("X-GitHub-Event", "pull_request")
        .header("X-GitHub-Delivery", "http-deliv-1")
        .header("X-Hub-Signature-256", "sha256=deadbeef")
        .body(sample_str.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    let bad_body: Value = bad_resp.json().await.unwrap();
    assert_eq!(bad_body["status"], "rejected_signature");

    let notifs = rpc_call(
        &client,
        &base,
        token,
        "list_notifications",
        json!({ "filter": { "projectId": project.id } }),
    )
    .await;
    assert_eq!(notifs.as_array().unwrap().len(), 1);
    assert_eq!(notifs[0]["kind"], "webhook_failure");

    // 6. Valid X-Hub-Signature-256 -> 202 + enqueues task
    let sig = format!(
        "sha256={}",
        compute_hmac_sha256_hex(&secret, sample_str.as_bytes())
    );
    let ok_resp = client
        .post(format!("{base}/api/webhooks/{trigger_id}"))
        .header("X-GitHub-Event", "pull_request")
        .header("X-GitHub-Delivery", "http-deliv-1")
        .header("X-Hub-Signature-256", &sig)
        .body(sample_str.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), reqwest::StatusCode::ACCEPTED);
    let ok_body: Value = ok_resp.json().await.unwrap();
    assert_eq!(ok_body["status"], "accepted");
    assert!(ok_body["queuedTaskId"].as_str().is_some());

    // 7. Duplicate delivery ID -> 200 duplicate
    let dup_resp = client
        .post(format!("{base}/api/webhooks/{trigger_id}"))
        .header("X-GitHub-Event", "pull_request")
        .header("X-GitHub-Delivery", "http-deliv-1")
        .header("X-Hub-Signature-256", &sig)
        .body(sample_str.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(dup_resp.status(), reqwest::StatusCode::OK);
    let dup_body: Value = dup_resp.json().await.unwrap();
    assert_eq!(dup_body["status"], "duplicate");

    // 8. Valid X-Gitlab-Token (verifies header redaction in delivery log too) -> 202
    let gl_resp = client
        .post(format!("{base}/api/webhooks/{trigger_id}"))
        .header("X-GitHub-Event", "pull_request")
        .header("X-Gitlab-Event-UUID", "gl-uuid-2")
        .header("X-Gitlab-Token", &secret)
        .body(sample_str.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(gl_resp.status(), reqwest::StatusCode::ACCEPTED);
    let gl_body: Value = gl_resp.json().await.unwrap();
    let gl_delivery_id = gl_body["deliveryRecordId"].as_str().unwrap().to_string();

    // 9. Pause project -> 200 skipped_project_paused
    rpc_call(
        &client,
        &base,
        token,
        "set_project_lifecycle_status",
        json!({ "id": project.id, "lifecycleStatus": "paused" }),
    )
    .await;
    let paused_resp = client
        .post(format!("{base}/api/webhooks/{trigger_id}"))
        .header("X-GitHub-Event", "pull_request")
        .header("X-GitHub-Delivery", "http-deliv-3")
        .header("X-Hub-Signature-256", &sig)
        .body(sample_str)
        .send()
        .await
        .unwrap();
    assert_eq!(paused_resp.status(), reqwest::StatusCode::OK);
    let paused_body: Value = paused_resp.json().await.unwrap();
    assert_eq!(paused_body["status"], "skipped_project_paused");

    // 10. Delivery logs RPC & redaction check
    let deliveries = rpc_call(
        &client,
        &base,
        token,
        "list_webhook_deliveries",
        json!({ "automationId": auto_id, "limit": 20 }),
    )
    .await;
    assert_eq!(deliveries.as_array().unwrap().len(), 5);

    let gl_delivery = rpc_call(
        &client,
        &base,
        token,
        "get_webhook_delivery",
        json!({ "id": gl_delivery_id }),
    )
    .await;
    let headers_json = gl_delivery["requestHeadersJson"].as_str().unwrap();
    assert!(!headers_json.contains(&secret));
    assert!(headers_json.contains("[REDACTED]"));

    // Verify exactly 2 tasks enqueued into Mission Control's Task Queue
    let queued = rpc_call(
        &client,
        &base,
        token,
        "list_all_queued_tasks",
        json!({ "projectId": project.id }),
    )
    .await;
    assert_eq!(queued.as_array().unwrap().len(), 2);

    server.abort();
}
