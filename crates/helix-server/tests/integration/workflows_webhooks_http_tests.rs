use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State as AxumState;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::app_control::mcp::{
    app_control_workspace_tool_definitions, validate_tool_params, WORKSPACE_TOOL_NAMES,
};
use helix_core::app_control::workspace::{call_workspace_tool, WorkspaceContext};
use helix_core::app_control::AppControlManager;
use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
use helix_core::webhooks::{compute_hmac_sha256_hex, constant_time_eq};
use helix_core::workflows::{
    set_outbound_retry_base_delay_ms, ALL_WORKFLOW_OUTBOUND_EVENTS,
    DEFAULT_WORKFLOW_WEBHOOK_RATE_LIMIT_PER_MINUTE, MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
    WORKFLOW_DELIVERY_STATUS_REJECTED_RATE_LIMITED, WORKFLOW_EVENT_GATE_AWAITING,
    WORKFLOW_EVENT_GATE_RESOLVED, WORKFLOW_EVENT_RUN_COMPLETED, WORKFLOW_EVENT_RUN_FAILED,
    WORKFLOW_EVENT_RUN_STARTED,
};
use helix_server::{build_router, ServerState};

struct TempDir {
    path: PathBuf,
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let unique = format!(
            "{}-{}-{}-{}",
            prefix,
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &PathBuf {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

async fn start_test_server() -> (Arc<ServerState>, String, String, tokio::task::JoinHandle<()>) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [0x77; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db, acp_manager);
    let code = state.auth.generate_pairing_code().await.code;
    let app = build_router(Arc::clone(&state), None);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "wf-webhooks-http-device",
            "deviceName": "Workflow Webhooks HTTP Test"
        }))
        .send()
        .await
        .expect("pair request")
        .json()
        .await
        .expect("pair json");
    let token = pair_resp["token"]
        .as_str()
        .expect("pair token")
        .to_string();

    (state, base_url, token, server)
}

async fn rpc_call(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    command: &str,
    args: Value,
) -> Value {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, command))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "wf-webhooks-http-device")
        .json(&args)
        .send()
        .await
        .expect("send rpc request");
    let status = resp.status();
    let body = resp.text().await.expect("read rpc body");
    assert!(
        status.is_success(),
        "RPC '{}' failed with {}: {}",
        command,
        status,
        body
    );
    serde_json::from_str(&body).unwrap_or(Value::Null)
}

async fn wait_for_rpc_run_status(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> Value {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = rpc_call(
            client,
            base_url,
            token,
            "get_teamwork_run_snapshot",
            json!({ "runId": run_id }),
        )
        .await;
        let status = snap["run"]["status"].as_str().unwrap_or("");
        if expected.contains(&status) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for RPC run {} to reach {:?}; current snap={}",
            run_id,
            expected,
            snap
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn count_runs(state: &ServerState) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(1) FROM teamwork_runs")
        .fetch_one(&state.db)
        .await
        .expect("count teamwork_runs")
}

async fn count_sessions(state: &ServerState) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(1) FROM sessions")
        .fetch_one(&state.db)
        .await
        .expect("count sessions")
}

fn build_triage_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: HTTP Webhook Issue Triage
description: Triggered over HTTP with HMAC verification, JSONPath mapping, and filter rules
version: 1
category: automation
mode: strict
inputs:
  issue_number:
    type: number
    required: true
  issue_title:
    type: string
    required: true
    primary: true
  commit_sha:
    type: string
    required: false
  is_draft:
    type: boolean
    required: false
    default: false
triggers:
  webhook:
    enabled: true
    authMode: hmac_sha256
    replayWindowSeconds: 300
    inputMapping:
      issue_number: $.issue.number
      issue_title: $.issue.title
      commit_sha: $.commits[0].id
      is_draft: $.issue.draft
    filterRules:
      actions:
        - opened
      rules:
        - path: $.issue.state
          operator: equals
          value: open
stages:
  - id: verify
    name: Automated Check
    steps:
      - id: echo_inputs
        kind: check
        title: Echo Mapped Inputs
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd = cmd_echo_stdout("ISSUE=${{ inputs.issue_number }}:${{ inputs.issue_title }}")
            .replace('"', "\\\"")
    )
}

