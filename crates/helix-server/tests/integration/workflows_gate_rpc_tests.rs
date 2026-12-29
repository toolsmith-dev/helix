use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::AcpSessionManager;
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
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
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

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [0x66; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db, acp_manager);
    let code = state.auth.generate_pairing_code().await.code;
    let app = build_router(state, None);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let client = reqwest::Client::new();
    let pair_resp: Value = client
        .post(format!("{}/api/auth/pair", base_url))
        .json(&json!({
            "code": code,
            "deviceId": "wf-gate-rpc-device",
            "deviceName": "Workflow Gate RPC Test"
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

    (base_url, token)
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
        .header("X-Helix-Device-Id", "wf-gate-rpc-device")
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
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn workflows_human_gate_rpc_inbox_rework_approve_and_idempotency() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();
    let workspace = TempDir::new("helix-gate-rpc-ws");
    fs::write(workspace.path().join("summary.md"), "## Summary\nReady.").expect("write summary.md");

    let proj = rpc_call(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Gate RPC Project",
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
            "title": "Gate RPC Session",
        }),
    )
    .await;
    let session_id = sess["id"].as_str().expect("session id").to_string();

    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: rpc-gate-flow
name: RPC Human Gate Flow
description: End-to-end RPC test for durable human_gate and WorkflowApprovalGate Inbox sync
version: 1
category: shipping
mode: strict
inputs:
  ticket:
    type: string
    label: Ticket
    required: true
stages:
  - id: check_stage
    name: Shell Verification
    steps:
      - id: verify_build
        kind: check
        title: Build Verification
        command: "{cmd_check}"
        expect: exit_0
        timeoutSeconds: 20
  - id: gate_stage
    name: Human Approval
    steps:
      - id: sign_off
        kind: human_gate
        title: "Sign off ${{{{ inputs.ticket }}}}"
        prompt: "Review build output `${{{{ steps.verify_build.outputs.stdout_tail }}}}` for ${{{{ inputs.ticket }}}}."
        previewArtifacts:
          - summary.md
        actions:
          approve:
            label: Approve & Continue
          rework:
            label: Request Changes
            routeTo: verify_build
          reject:
            label: Abort
  - id: finish_stage
    name: Finish
    steps:
      - id: final_step
        kind: check
        title: Finalize
        command: "{cmd_final}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_check = cmd_echo_stdout("BUILD_PASS_${{ inputs.ticket }}").replace('"', "\\\""),
        cmd_final =
            cmd_echo_stdout("FINAL=${{ steps.sign_off.outputs.decision }}").replace('"', "\\\""),
    );

    let saved = rpc_call(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "slug": "rpc-gate-flow",
                "format": "yaml",
                "rawContent": yaml,
            }
        }),
    )
    .await;
    let workflow_id = saved["summary"]["workflowId"]
        .as_str()
        .expect("workflowId")
        .to_string();

    let started = rpc_call(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "projectId": project_id,
                "workflowId": workflow_id,
                "inputs": { "ticket": "#368" }
            }
        }),
    )
    .await;
    let run_id = started["id"].as_str().expect("run id").to_string();

    // 1. Wait until the workflow pauses at `sign_off`
    let paused_snap =
        wait_for_rpc_run_status(&client, &base_url, &token, &run_id, &["awaiting_gate"], 15).await;
    let gate_task = paused_snap["tasks"]
        .as_array()
        .expect("tasks array")
        .iter()
        .find(|t| t["task_key"] == "sign_off")
        .expect("sign_off task");
    let gate_task_id = gate_task["id"].as_str().expect("gate task id").to_string();

    // 2. Verify get_inbox_summary & list_action_needed_items surface `workflow_approval_gate`
    let inbox = rpc_call(&client, &base_url, &token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox["actionNeededCount"], json!(1));
    let action_item = &inbox["actionNeeded"][0];
    assert_eq!(action_item["kind"], json!("workflow_approval_gate"));
    assert_eq!(action_item["payload"]["runId"], json!(run_id));
    assert_eq!(action_item["payload"]["taskId"], json!(gate_task_id));
    assert_eq!(action_item["payload"]["workflowName"], json!("RPC Human Gate Flow"));
    assert_eq!(action_item["payload"]["stageName"], json!("Human Approval"));
    assert_eq!(action_item["payload"]["title"], json!("Sign off #368"));
    assert_eq!(
        action_item["payload"]["previewArtifacts"][0]["name"],
        json!("summary.md")
    );
    assert_eq!(
        action_item["payload"]["summaryPills"][0]["exitCode"],
        json!(0)
    );

    let listed = rpc_call(
        &client,
        &base_url,
        &token,
        "list_action_needed_items",
        json!({ "projectId": project_id }),
    )
    .await;
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["kind"], json!("workflow_approval_gate"));

    // 3. Request changes via RPC (flat camelCase params matching Tauri v2) -> routes back & re-pauses
    let rework_res = rpc_call(
        &client,
        &base_url,
        &token,
        "resolve_workflow_gate",
        json!({
            "runId": run_id,
            "taskId": gate_task_id,
            "decision": "request_changes",
            "note": "Re-verify build artifacts",
        }),
    )
    .await;
    assert_eq!(rework_res["alreadyResolved"], json!(false));
    assert_eq!(rework_res["decision"], json!("request_changes"));
    assert_eq!(rework_res["routedToTaskKey"], json!("verify_build"));

    let _re_paused =
        wait_for_rpc_run_status(&client, &base_url, &token, &run_id, &["awaiting_gate"], 15).await;

    // 4. Approve via RPC -> resumes DAG & completes cleanly
    let approve_res = rpc_call(
        &client,
        &base_url,
        &token,
        "resolve_workflow_gate",
        json!({
            "runId": run_id,
            "taskId": gate_task_id,
            "decision": "approve",
            "note": "Ready to merge",
        }),
    )
    .await;
    assert_eq!(approve_res["alreadyResolved"], json!(false));
    assert_eq!(approve_res["decision"], json!("approve"));
    assert_eq!(approve_res["taskStatus"], json!("completed"));

    let completed_snap =
        wait_for_rpc_run_status(&client, &base_url, &token, &run_id, &["completed"], 15).await;
    let final_task = completed_snap["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["task_key"] == "final_step")
        .expect("final_step");
    assert_eq!(final_task["status"], json!("completed"));

    // 5. Inbox is clear after approval
    let inbox_after = rpc_call(&client, &base_url, &token, "get_inbox_summary", json!({})).await;
    assert_eq!(inbox_after["actionNeededCount"], json!(0));

    // 6. Duplicate RPC resolve returns idempotent alreadyResolved: true
    let dup_res = rpc_call(
        &client,
        &base_url,
        &token,
        "resolve_workflow_gate",
        json!({
            "runId": run_id,
            "taskId": gate_task_id,
            "decision": "approve",
        }),
    )
    .await;
    assert_eq!(dup_res["alreadyResolved"], json!(true));
    assert_eq!(dup_res["decision"], json!("approve"));
}