#[tokio::test]
async fn http_inbound_auth_timestamp_replay_window_and_idempotency() {
    let (state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-wf-wh-cat1");

    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Webhook Cat1 Project",
            "description": "",
            "instructions": "",
            "workingDir": workspace.path().to_string_lossy().to_string(),
        }),
    )
    .await;
    let project_id = proj["id"].as_str().expect("project id").to_string();

    let saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "cat1-triage",
                "format": "yaml",
                "rawContent": build_triage_workflow_yaml("cat1-triage"),
            }
        }),
    )
    .await;
    let workflow_id = saved["summary"]["workflowId"]
        .as_str()
        .expect("workflowId")
        .to_string();

    // 1. Unknown slug -> 404
    let resp_404 = client
        .post(format!("{}/api/webhooks/workflows/does-not-exist", base_url))
        .body("{}")
        .send()
        .await
        .expect("404 req");
    assert_eq!(resp_404.status(), reqwest::StatusCode::NOT_FOUND);

    // 2. Create inbound endpoint via RPC (inherits triggers.webhook)
    let created = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_webhook_endpoint",
        json!({
            "input": {
                "projectId": project_id,
                "workflowId": workflow_id,
                "workflowSlug": "cat1-triage",
                "authMode": "hmac_sha256",
                "replayWindowSeconds": 120
            }
        }),
    )
    .await;
    let endpoint_id = created["endpoint"]["id"].as_str().expect("endpoint id").to_string();
    let secret = created["signingSecret"]
        .as_str()
        .expect("signingSecret")
        .to_string();
    assert!(!secret.is_empty());

    let endpoints = rpc_call(
        &client,
        &base_url,
        &token,
        "list_workflow_webhook_endpoints",
        json!({ "projectId": project_id, "workflowSlug": "cat1-triage" }),
    )
    .await;
    assert_eq!(endpoints.as_array().unwrap().len(), 1);

    // Non-canonical raw JSON body with extra whitespace/newlines to prove raw Bytes are verified before JSON parsing
    let raw_payload = "{\n  \"action\":   \"opened\",\n  \"issue\": {\n    \"number\": 101,\n    \"title\":   \"Raw bytes HMAC check\",\n    \"state\": \"open\",\n    \"draft\": false\n  },\n  \"commits\": [ { \"id\": \"deadbeef01\" } ]\n}\n";

    // 3. Missing auth -> 401
    let no_auth = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .body(raw_payload)
        .send()
        .await
        .expect("no auth req");
    assert_eq!(no_auth.status(), reqwest::StatusCode::UNAUTHORIZED);
    let no_auth_body: Value = no_auth.json().await.unwrap();
    assert_eq!(no_auth_body["status"], "rejected_auth");
    assert_eq!(no_auth_body["signatureStatus"], "missing");

    // 4. Invalid X-Hub-Signature-256 -> 401
    let bad_hub = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Hub-Signature-256", "sha256=0000000000000000")
        .body(raw_payload)
        .send()
        .await
        .expect("bad hub sig req");
    assert_eq!(bad_hub.status(), reqwest::StatusCode::UNAUTHORIZED);
    let bad_hub_body: Value = bad_hub.json().await.unwrap();
    assert_eq!(bad_hub_body["status"], "rejected_auth");
    assert_eq!(bad_hub_body["signatureStatus"], "invalid");

    // 5. Invalid X-Helix-Signature-256 -> 401
    let bad_helix = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", "sha256=ffffffffffffffff")
        .body(raw_payload)
        .send()
        .await
        .expect("bad helix sig req");
    assert_eq!(bad_helix.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert_eq!(count_runs(&state).await, 0);

    // 6. Expired X-Helix-Timestamp -> 401 rejected_replay; malformed -> 400
    let sig = format!(
        "sha256={}",
        compute_hmac_sha256_hex(&secret, raw_payload.as_bytes())
    );
    let expired_ts = (Utc::now().timestamp() - 600).to_string();
    let expired_resp = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Hub-Signature-256", &sig)
        .header("X-Helix-Timestamp", &expired_ts)
        .body(raw_payload)
        .send()
        .await
        .expect("expired ts req");
    assert_eq!(expired_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    let expired_body: Value = expired_resp.json().await.unwrap();
    assert_eq!(expired_body["status"], "rejected_replay");
    assert_eq!(expired_body["signatureStatus"], "expired_timestamp");

    let future_ts = (Utc::now().timestamp() + 600).to_string();
    let future_resp = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", &sig)
        .header("X-Helix-Timestamp", &future_ts)
        .body(raw_payload)
        .send()
        .await
        .expect("future ts req");
    assert_eq!(future_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    let malformed_ts = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", &sig)
        .header("X-Helix-Timestamp", "not-a-timestamp")
        .body(raw_payload)
        .send()
        .await
        .expect("malformed ts req");
    assert_eq!(malformed_ts.status(), reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(count_runs(&state).await, 0);

    // 7. Valid X-Hub-Signature-256 + valid timestamp + X-Delivery-Id -> 202
    let fresh_ts = Utc::now().timestamp().to_string();
    let ok_hub = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Hub-Signature-256", &sig)
        .header("X-Helix-Timestamp", &fresh_ts)
        .header("X-Delivery-Id", "deliv-hub-001")
        .body(raw_payload)
        .send()
        .await
        .expect("ok hub req");
    assert_eq!(ok_hub.status(), reqwest::StatusCode::ACCEPTED);
    let ok_hub_body: Value = ok_hub.json().await.unwrap();
    assert_eq!(ok_hub_body["status"], "accepted");
    assert_eq!(ok_hub_body["signatureStatus"], "valid_hmac");
    assert_eq!(ok_hub_body["duplicate"], false);
    let run_id_1 = ok_hub_body["runId"].as_str().expect("runId 1").to_string();
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_1, &["completed"], 60).await;

    // 8. Duplicate X-Delivery-Id -> 200 duplicate returning original runId (0 extra runs)
    let dup_hub = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Hub-Signature-256", &sig)
        .header("X-Helix-Timestamp", &fresh_ts)
        .header("X-Delivery-Id", "deliv-hub-001")
        .body(raw_payload)
        .send()
        .await
        .expect("dup hub req");
    assert_eq!(dup_hub.status(), reqwest::StatusCode::OK);
    let dup_hub_body: Value = dup_hub.json().await.unwrap();
    assert_eq!(dup_hub_body["status"], "duplicate");
    assert_eq!(dup_hub_body["duplicate"], true);
    assert_eq!(dup_hub_body["runId"], run_id_1);
    assert_eq!(count_runs(&state).await, 1);

    // 9. Valid X-Helix-Signature-256 + Idempotency-Key -> 202, then duplicate -> 200
    let ok_helix = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", &sig)
        .header("Idempotency-Key", "idem-key-002")
        .body(raw_payload)
        .send()
        .await
        .expect("ok helix req");
    assert_eq!(ok_helix.status(), reqwest::StatusCode::ACCEPTED);
    let ok_helix_body: Value = ok_helix.json().await.unwrap();
    let run_id_2 = ok_helix_body["runId"].as_str().expect("runId 2").to_string();
    assert_ne!(run_id_1, run_id_2);
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_2, &["completed"], 60).await;

    let dup_idem = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", &sig)
        .header("Idempotency-Key", "idem-key-002")
        .body(raw_payload)
        .send()
        .await
        .expect("dup idem req");
    assert_eq!(dup_idem.status(), reqwest::StatusCode::OK);
    let dup_idem_body: Value = dup_idem.json().await.unwrap();
    assert_eq!(dup_idem_body["status"], "duplicate");
    assert_eq!(dup_idem_body["duplicate"], true);
    assert_eq!(dup_idem_body["runId"], run_id_2);
    assert_eq!(count_runs(&state).await, 2);

    // 10. Switch authMode to bearer via RPC -> Authorization: Bearer and X-Helix-Secret work, wrong fails 401
    let updated_ep = rpc_call(
        &client,
        &base_url,
        &token,
        "update_workflow_webhook_endpoint",
        json!({
            "id": endpoint_id,
            "input": { "authMode": "bearer" }
        }),
    )
    .await;
    assert_eq!(updated_ep["authMode"], "bearer");

    let bad_bearer = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("Authorization", "Bearer wrong-secret-value")
        .body(raw_payload)
        .send()
        .await
        .expect("bad bearer req");
    assert_eq!(bad_bearer.status(), reqwest::StatusCode::UNAUTHORIZED);

    let ok_bearer = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {}", secret))
        .header("X-Delivery-Id", "deliv-bearer-003")
        .body(raw_payload)
        .send()
        .await
        .expect("ok bearer req");
    assert_eq!(ok_bearer.status(), reqwest::StatusCode::ACCEPTED);
    let ok_bearer_body: Value = ok_bearer.json().await.unwrap();
    assert_eq!(ok_bearer_body["signatureStatus"], "valid_bearer");
    let bearer_delivery_id = ok_bearer_body["deliveryRecordId"]
        .as_str()
        .expect("deliveryRecordId")
        .to_string();
    let run_id_3 = ok_bearer_body["runId"].as_str().expect("runId 3").to_string();
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_3, &["completed"], 60).await;

    // Verify stored delivery headers redact raw secret completely
    let stored_bearer_delivery = rpc_call(
        &client,
        &base_url,
        &token,
        "get_workflow_webhook_delivery",
        json!({ "id": bearer_delivery_id }),
    )
    .await;
    let headers_json = stored_bearer_delivery["requestHeadersJson"]
        .as_str()
        .expect("requestHeadersJson");
    assert!(!headers_json.contains(&secret));
    assert!(headers_json.contains("[REDACTED]"));

    let ok_header_secret = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &secret)
        .header("X-Delivery-Id", "deliv-secret-hdr-004")
        .body(raw_payload)
        .send()
        .await
        .expect("ok x-helix-secret req");
    assert_eq!(ok_header_secret.status(), reqwest::StatusCode::ACCEPTED);
    let run_id_4 = ok_header_secret.json::<Value>().await.unwrap()["runId"]
        .as_str()
        .expect("runId 4")
        .to_string();
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_4, &["completed"], 60).await;

    // 11. Rotate secret via RPC -> old secret rejected, new secret accepted
    let rotated = rpc_call(
        &client,
        &base_url,
        &token,
        "rotate_workflow_webhook_secret",
        json!({ "id": endpoint_id }),
    )
    .await;
    let new_secret = rotated["signingSecret"]
        .as_str()
        .expect("new signingSecret")
        .to_string();
    assert_ne!(new_secret, secret);

    let old_secret_resp = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &secret)
        .body(raw_payload)
        .send()
        .await
        .expect("old secret req");
    assert_eq!(old_secret_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    let new_secret_resp = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &new_secret)
        .header("X-Delivery-Id", "deliv-rotated-005")
        .body(raw_payload)
        .send()
        .await
        .expect("new secret req");
    assert_eq!(new_secret_resp.status(), reqwest::StatusCode::ACCEPTED);
    let run_id_5 = new_secret_resp.json::<Value>().await.unwrap()["runId"]
        .as_str()
        .expect("runId 5")
        .to_string();
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_5, &["completed"], 60).await;

    // 12. Delete endpoint -> 404
    rpc_call(
        &client,
        &base_url,
        &token,
        "delete_workflow_webhook_endpoint",
        json!({ "id": endpoint_id }),
    )
    .await;
    let after_delete = client
        .post(format!("{}/api/webhooks/workflows/cat1-triage", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &new_secret)
        .body(raw_payload)
        .send()
        .await
        .expect("after delete req");
    assert_eq!(after_delete.status(), reqwest::StatusCode::NOT_FOUND);

    server.abort();
}

#[tokio::test]
async fn http_inbound_jsonpath_mapping_filtering_422_and_replay_via_rpc_and_mcp() {
    let (state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-wf-wh-cat2");

    // Verify MCP tool registration & parameter validation for app_manage_workflow_webhooks
    assert!(WORKSPACE_TOOL_NAMES.contains(&"app_manage_workflow_webhooks"));
    let ws_defs = app_control_workspace_tool_definitions();
    assert!(ws_defs
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["name"] == "app_manage_workflow_webhooks"));
    assert!(validate_tool_params(
        "app_manage_workflow_webhooks",
        &json!({ "action": "create_inbound" })
    )
    .is_err());
    assert!(validate_tool_params(
        "app_manage_workflow_webhooks",
        &json!({ "action": "list_inbound" })
    )
    .is_ok());

    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Webhook Cat2 Project",
            "description": "",
            "instructions": "",
            "workingDir": workspace.path().to_string_lossy().to_string(),
        }),
    )
    .await;
    let project_id = proj["id"].as_str().expect("project id").to_string();

    let saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "cat2-map",
                "format": "yaml",
                "rawContent": build_triage_workflow_yaml("cat2-map"),
            }
        }),
    )
    .await;
    let workflow_id = saved["summary"]["workflowId"]
        .as_str()
        .expect("workflowId")
        .to_string();

    // Create inbound endpoint via helix-app MCP tool `app_manage_workflow_webhooks`
    let app_control = AppControlManager::default();
    let ctx = WorkspaceContext {
        db: &state.db,
        acp_manager: Arc::clone(&state.acp_manager),
        app_control: &app_control,
        sink: Some(&state.event_sink),
        calling_session_id: None,
    };
    let mcp_created = call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({
            "action": "create_inbound",
            "projectId": project_id,
            "workflowId": workflow_id,
            "workflowSlug": "cat2-map",
            "authMode": "either"
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("mcp create_inbound");
    let endpoint_id = mcp_created["endpoint"]["id"]
        .as_str()
        .expect("endpoint id")
        .to_string();
    let secret = mcp_created["signingSecret"]
        .as_str()
        .expect("signingSecret")
        .to_string();

    // 1. Filter reject (action: closed) -> 200 filtered, 0 runs spawned
    let filtered_payload = json!({
        "action": "closed",
        "issue": { "number": 42, "title": "Closed issue", "state": "open", "draft": false },
        "commits": [{ "id": "abc123" }]
    })
    .to_string();
    let filtered_resp = client
        .post(format!("{}/api/webhooks/workflows/cat2-map", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &secret)
        .header("X-Delivery-Id", "cat2-filtered-1")
        .body(filtered_payload)
        .send()
        .await
        .expect("filtered req");
    assert_eq!(filtered_resp.status(), reqwest::StatusCode::OK);
    let filtered_body: Value = filtered_resp.json().await.unwrap();
    assert_eq!(filtered_body["status"], "filtered");
    assert!(filtered_body["runId"].is_null());
    assert_eq!(count_runs(&state).await, 0);

    // 2. Missing required mapped input (missing issue.number) -> 422 rejected_inputs, 0 runs spawned
    let missing_input_payload = json!({
        "action": "opened",
        "issue": { "title": "Missing number", "state": "open" }
    })
    .to_string();
    let err_422 = client
        .post(format!("{}/api/webhooks/workflows/cat2-map", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Secret", &secret)
        .header("X-Delivery-Id", "cat2-422-1")
        .body(missing_input_payload)
        .send()
        .await
        .expect("422 req");
    assert_eq!(err_422.status(), reqwest::StatusCode::UNPROCESSABLE_ENTITY);
    let err_422_body: Value = err_422.json().await.unwrap();
    assert_eq!(err_422_body["status"], "rejected_inputs");
    assert!(err_422_body["runId"].is_null());
    assert_eq!(count_runs(&state).await, 0);

    // 3. Valid filter + JSONPath typed input mapping -> 202 accepted
    let valid_payload = json!({
        "action": "opened",
        "issue": {
            "number": "42",
            "title": "Mapped Issue Title",
            "state": "open",
            "draft": true
        },
        "commits": [{ "id": "commit-sha-999" }]
    })
    .to_string();
    let sig = format!(
        "sha256={}",
        compute_hmac_sha256_hex(&secret, valid_payload.as_bytes())
    );
    let ok_resp = client
        .post(format!("{}/api/webhooks/workflows/cat2-map", base_url))
        .header("Content-Type", "application/json")
        .header("X-Helix-Signature-256", &sig)
        .header("X-Delivery-Id", "cat2-ok-1")
        .body(valid_payload)
        .send()
        .await
        .expect("ok req");
    assert_eq!(ok_resp.status(), reqwest::StatusCode::ACCEPTED);
    let ok_body: Value = ok_resp.json().await.unwrap();
    assert_eq!(ok_body["status"], "accepted");
    assert_eq!(ok_body["mappedInputs"]["issue_number"], json!(42));
    assert_eq!(ok_body["mappedInputs"]["issue_title"], json!("Mapped Issue Title"));
    assert_eq!(ok_body["mappedInputs"]["commit_sha"], json!("commit-sha-999"));
    assert_eq!(ok_body["mappedInputs"]["is_draft"], json!(true));
    let original_delivery_id = ok_body["deliveryRecordId"]
        .as_str()
        .expect("deliveryRecordId")
        .to_string();
    let run_id_1 = ok_body["runId"].as_str().expect("runId").to_string();
    let snap1 =
        wait_for_rpc_run_status(&client, &base_url, &token, &run_id_1, &["completed"], 60).await;
    let wf_inputs: Value =
        serde_json::from_str(snap1["run"]["workflow_inputs_json"].as_str().unwrap()).unwrap();
    assert_eq!(wf_inputs["issue_number"], json!(42));
    assert_eq!(wf_inputs["commit_sha"], json!("commit-sha-999"));

    // 4. List deliveries via RPC & replay via RPC
    let deliveries = rpc_call(
        &client,
        &base_url,
        &token,
        "list_workflow_webhook_deliveries",
        json!({ "endpointId": endpoint_id, "limit": 20 }),
    )
    .await;
    assert_eq!(deliveries.as_array().unwrap().len(), 3);

    let replayed_rpc = rpc_call(
        &client,
        &base_url,
        &token,
        "replay_workflow_webhook_delivery",
        json!({ "deliveryId": original_delivery_id }),
    )
    .await;
    assert_eq!(replayed_rpc["status"], "accepted");
    assert_eq!(replayed_rpc["signatureStatus"], "replayed");
    assert_eq!(replayed_rpc["replayedFromId"], original_delivery_id);
    let run_id_2 = replayed_rpc["runId"].as_str().expect("replayed runId").to_string();
    assert_ne!(run_id_1, run_id_2);
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_2, &["completed"], 60).await;

    // 5. List deliveries & replay via MCP `app_manage_workflow_webhooks`
    let mcp_deliveries = call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({
            "action": "list_inbound_deliveries",
            "endpointId": endpoint_id,
            "limit": 20
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("mcp list_inbound_deliveries");
    assert_eq!(mcp_deliveries["count"], 4);

    let mcp_replayed = call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({
            "action": "replay_delivery",
            "deliveryId": original_delivery_id
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("mcp replay_delivery");
    let run_id_3 = mcp_replayed["outcome"]["runId"]
        .as_str()
        .expect("mcp replay runId")
        .to_string();
    assert_ne!(run_id_3, run_id_1);
    assert_ne!(run_id_3, run_id_2);
    assert_eq!(mcp_replayed["outcome"]["replayedFromId"], original_delivery_id);
    wait_for_rpc_run_status(&client, &base_url, &token, &run_id_3, &["completed"], 60).await;

    // 6. Exercise outbound CRUD actions on `app_manage_workflow_webhooks`
    let mcp_out = call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({
            "action": "create_outbound",
            "projectId": project_id,
            "name": "MCP Outbound Hook",
            "url": "http://127.0.0.1:9/noop",
            "events": ["workflow.run.started", "workflow.run.completed"],
            "enabled": false,
            "maxRetries": 1
        })
        .as_object()
        .unwrap(),
    )
    .await
    .expect("mcp create_outbound");
    let out_id = mcp_out["webhook"]["id"].as_str().expect("out id").to_string();
    assert!(mcp_out["signingSecret"].as_str().is_some());

    let mcp_out_list = call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({ "action": "list_outbound", "projectId": project_id })
            .as_object()
            .unwrap(),
    )
    .await
    .expect("mcp list_outbound");
    assert_eq!(mcp_out_list["count"], 1);

    call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({ "action": "delete_outbound", "id": out_id })
            .as_object()
            .unwrap(),
    )
    .await
    .expect("mcp delete_outbound");

    call_workspace_tool(
        &ctx,
        "app_manage_workflow_webhooks",
        json!({ "action": "delete_inbound", "id": endpoint_id })
            .as_object()
            .unwrap(),
    )
    .await
    .expect("mcp delete_inbound");

    server.abort();
}

#[derive(Clone)]
struct RecordedOutboundRequest {
    path: String,
    event: Option<String>,
    signature: Option<String>,
    delivery_id: Option<String>,
    timestamp: Option<String>,
    body: Vec<u8>,
}

struct MockReceiverState {
    received: Mutex<Vec<RecordedOutboundRequest>>,
    flaky_attempts: AtomicUsize,
}

async fn mock_events_handler(
    AxumState(state): AxumState<Arc<MockReceiverState>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    record_req(&state, "/events", &headers, &body);
    StatusCode::OK
}

async fn mock_flaky_handler(
    AxumState(state): AxumState<Arc<MockReceiverState>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    record_req(&state, "/flaky", &headers, &body);
    let attempt = state.flaky_attempts.fetch_add(1, Ordering::SeqCst);
    if attempt < 2 {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    }
}

async fn mock_always_fail_handler(
    AxumState(state): AxumState<Arc<MockReceiverState>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    record_req(&state, "/always-fail", &headers, &body);
    StatusCode::SERVICE_UNAVAILABLE
}

fn record_req(state: &MockReceiverState, path: &str, headers: &HeaderMap, body: &Bytes) {
    let get_hdr = |k: &str| {
        headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    state.received.lock().unwrap().push(RecordedOutboundRequest {
        path: path.to_string(),
        event: get_hdr("x-helix-event"),
        signature: get_hdr("x-helix-signature-256"),
        delivery_id: get_hdr("x-helix-delivery"),
        timestamp: get_hdr("x-helix-timestamp"),
        body: body.to_vec(),
    });
}

fn verify_outbound_hmac(secret: &str, req: &RecordedOutboundRequest) {
    let sig = req
        .signature
        .as_deref()
        .expect("missing X-Helix-Signature-256");
    let expected = format!("sha256={}", compute_hmac_sha256_hex(secret, &req.body));
    assert!(
        constant_time_eq(sig.as_bytes(), expected.as_bytes()),
        "HMAC mismatch for event {:?}: got {}, expected {}",
        req.event,
        sig,
        expected
    );
    let parsed: Value = serde_json::from_slice(&req.body).expect("valid JSON outbound payload");
    assert_eq!(req.event.as_deref(), parsed["event"].as_str());
    assert_eq!(req.delivery_id.as_deref(), parsed["deliveryId"].as_str());
    assert!(req
        .timestamp
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .is_some());
}

#[tokio::test]
async fn http_outbound_all_five_lifecycle_events_hmac_retry_backoff_and_terminal_failure() {
    set_outbound_retry_base_delay_ms(10);

    let (_state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-wf-wh-cat3");

    // Start mock HTTP receiver server
    let receiver_state = Arc::new(MockReceiverState {
        received: Mutex::new(Vec::new()),
        flaky_attempts: AtomicUsize::new(0),
    });
    let receiver_app = Router::new()
        .route("/events", post(mock_events_handler))
        .route("/flaky", post(mock_flaky_handler))
        .route("/always-fail", post(mock_always_fail_handler))
        .with_state(Arc::clone(&receiver_state));
    let receiver_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind receiver");
    let receiver_addr = receiver_listener.local_addr().unwrap();
    let receiver_server = tokio::spawn(async move {
        let _ = axum::serve(receiver_listener, receiver_app).await;
    });
    let receiver_base = format!("http://127.0.0.1:{}", receiver_addr.port());

    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Webhook Cat3 Outbound Project",
            "description": "",
            "instructions": "",
            "workingDir": workspace.path().to_string_lossy().to_string(),
        }),
    )
    .await;
    let project_id = proj["id"].as_str().expect("project id").to_string();

    let sess = rpc_call(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Outbound Lifecycle Session",
        }),
    )
    .await;
    let session_id = sess["id"].as_str().expect("session id").to_string();

    // Register primary outbound webhook subscribed to all 5 events via RPC
    let created_all = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_outbound_webhook",
        json!({
            "input": {
                "projectId": project_id,
                "name": "All Lifecycle Receiver",
                "url": format!("{}/events", receiver_base),
                "events": ALL_WORKFLOW_OUTBOUND_EVENTS,
                "enabled": true,
                "maxRetries": 2
            }
        }),
    )
    .await;
    let all_webhook_id = created_all["webhook"]["id"]
        .as_str()
        .expect("all_webhook_id")
        .to_string();
    let all_secret = created_all["signingSecret"]
        .as_str()
        .expect("all_secret")
        .to_string();

    // 1. Save & run a gate workflow to emit started -> gate.awaiting -> gate.resolved -> completed
    let gate_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: outbound-gate-flow
name: Outbound Gate Flow
version: 1
category: shipping
mode: strict
stages:
  - id: pre
    name: Precheck
    steps:
      - id: precheck
        kind: check
        title: Precheck
        command: "{cmd_pre}"
        expect: exit_0
        timeoutSeconds: 20
  - id: approval
    name: Approval
    steps:
      - id: approve_step
        kind: human_gate
        title: Approve Release
        prompt: Confirm release
        actions:
          approve:
            label: Approve
          reject:
            label: Abort
  - id: post
    name: Finish
    steps:
      - id: finish_step
        kind: check
        title: Finish
        command: "{cmd_post}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_pre = cmd_echo_stdout("PRE_OK").replace('"', "\\\""),
        cmd_post = cmd_echo_stdout("POST_OK").replace('"', "\\\""),
    );

    let saved_gate = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "outbound-gate-flow",
                "format": "yaml",
                "rawContent": gate_yaml,
            }
        }),
    )
    .await;
    let gate_wf_id = saved_gate["summary"]["workflowId"]
        .as_str()
        .expect("gate_wf_id")
        .to_string();

    let gate_run = rpc_call(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "projectId": project_id,
                "workflowId": gate_wf_id,
            }
        }),
    )
    .await;
    let gate_run_id = gate_run["id"].as_str().expect("gate_run_id").to_string();

    let paused = wait_for_rpc_run_status(
        &client,
        &base_url,
        &token,
        &gate_run_id,
        &["awaiting_gate"],
        15,
    )
    .await;
    let gate_task_id = paused["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["task_key"] == "approve_step")
        .expect("approve_step")
        ["id"]
        .as_str()
        .unwrap()
        .to_string();

    rpc_call(
        &client,
        &base_url,
        &token,
        "resolve_workflow_gate",
        json!({
            "input": {
                "runId": gate_run_id,
                "taskId": gate_task_id,
                "decision": "approve",
                "note": "Ship it"
            }
        }),
    )
    .await;
    wait_for_rpc_run_status(
        &client,
        &base_url,
        &token,
        &gate_run_id,
        &["completed"],
        15,
    )
    .await;

    // 2. Save & run a failing workflow to emit workflow.run.failed
    let fail_yaml = r#"apiVersion: helix.workflow/v1
id: outbound-fail-flow
name: Outbound Fail Flow
version: 1
category: verification
mode: strict
stages:
  - id: fail_stage
    name: Failing Check
    steps:
      - id: always_fail_check
        kind: check
        title: Fail Check
        command: "exit 1"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#;
    let saved_fail = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "outbound-fail-flow",
                "format": "yaml",
                "rawContent": fail_yaml,
            }
        }),
    )
    .await;
    let fail_wf_id = saved_fail["summary"]["workflowId"]
        .as_str()
        .expect("fail_wf_id")
        .to_string();

    let fail_run = rpc_call(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "projectId": project_id,
                "workflowId": fail_wf_id,
            }
        }),
    )
    .await;
    let fail_run_id = fail_run["id"].as_str().expect("fail_run_id").to_string();
    let fail_snap = wait_for_rpc_run_status(
        &client,
        &base_url,
        &token,
        &fail_run_id,
        &["failed"],
        15,
    )
    .await;
    assert_eq!(fail_snap["run"]["status"], "failed");
    assert!(
        fail_snap["run"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("Shell Check failed on always_fail_check"),
        "expected terminal run error naming failed check, got: {}",
        fail_snap["run"]["error"]
    );
    let failed_check = fail_snap["tasks"]
        .as_array()
        .expect("tasks array")
        .iter()
        .find(|t| t["task_key"] == "always_fail_check")
        .expect("always_fail_check task");
    assert_eq!(failed_check["status"], "failed");

    // Wait until all 5 lifecycle events arrive on /events
    let expected_events: HashSet<&str> = [
        WORKFLOW_EVENT_RUN_STARTED,
        WORKFLOW_EVENT_GATE_AWAITING,
        WORKFLOW_EVENT_GATE_RESOLVED,
        WORKFLOW_EVENT_RUN_COMPLETED,
        WORKFLOW_EVENT_RUN_FAILED,
    ]
    .into_iter()
    .collect();

    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let seen: HashSet<String> = {
            let guard = receiver_state.received.lock().unwrap();
            guard
                .iter()
                .filter(|r| r.path == "/events")
                .filter_map(|r| r.event.clone())
                .collect()
        };
        if expected_events.iter().all(|ev| seen.contains(*ev)) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for all 5 outbound lifecycle events; seen={:?}",
            seen
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    // Verify HMAC signature on every delivered request to /events
    {
        let guard = receiver_state.received.lock().unwrap();
        let events_reqs: Vec<&RecordedOutboundRequest> =
            guard.iter().filter(|r| r.path == "/events").collect();
        assert!(events_reqs.len() >= 5);
        for req in events_reqs {
            verify_outbound_hmac(&all_secret, req);
        }
    }

    // Verify persisted outbound deliveries via RPC
    let all_deliveries = rpc_call(
        &client,
        &base_url,
        &token,
        "list_workflow_outbound_deliveries",
        json!({ "webhookId": all_webhook_id, "limit": 50 }),
    )
    .await;
    let all_deliv_arr = all_deliveries.as_array().unwrap();
    assert!(all_deliv_arr.len() >= 5);
    assert!(all_deliv_arr
        .iter()
        .all(|d| d["status"] == "delivered" && d["lastHttpStatus"] == 200));

    // Disable primary webhook before retry tests so we isolate flaky & always-fail subscriptions
    rpc_call(
        &client,
        &base_url,
        &token,
        "update_workflow_outbound_webhook",
        json!({
            "id": all_webhook_id,
            "input": { "enabled": false }
        }),
    )
    .await;

    // 3. Transient 503 retry backoff succeeding on 3rd attempt + persistent 503 terminal failure
    let created_flaky = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_outbound_webhook",
        json!({
            "input": {
                "projectId": project_id,
                "name": "Flaky Receiver",
                "url": format!("{}/flaky", receiver_base),
                "events": ["workflow.run.completed"],
                "enabled": true,
                "maxRetries": 3
            }
        }),
    )
    .await;
    let flaky_id = created_flaky["webhook"]["id"]
        .as_str()
        .expect("flaky_id")
        .to_string();
    let flaky_secret = created_flaky["signingSecret"]
        .as_str()
        .expect("flaky_secret")
        .to_string();

    let created_fail = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_outbound_webhook",
        json!({
            "input": {
                "projectId": project_id,
                "name": "Always Failing Receiver",
                "url": format!("{}/always-fail", receiver_base),
                "events": ["workflow.run.completed"],
                "enabled": true,
                "maxRetries": 2
            }
        }),
    )
    .await;
    let fail_wh_id = created_fail["webhook"]["id"]
        .as_str()
        .expect("fail_wh_id")
        .to_string();

    let simple_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: outbound-retry-flow
name: Outbound Retry Flow
version: 1
category: verification
mode: strict
stages:
  - id: run
    name: Run
    steps:
      - id: pass_check
        kind: check
        title: Pass Check
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd = cmd_echo_stdout("RETRY_OK").replace('"', "\\\"")
    );
    let saved_simple = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "outbound-retry-flow",
                "format": "yaml",
                "rawContent": simple_yaml,
            }
        }),
    )
    .await;
    let simple_wf_id = saved_simple["summary"]["workflowId"]
        .as_str()
        .expect("simple_wf_id")
        .to_string();

    let retry_run = rpc_call(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "projectId": project_id,
                "workflowId": simple_wf_id,
            }
        }),
    )
    .await;
    let retry_run_id = retry_run["id"].as_str().expect("retry_run_id").to_string();
    wait_for_rpc_run_status(
        &client,
        &base_url,
        &token,
        &retry_run_id,
        &["completed"],
        15,
    )
    .await;

    // Wait for both flaky (delivered on attempt 3) and always-fail (failed after 3 attempts) to settle
    let retry_deadline = Instant::now() + Duration::from_secs(60);
    let (flaky_deliv, fail_deliv) = loop {
        let f1 = rpc_call(
            &client,
            &base_url,
            &token,
            "list_workflow_outbound_deliveries",
            json!({ "webhookId": flaky_id, "runId": retry_run_id }),
        )
        .await;
        let f2 = rpc_call(
            &client,
            &base_url,
            &token,
            "list_workflow_outbound_deliveries",
            json!({ "webhookId": fail_wh_id, "runId": retry_run_id }),
        )
        .await;
        let d1 = f1.as_array().and_then(|a| a.first()).cloned();
        let d2 = f2.as_array().and_then(|a| a.first()).cloned();
        if let (Some(r1), Some(r2)) = (d1, d2) {
            if r1["status"] != "pending" && r2["status"] != "pending" {
                break (r1, r2);
            }
        }
        assert!(
            Instant::now() < retry_deadline,
            "timed out waiting for flaky/always-fail outbound deliveries to settle"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    };

    assert_eq!(flaky_deliv["status"], "delivered");
    assert_eq!(flaky_deliv["attemptCount"], 3);
    assert_eq!(flaky_deliv["lastHttpStatus"], 200);

    assert_eq!(fail_deliv["status"], "failed");
    assert_eq!(fail_deliv["attemptCount"], 3); // 1 initial + 2 retries
    assert_eq!(fail_deliv["lastHttpStatus"], 503);
    assert!(fail_deliv["lastError"].as_str().is_some());

    // Verify HMAC on all 3 flaky attempts
    {
        let guard = receiver_state.received.lock().unwrap();
        let flaky_reqs: Vec<&RecordedOutboundRequest> =
            guard.iter().filter(|r| r.path == "/flaky").collect();
        assert_eq!(flaky_reqs.len(), 3);
        for req in flaky_reqs {
            verify_outbound_hmac(&flaky_secret, req);
        }
    }

    // Verify rotate_workflow_outbound_secret & delete_workflow_outbound_webhook RPCs
    let rotated_out = rpc_call(
        &client,
        &base_url,
        &token,
        "rotate_workflow_outbound_secret",
        json!({ "id": flaky_id }),
    )
    .await;
    assert_ne!(rotated_out["signingSecret"].as_str().unwrap(), flaky_secret);

    rpc_call(
        &client,
        &base_url,
        &token,
        "delete_workflow_outbound_webhook",
        json!({ "id": flaky_id }),
    )
    .await;

    receiver_server.abort();
    server.abort();
}

#[tokio::test]
async fn http_openapi_spec_is_valid_3_1_0_and_matches_docs_openapi_json_byte_for_byte() {
    let (_state, base_url, _token, server) = start_test_server().await;
    let client = reqwest::Client::new();

    let resp = client
        .get(format!("{}/api/openapi.json", base_url))
        .send()
        .await
        .expect("GET /api/openapi.json");
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        content_type.contains("application/json"),
        "expected application/json content-type, got '{}'",
        content_type
    );

    let body_bytes = resp.bytes().await.expect("read openapi body bytes");
    let body_text = std::str::from_utf8(&body_bytes).expect("utf8 openapi json");
    assert!(
        !body_text.to_ascii_lowercase().contains("0-token"),
        "OpenAPI spec must not contain internal jargon"
    );

    let spec: Value = serde_json::from_slice(&body_bytes).expect("parse OpenAPI JSON");
    assert_eq!(spec["openapi"], "3.1.0");
    assert!(spec["info"]["title"].as_str().is_some());
    assert!(spec["info"]["version"].as_str().is_some());

    let paths = spec["paths"].as_object().expect("paths object");
    for expected_path in [
        "/api/health",
        "/api/openapi.json",
        "/api/webhooks/workflows/{slug}",
        "/api/rpc/list_workflows",
        "/api/rpc/get_workflow",
        "/api/rpc/validate_workflow",
        "/api/rpc/save_workflow",
        "/api/rpc/delete_workflow",
        "/api/rpc/fork_workflow",
        "/api/rpc/generate_workflow_with_ai",
        "/api/rpc/start_workflow_run",
        "/api/rpc/preview_workflow_run",
        "/api/rpc/list_worker_agent_connections",
        "/api/rpc/resolve_workflow_gate",
        "/api/rpc/get_teamwork_run_snapshot",
        "/api/rpc/list_teamwork_runs_for_session",
        "/api/rpc/cancel_teamwork_run",
        "/api/rpc/create_workflow_webhook_endpoint",
        "/api/rpc/list_workflow_webhook_endpoints",
        "/api/rpc/update_workflow_webhook_endpoint",
        "/api/rpc/delete_workflow_webhook_endpoint",
        "/api/rpc/rotate_workflow_webhook_secret",
        "/api/rpc/list_workflow_webhook_deliveries",
        "/api/rpc/get_workflow_webhook_delivery",
        "/api/rpc/replay_workflow_webhook_delivery",
        "/api/rpc/create_workflow_outbound_webhook",
        "/api/rpc/list_workflow_outbound_webhooks",
        "/api/rpc/update_workflow_outbound_webhook",
        "/api/rpc/delete_workflow_outbound_webhook",
        "/api/rpc/rotate_workflow_outbound_secret",
        "/api/rpc/list_workflow_outbound_deliveries",
    ] {
        assert!(
            paths.contains_key(expected_path),
            "OpenAPI spec missing expected path '{}'",
            expected_path
        );
    }

    let webhooks = spec["webhooks"].as_object().expect("webhooks object");
    for ev in ALL_WORKFLOW_OUTBOUND_EVENTS {
        assert!(
            webhooks.contains_key(*ev),
            "OpenAPI spec missing outbound lifecycle webhook '{}'",
            ev
        );
    }

    let schemas = spec["components"]["schemas"]
        .as_object()
        .expect("components.schemas object");
    for expected_schema in [
        "ErrorResponse",
        "HealthResponse",
        "WorkflowSummary",
        "WorkflowRecord",
        "WorkflowValidationResult",
        "GenerateWorkflowWithAiInput",
        "WorkflowAiAttachment",
        "WorkflowAiConversationTurn",
        "WorkflowAiProgressEvent",
        "GeneratedWorkflowResult",
        "StartWorkflowRunInput",
        "WorkflowLaunchErrorDetail",
        "BindingWarning",
        "AgentBindingReport",
        "ModelBindingReport",
        "BindingReportEntry",
        "WorkflowBindingPreview",
        "ResolveWorkflowGateInput",
        "ResolveWorkflowGateResult",
        "TeamworkRun",
        "TeamworkRunSnapshot",
        "WorkflowWebhookEndpoint",
        "CreateWorkflowWebhookEndpointInput",
        "CreateWorkflowWebhookEndpointResult",
        "UpdateWorkflowWebhookEndpointInput",
        "RotateWorkflowWebhookSecretResult",
        "WorkflowWebhookDelivery",
        "InboundWorkflowWebhookOutcome",
        "WorkflowOutboundWebhook",
        "CreateWorkflowOutboundWebhookInput",
        "CreateWorkflowOutboundWebhookResult",
        "UpdateWorkflowOutboundWebhookInput",
        "RotateWorkflowOutboundSecretResult",
        "WorkflowOutboundDelivery",
        "WorkflowOutboundEventPayload",
    ] {
        assert!(
            schemas.contains_key(expected_schema),
            "OpenAPI spec missing expected schema '{}'",
            expected_schema
        );
    }

    let sec_schemes = spec["components"]["securitySchemes"]
        .as_object()
        .expect("components.securitySchemes object");
    for expected_sec in [
        "DeviceBearerAuth",
        "DeviceIdHeader",
        "WebhookHmacSignature",
        "WebhookBearerAuth",
        "WebhookSecretHeader",
    ] {
        assert!(
            sec_schemes.contains_key(expected_sec),
            "OpenAPI spec missing securityScheme '{}'",
            expected_sec
        );
    }

    // Verify the 5 runtime-aligned schemas match the wire contract exactly.
    let outbound_payload = &schemas["WorkflowOutboundEventPayload"];
    assert!(outbound_payload["properties"].get("projectId").is_some());
    assert!(outbound_payload["properties"]["run"]["properties"]
        .get("goalPrompt")
        .is_some());
    assert!(outbound_payload["properties"]["run"]["properties"]
        .get("executionMode")
        .is_some());
    assert!(outbound_payload["properties"]["run"]["properties"]
        .get("error")
        .is_some());
    assert!(outbound_payload["properties"]["run"]["properties"]
        .get("goal")
        .is_none());

    let rule_ops = schemas["WebhookFieldRule"]["properties"]["operator"]["enum"]
        .as_array()
        .expect("WebhookFieldRule.operator enum");
    let rule_op_strs: Vec<&str> = rule_ops.iter().filter_map(Value::as_str).collect();
    assert_eq!(
        rule_op_strs,
        vec!["equals", "not_equals", "contains", "starts_with", "in", "exists"]
    );

    let tw_run = &schemas["TeamworkRun"]["properties"];
    assert!(tw_run.get("goal_prompt").is_some());
    assert!(tw_run.get("goal").is_none());
    let exec_modes: Vec<&str> = tw_run["execution_mode"]["enum"]
        .as_array()
        .expect("execution_mode enum")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        exec_modes,
        vec!["auto_dag", "strict_workflow", "guided_workflow"]
    );
    let run_statuses: Vec<&str> = tw_run["status"]["enum"]
        .as_array()
        .expect("status enum")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for expected_status in ["queued", "paused", "synthesizing", "awaiting_gate"] {
        assert!(
            run_statuses.contains(&expected_status),
            "TeamworkRun.status enum missing '{}'",
            expected_status
        );
    }

    let snapshot_props = schemas["TeamworkRunSnapshot"]["properties"]
        .as_object()
        .expect("TeamworkRunSnapshot.properties");
    for key in ["run", "tasks", "notes", "stats", "artifacts"] {
        assert!(snapshot_props.contains_key(key));
    }
    assert!(!snapshot_props.contains_key("roles"));

    let gate_res_props = schemas["ResolveWorkflowGateResult"]["properties"]
        .as_object()
        .expect("ResolveWorkflowGateResult.properties");
    for key in [
        "runId",
        "taskId",
        "taskKey",
        "decision",
        "note",
        "routedToTaskKey",
        "resetTaskKeys",
        "alreadyResolved",
        "taskStatus",
        "runStatus",
        "run",
        "task",
    ] {
        assert!(
            gate_res_props.contains_key(key),
            "ResolveWorkflowGateResult missing '{}'",
            key
        );
    }
    assert!(!gate_res_props.contains_key("requeuedTaskKeys"));

    let preview_props = schemas["WorkflowBindingPreview"]["properties"]
        .as_object()
        .expect("WorkflowBindingPreview.properties");
    for key in [
        "policy",
        "bindingReport",
        "bindingWarnings",
        "errors",
        "requiresFallbackConfirmation",
    ] {
        assert!(
            preview_props.contains_key(key),
            "WorkflowBindingPreview missing '{}'",
            key
        );
    }

    let outcome_props = schemas["InboundWorkflowWebhookOutcome"]["properties"]
        .as_object()
        .expect("InboundWorkflowWebhookOutcome.properties");
    for key in [
        "code",
        "details",
        "error",
        "bindingReport",
        "bindingWarnings",
    ] {
        assert!(
            outcome_props.contains_key(key),
            "InboundWorkflowWebhookOutcome missing '{}'",
            key
        );
    }

    let delivery_statuses: Vec<&str> = schemas["WorkflowWebhookDelivery"]["properties"]["status"]
        ["enum"]
        .as_array()
        .expect("WorkflowWebhookDelivery.status enum")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        delivery_statuses.contains(&"rejected_bindings"),
        "WorkflowWebhookDelivery.status enum missing 'rejected_bindings'"
    );

    let gen_in_props = schemas["GenerateWorkflowWithAiInput"]["properties"]
        .as_object()
        .expect("GenerateWorkflowWithAiInput.properties");
    for key in [
        "projectId",
        "prompt",
        "currentYaml",
        "format",
        "agentConnectionId",
        "configOptions",
        "requestId",
        "history",
        "clarifyFirst",
        "attachments",
    ] {
        assert!(
            gen_in_props.contains_key(key),
            "GenerateWorkflowWithAiInput missing '{}'",
            key
        );
    }

    let attachment_props = schemas["WorkflowAiAttachment"]["properties"]
        .as_object()
        .expect("WorkflowAiAttachment.properties");
    for key in ["name", "mimeType", "path", "text"] {
        assert!(
            attachment_props.contains_key(key),
            "WorkflowAiAttachment missing '{}'",
            key
        );
    }

    let start_input_props = schemas["StartWorkflowRunInput"]["properties"]
        .as_object()
        .expect("StartWorkflowRunInput.properties");
    assert!(
        start_input_props.contains_key("workingDir"),
        "StartWorkflowRunInput missing 'workingDir'"
    );

    let list_workflows_props = spec["paths"]["/api/rpc/list_workflows"]["post"]["requestBody"]["content"]
        ["application/json"]["schema"]["properties"]
        .as_object()
        .expect("list_workflows request schema properties");
    assert!(
        list_workflows_props.contains_key("allProjects"),
        "list_workflows request schema missing 'allProjects'"
    );

    let gen_out_props = schemas["GeneratedWorkflowResult"]["properties"]
        .as_object()
        .expect("GeneratedWorkflowResult.properties");
    for key in [
        "rawContent",
        "format",
        "definition",
        "diagnostics",
        "valid",
        "summary",
        "repairAttempts",
        "stackSignals",
        "outcome",
        "assistantMessage",
        "suggestions",
    ] {
        assert!(
            gen_out_props.contains_key(key),
            "GeneratedWorkflowResult missing '{}'",
            key
        );
    }

    let docs_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/openapi.json");
    if std::env::var("HELIX_UPDATE_OPENAPI").as_deref() == Ok("1") {
        fs::write(&docs_path, &body_bytes).expect("write docs/openapi.json");
    }

    let committed_bytes = fs::read(&docs_path).unwrap_or_else(|e| {
        panic!(
            "Failed to read committed {}: {} (run with HELIX_UPDATE_OPENAPI=1 to generate)",
            docs_path.display(),
            e
        )
    });
    assert_eq!(
        body_bytes.as_ref(),
        committed_bytes.as_slice(),
        "GET /api/openapi.json drifted from docs/openapi.json; regenerate with HELIX_UPDATE_OPENAPI=1"
    );

    server.abort();
}

#[tokio::test]
async fn http_inbound_webhook_enforces_body_limit_rate_limit_401_cap_and_project_isolation() {
    let (state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let dir_a = TempDir::new("wf-http-guard-a");
    let dir_b = TempDir::new("wf-http-guard-b");

    let proj_a = helix_core::service::create_project(
        &state.db,
        "Guard Project A".to_string(),
        String::new(),
        String::new(),
        dir_a.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project A");
    let proj_b = helix_core::service::create_project(
        &state.db,
        "Guard Project B".to_string(),
        String::new(),
        String::new(),
        dir_b.path().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project B");

    let saved_wf = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": proj_a.id,
                "slug": "guarded-flow",
                "format": "yaml",
                "rawContent": build_triage_workflow_yaml("guarded-flow"),
            }
        }),
    )
    .await;
    let workflow_id = saved_wf["summary"]["workflowId"].as_str().unwrap().to_string();

    let created_ep = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_webhook_endpoint",
        json!({
            "input": {
                "projectId": proj_a.id,
                "workflowId": workflow_id,
                "workflowSlug": "guarded-flow",
                "authMode": "hmac_sha256"
            }
        }),
    )
    .await;
    let endpoint_id = created_ep["endpoint"]["id"].as_str().unwrap().to_string();

    // 1. Oversized body (> 2 MiB) must be rejected with 413 Payload Too Large.
    let oversized_body = vec![b'a'; 2 * 1024 * 1024 + 128];
    let resp_413 = client
        .post(format!(
            "{}/api/webhooks/workflows/guarded-flow?projectId={}",
            base_url, proj_a.id
        ))
        .header("Content-Type", "application/json")
        .body(oversized_body)
        .send()
        .await
        .expect("send oversized payload");
    assert_eq!(resp_413.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 2. Large unauthenticated request (~20 KiB) returns 401 and caps persisted payload_json to <= 4 KiB.
    let big_unauth = format!(r#"{{"padding":"{}"}}"#, "z".repeat(20 * 1024));
    let resp_401 = client
        .post(format!(
            "{}/api/webhooks/workflows/guarded-flow?projectId={}",
            base_url, proj_a.id
        ))
        .header("Content-Type", "application/json")
        .header(
            "X-Helix-Signature-256",
            "sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        )
        .body(big_unauth)
        .send()
        .await
        .expect("send big unauth payload");
    assert_eq!(resp_401.status(), StatusCode::UNAUTHORIZED);

    let deliveries = rpc_call(
        &client,
        &base_url,
        &token,
        "list_workflow_webhook_deliveries",
        json!({ "endpointId": endpoint_id, "limit": 10 }),
    )
    .await;
    let arr = deliveries.as_array().expect("deliveries array");
    assert_eq!(arr.len(), 1);
    let stored_payload = arr[0]["payloadJson"].as_str().expect("payloadJson string");
    assert!(
        stored_payload.len() <= MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
        "expected 401 stored payload <= {} bytes, got {}",
        MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
        stored_payload.len()
    );
    assert_eq!(stored_payload.len(), MAX_UNAUTHENTICATED_PAYLOAD_BYTES);

    // 3. Multi-project isolation over HTTP: ?projectId=proj-B must NOT fall through to proj-A.
    let resp_iso = client
        .post(format!(
            "{}/api/webhooks/workflows/guarded-flow?projectId={}",
            base_url, proj_b.id
        ))
        .header("Content-Type", "application/json")
        .body(r#"{"issue":{"number":1,"title":"cross-project"}}"#)
        .send()
        .await
        .expect("send cross-project request");
    assert_eq!(resp_iso.status(), StatusCode::NOT_FOUND);
    let iso_json: Value = resp_iso.json().await.expect("iso json");
    assert_eq!(iso_json["status"], "not_found");

    // 4. Rate limiting via state.webhook_rate_limiter returns 429 once per-minute quota is exceeded.
    let mut saw_429 = false;
    for _ in 0..=(DEFAULT_WORKFLOW_WEBHOOK_RATE_LIMIT_PER_MINUTE + 2) {
        let resp = client
            .post(format!("{}/api/webhooks/workflows/rate-limit-probe", base_url))
            .header("Content-Type", "application/json")
            .body(r#"{"ping":true}"#)
            .send()
            .await
            .expect("send rate limit probe");
        if resp.status() == StatusCode::TOO_MANY_REQUESTS {
            let body: Value = resp.json().await.expect("429 json");
            assert_eq!(body["httpStatus"], 429);
            assert_eq!(body["status"], WORKFLOW_DELIVERY_STATUS_REJECTED_RATE_LIMITED);
            saw_429 = true;
            break;
        }
    }
    assert!(saw_429, "expected 429 Too Many Requests after exceeding rate limit");

    server.abort();
}

fn build_strict_binding_http_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Strict Binding HTTP Flow
version: 1
mode: strict
roles:
  reviewer:
    agentKind: missing-http-kind
stages:
  - id: work
    name: Work
    steps:
      - id: review
        kind: agent
        title: Review
        role: reviewer
        prompt: "Do the work"
"#
    )
}

fn build_fallback_binding_http_gate_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Fallback Binding HTTP Flow
version: 1
mode: strict
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: missing-http-fallback-kind
stages:
  - id: gate
    name: Gate
    steps:
      - id: review_gate
        kind: human_gate
        title: Review Gate
        prompt: "Review the result"
"#
    )
}

fn signed_webhook_headers(secret: &str, body: &[u8], delivery_id: &str) -> Vec<(&'static str, String)> {
    vec![
        (
            "X-Helix-Signature-256",
            format!("sha256={}", compute_hmac_sha256_hex(secret, body)),
        ),
        ("X-Delivery-Id", delivery_id.to_string()),
    ]
}

#[tokio::test]
async fn http_inbound_webhook_strict_binding_422_rejected_bindings_replay_and_fallback_202() {
    let (state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-wf-wh-bindings-http");

    // Default local agent so fallback runs have a runtime target.
    let default_agent = rpc_call(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "HTTP Default Agent",
            "transport": "stdio",
            "config": json!({"command": "mock-agent", "args": []}).to_string(),
            "agentKind": "mock-kind"
        }),
    )
    .await;

    // Temporary connection of the workflow's declared kind so save-time validation passes;
    // it is removed before the webhook launch to simulate a host without that kind.
    let temporary_agent = rpc_call(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "HTTP Temporary Reviewer",
            "transport": "stdio",
            "config": json!({"command": "mock-agent", "args": []}).to_string(),
            "agentKind": "missing-http-kind"
        }),
    )
    .await;
    let temporary_agent_id = temporary_agent["id"]
        .as_str()
        .expect("temporary agent id")
        .to_string();

    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Webhook Binding HTTP Project",
            "description": "",
            "instructions": "",
            "workingDir": workspace.path().to_string_lossy().to_string(),
            "defaultAgentConnectionId": default_agent["id"]
        }),
    )
    .await;
    let project_id = proj["id"].as_str().expect("project id").to_string();

    // 1. Strict workflow with an unknown role agentKind -> 422 BINDING_UNRESOLVED.
    let strict_saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "strict-binding-http",
                "format": "yaml",
                "rawContent": build_strict_binding_http_workflow_yaml("strict-binding-http"),
            }
        }),
    )
    .await;
    let strict_workflow_id = strict_saved["summary"]["workflowId"]
        .as_str()
        .expect("strict workflow id")
        .to_string();
    rpc_call(
        &client,
        &base_url,
        &token,
        "delete_agent_connection",
        json!({ "id": temporary_agent_id }),
    )
    .await;
    let strict_endpoint = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_webhook_endpoint",
        json!({
            "input": {
                "projectId": project_id,
                "workflowId": strict_workflow_id,
                "workflowSlug": "strict-binding-http",
                "authMode": "hmac_sha256"
            }
        }),
    )
    .await;
    let strict_secret = strict_endpoint["signingSecret"]
        .as_str()
        .expect("strict endpoint secret")
        .to_string();

    let payload = b"{}";
    let baseline_sessions = count_sessions(&state).await;
    let mut request = client.post(format!("{}/api/webhooks/workflows/strict-binding-http", base_url));
    for (k, v) in signed_webhook_headers(&strict_secret, payload, "http-strict-bind-1") {
        request = request.header(k, v);
    }
    let resp_422 = request
        .header("Content-Type", "application/json")
        .body(payload.to_vec())
        .send()
        .await
        .expect("send strict binding webhook");
    assert_eq!(resp_422.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let rejected_body: Value = resp_422.json().await.expect("422 json");
    assert_eq!(rejected_body["status"], json!("rejected_bindings"));
    assert_eq!(rejected_body["httpStatus"], json!(422));
    assert_eq!(rejected_body["code"], json!("BINDING_UNRESOLVED"));
    assert!(
        rejected_body["error"]
            .as_str()
            .is_some_and(|s| s.contains("missing-http-kind")),
        "body={}",
        rejected_body
    );
    let details = rejected_body["details"]
        .as_array()
        .expect("details array");
    assert!(
        details.iter().any(|d| {
            d["code"] == json!("UNKNOWN_AGENT_KIND")
                && d["path"] == json!("roles.reviewer.agentKind")
                && d["actor"].is_string()
        }),
        "details={}",
        rejected_body["details"]
    );
    assert!(rejected_body["runId"].is_null());
    assert!(
        rejected_body["sessionId"].is_null(),
        "rejected bindings leaked session {}",
        rejected_body["sessionId"]
    );
    assert_eq!(count_runs(&state).await, 0);
    assert_eq!(count_sessions(&state).await, baseline_sessions);
    let rejected_delivery_id = rejected_body["deliveryRecordId"]
        .as_str()
        .expect("deliveryRecordId")
        .to_string();

    let rejected_delivery = rpc_call(
        &client,
        &base_url,
        &token,
        "get_workflow_webhook_delivery",
        json!({ "id": rejected_delivery_id }),
    )
    .await;
    assert_eq!(rejected_delivery["status"], json!("rejected_bindings"));
    assert!(rejected_delivery["runId"].is_null());
    assert!(rejected_delivery["sessionId"].is_null());
    assert!(
        rejected_delivery["errorMessage"]
            .as_str()
            .is_some_and(|s| s.contains("BINDING_UNRESOLVED") && s.contains("missing-http-kind")),
        "delivery={}",
        rejected_delivery
    );

    // 2. Replay re-resolves on the current host: after creating the matching kind,
    //    replaying the rejected delivery launches the run and persists the binding audit.
    let rescue_agent = rpc_call(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "HTTP Rescue Reviewer",
            "transport": "stdio",
            "config": json!({"command": "mock-agent", "args": []}).to_string(),
            "agentKind": "missing-http-kind"
        }),
    )
    .await;
    let rescue_agent_id = rescue_agent["id"].as_str().expect("rescue agent id").to_string();

    let replayed = rpc_call(
        &client,
        &base_url,
        &token,
        "replay_workflow_webhook_delivery",
        json!({ "deliveryId": rejected_delivery_id }),
    )
    .await;
    assert_eq!(replayed["httpStatus"], json!(202));
    assert_eq!(replayed["status"], json!("accepted"));
    let replayed_run_id = replayed["runId"].as_str().expect("replayed run id").to_string();
    let replayed_session_id = replayed["sessionId"]
        .as_str()
        .expect("replayed session id")
        .to_string();
    assert_eq!(count_runs(&state).await, 1);
    assert_eq!(count_sessions(&state).await, baseline_sessions + 1);
    let run_session_id: String =
        sqlx::query_scalar("SELECT session_id FROM teamwork_runs WHERE id = ?")
            .bind(&replayed_run_id)
            .fetch_one(&state.db)
            .await
            .expect("fetch run session_id");
    assert_eq!(run_session_id, replayed_session_id);
    let replayed_session_title: String =
        sqlx::query_scalar("SELECT title FROM sessions WHERE id = ?")
            .bind(&replayed_session_id)
            .fetch_one(&state.db)
            .await
            .expect("fetch replayed webhook session");
    assert!(
        replayed_session_title.starts_with("[Webhook] "),
        "title={}",
        replayed_session_title
    );
    let run_config_json: String =
        sqlx::query_scalar("SELECT config_json FROM teamwork_runs WHERE id = ?")
            .bind(&replayed_run_id)
            .fetch_one(&state.db)
            .await
            .expect("fetch run config_json");
    let run_config: Value = serde_json::from_str(&run_config_json).expect("run config json");
    assert_eq!(
        run_config["bindingReport"][0]["agent"]["resolvedId"],
        json!(rescue_agent_id)
    );

    // 3. Fallback workflow: 202 accepted, binding report/warnings persisted in config_json.
    let fallback_saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "fallback-binding-http",
                "format": "yaml",
                "rawContent": build_fallback_binding_http_gate_workflow_yaml("fallback-binding-http"),
            }
        }),
    )
    .await;
    let fallback_workflow_id = fallback_saved["summary"]["workflowId"]
        .as_str()
        .expect("fallback workflow id")
        .to_string();
    let fallback_endpoint = rpc_call(
        &client,
        &base_url,
        &token,
        "create_workflow_webhook_endpoint",
        json!({
            "input": {
                "projectId": project_id,
                "workflowId": fallback_workflow_id,
                "workflowSlug": "fallback-binding-http",
                "authMode": "hmac_sha256"
            }
        }),
    )
    .await;
    let fallback_secret = fallback_endpoint["signingSecret"]
        .as_str()
        .expect("fallback endpoint secret")
        .to_string();
    let mut fallback_request =
        client.post(format!("{}/api/webhooks/workflows/fallback-binding-http", base_url));
    for (k, v) in signed_webhook_headers(&fallback_secret, payload, "http-fallback-bind-1") {
        fallback_request = fallback_request.header(k, v);
    }
    let resp_202 = fallback_request
        .header("Content-Type", "application/json")
        .body(payload.to_vec())
        .send()
        .await
        .expect("send fallback binding webhook");
    assert_eq!(resp_202.status(), StatusCode::ACCEPTED);
    let accepted_body: Value = resp_202.json().await.expect("202 json");
    assert_eq!(accepted_body["status"], json!("accepted"));
    assert_eq!(accepted_body["httpStatus"], json!(202));
    assert!(accepted_body["code"].is_null());
    assert!(accepted_body["details"].is_null());
    assert!(
        accepted_body["bindingReport"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "accepted_body={}",
        accepted_body
    );
    assert!(
        accepted_body["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNKNOWN_AGENT_KIND"))),
        "accepted_body={}",
        accepted_body
    );
    let fallback_run_id = accepted_body["runId"].as_str().expect("fallback run id");
    let fallback_config_json: String =
        sqlx::query_scalar("SELECT config_json FROM teamwork_runs WHERE id = ?")
            .bind(fallback_run_id)
            .fetch_one(&state.db)
            .await
            .expect("fetch fallback run config_json");
    let fallback_config: Value =
        serde_json::from_str(&fallback_config_json).expect("fallback run config json");
    assert!(
        fallback_config["bindingReport"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "config={}",
        fallback_config
    );
    assert!(
        fallback_config["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNKNOWN_AGENT_KIND"))),
        "config={}",
        fallback_config
    );
    // The fallback run used the project's default agent (runtime/project default).
    assert_eq!(
        fallback_config["bindingReport"][0]["agent"]["resolvedId"],
        json!(default_agent["id"])
    );

    server.abort();
}

#[tokio::test]
async fn http_preview_workflow_run_rpc_returns_binding_preview_without_creating_run() {
    let (state, base_url, token, server) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-wf-wh-preview-http");

    let agent = rpc_call(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "HTTP Preview Agent",
            "transport": "stdio",
            "config": json!({"command": "mock-agent", "args": []}).to_string(),
            "agentKind": "preview-kind"
        }),
    )
    .await;
    let agent_id = agent["id"].as_str().expect("agent id").to_string();
    let temporary_agent = rpc_call(
        &client,
        &base_url,
        &token,
        "create_agent_connection",
        json!({
            "name": "HTTP Preview Temporary Reviewer",
            "transport": "stdio",
            "config": json!({"command": "mock-agent", "args": []}).to_string(),
            "agentKind": "missing-http-kind"
        }),
    )
    .await;
    let temporary_agent_id = temporary_agent["id"]
        .as_str()
        .expect("temporary agent id")
        .to_string();
    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Preview Binding HTTP Project",
            "description": "",
            "instructions": "",
            "workingDir": workspace.path().to_string_lossy().to_string(),
            "defaultAgentConnectionId": agent_id
        }),
    )
    .await;
    let project_id = proj["id"].as_str().expect("project id").to_string();
    let session = rpc_call(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Preview Binding Session"
        }),
    )
    .await;
    let session_id = session["id"].as_str().expect("session id").to_string();

    let strict_saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "preview-strict-http",
                "format": "yaml",
                "rawContent": build_strict_binding_http_workflow_yaml("preview-strict-http"),
            }
        }),
    )
    .await;
    let strict_workflow_id = strict_saved["summary"]["workflowId"]
        .as_str()
        .expect("strict workflow id")
        .to_string();
    // Remove the temporary matching connection so the workflow's declared kind is missing
    // on this host at preview time (strict fails, fallback resolves via project default).
    rpc_call(
        &client,
        &base_url,
        &token,
        "delete_agent_connection",
        json!({ "id": temporary_agent_id }),
    )
    .await;

    // 1. Strict workflow: strict fails on UNKNOWN_AGENT_KIND, fallback resolves -> confirmation.
    let preview = rpc_call(
        &client,
        &base_url,
        &token,
        "preview_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": strict_workflow_id,
                "projectId": project_id,
                "inputs": {}
            }
        }),
    )
    .await;
    assert_eq!(preview["policy"], json!("strict"));
    assert_eq!(preview["requiresFallbackConfirmation"], json!(true));
    let preview_errors = preview["errors"].as_array().expect("preview errors");
    assert!(
        preview_errors.iter().any(|e| {
            e["code"] == json!("UNKNOWN_AGENT_KIND")
                && e["path"] == json!("roles.reviewer.agentKind")
                && e["actor"].is_string()
        }),
        "errors={}",
        preview["errors"]
    );
    let preview_report = preview["bindingReport"].as_array().expect("preview report");
    assert!(!preview_report.is_empty(), "preview={}", preview);
    assert_eq!(preview_report[0]["agent"]["resolvedId"], json!(agent_id));
    assert!(
        preview["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNKNOWN_AGENT_KIND"))),
        "preview={}",
        preview
    );
    assert_eq!(count_runs(&state).await, 0, "preview must not persist a run");

    // 2. Explicit fallback override -> policy fallback, no confirmation, no errors.
    let preview_fallback = rpc_call(
        &client,
        &base_url,
        &token,
        "preview_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": strict_workflow_id,
                "projectId": project_id,
                "inputs": {},
                "bindingPolicyOverride": "fallback"
            }
        }),
    )
    .await;
    assert_eq!(preview_fallback["policy"], json!("fallback"));
    assert_eq!(preview_fallback["requiresFallbackConfirmation"], json!(false));
    assert!(
        preview_fallback
            .get("errors")
            .and_then(|v| v.as_array())
            .is_none_or(|e| e.is_empty()),
        "preview={}",
        preview_fallback
    );
    assert!(
        preview_fallback["bindingReport"]
            .as_array()
            .is_some_and(|r| !r.is_empty())
    );

    // 3. Fallback workflow resolves directly without confirmation.
    let fallback_saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "preview-fallback-http",
                "format": "yaml",
                "rawContent": build_fallback_binding_http_gate_workflow_yaml("preview-fallback-http"),
            }
        }),
    )
    .await;
    let fallback_workflow_id = fallback_saved["summary"]["workflowId"]
        .as_str()
        .expect("fallback workflow id")
        .to_string();
    let preview_fb_wf = rpc_call(
        &client,
        &base_url,
        &token,
        "preview_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": fallback_workflow_id,
                "projectId": project_id,
                "inputs": {}
            }
        }),
    )
    .await;
    assert_eq!(preview_fb_wf["policy"], json!("fallback"));
    assert_eq!(preview_fb_wf["requiresFallbackConfirmation"], json!(false));
    assert!(
        preview_fb_wf
            .get("errors")
            .and_then(|v| v.as_array())
            .is_none_or(|e| e.is_empty()),
        "preview={}",
        preview_fb_wf
    );
    assert!(
        preview_fb_wf["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNKNOWN_AGENT_KIND")))
    );
    assert_eq!(count_runs(&state).await, 0);

    server.abort();
}
