use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::{save_app_control_config, AppControlConfig, AppControlManager};
use helix_core::db::init_memory_db;
use helix_core::models::SESSION_KIND_CAPTAIN;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::get_teamwork_run_snapshot;
use helix_core::workflows::{
    save_workflow, SaveWorkflowInput, WorkflowFormat, WorkflowTargetScope,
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
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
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

fn build_check_only_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Deterministic Runtime Check Flow
description: Portable check-only workflow verifying end-to-end RPC and MCP execution
version: 1
category: shipping
mode: strict
inputs:
  tag:
    type: string
    label: Build Tag
    required: true
  include_extra:
    type: boolean
    label: Run Extra Check
    default: false
stages:
  - id: stage_check
    name: Initial Shell Check
    steps:
      - id: emit_tag
        kind: check
        title: Emit Build Tag
        command: "{cmd_emit}"
        expect: output_matches
        pattern: "TAG=.+"
        timeoutSeconds: 15
  - id: stage_optional
    name: Optional Shell Check
    steps:
      - id: extra_check
        kind: check
        title: Optional Extra Check
        when: "${{{{ inputs.include_extra == true }}}}"
        command: "{cmd_extra}"
        expect: exit_0
        timeoutSeconds: 15
  - id: stage_verify
    name: Final Verification
    steps:
      - id: verify_interpolated
        kind: check
        title: Verify Upstream Interpolation
        command: "{cmd_verify}"
        expect: output_matches
        pattern: "CHAIN=TAG=.+"
        timeoutSeconds: 15
"#,
        slug = slug,
        cmd_emit = cmd_echo_stdout("TAG=${{ inputs.tag }}").replace('"', "\\\""),
        cmd_extra = cmd_echo_stdout("EXTRA_RAN").replace('"', "\\\""),
        cmd_verify = cmd_echo_stdout("CHAIN=${{ steps.emit_tag.outputs.stdout_tail }}")
            .replace('"', "\\\""),
    )
}

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [11u8; 32],
        SecretKeySource::Ephemeral,
    ));
    let acp_manager = Arc::new(AcpSessionManager::with_secret_store(store));
    let state = ServerState::with_shared(db, acp_manager);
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
            "deviceId": "wf-runtime-rpc-device",
            "deviceName": "Workflow Runtime RPC Test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = pair_resp["token"].as_str().unwrap().to_string();
    (base_url, token)
}

async fn rpc_raw(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> (reqwest::StatusCode, String) {
    let resp = client
        .post(format!("{}/api/rpc/{}", base_url, cmd))
        .header("Authorization", format!("Bearer {}", token))
        .header("X-Helix-Device-Id", "wf-runtime-rpc-device")
        .json(&args)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    (status, body)
}

async fn rpc(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    cmd: &str,
    args: Value,
) -> Value {
    let (status, body) = rpc_raw(client, base_url, token, cmd, args).await;
    assert!(
        status.is_success(),
        "RPC {} failed with {}: {}",
        cmd,
        status,
        body
    );
    serde_json::from_str(&body).unwrap_or(Value::Null)
}

async fn call_mcp_jsonrpc_url(
    client: &reqwest::Client,
    url: &str,
    bearer_token: &str,
    body: Value,
) -> Value {
    let resp = client
        .post(url)
        .header("Authorization", format!("Bearer {}", bearer_token))
        .json(&body)
        .send()
        .await
        .expect("mcp request");
    assert!(
        resp.status().is_success(),
        "MCP HTTP request failed: {}",
        resp.status()
    );
    resp.json().await.expect("mcp json response")
}

fn parse_mcp_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    serde_json::from_str(text).expect("tool JSON payload")
}

#[tokio::test]
async fn start_workflow_run_rpc_executes_check_only_workflow_and_validates_errors() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Unauthenticated request is rejected
    let unauth = client
        .post(format!("{}/api/rpc/start_workflow_run", base_url))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. Setup temp project, session, and check-only workflow
    let temp_proj = TempDir::new("helix-rpc-wf-runtime");
    let project = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Workflow Runtime RPC Project",
            "description": "",
            "instructions": "",
            "workingDir": temp_proj.path.to_string_lossy()
        }),
    )
    .await;
    let project_id = project["id"].as_str().unwrap().to_string();

    let session = rpc(
        &client,
        &base_url,
        &token,
        "create_session",
        json!({
            "projectId": project_id,
            "title": "Workflow RPC Session"
        }),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let saved = rpc(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "format": "yaml",
                "rawContent": build_check_only_workflow_yaml("rpc-check-flow")
            }
        }),
    )
    .await;
    let workflow_id = saved["summary"]["workflowId"]
        .as_str()
        .unwrap()
        .to_string();

    // 3. Validation error handling: missing required input & unknown workflowId
    let (missing_status, missing_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": workflow_id,
                "projectId": project_id,
                "inputs": {}
            }
        }),
    )
    .await;
    assert!(
        !missing_status.is_success(),
        "missing required workflow input must fail"
    );
    assert!(
        missing_body.contains("tag"),
        "expected error mentioning missing 'tag' input, got: {}",
        missing_body
    );

    let (unknown_status, unknown_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": "workspace:nonexistent-workflow",
                "projectId": project_id,
                "inputs": { "tag": "v1" }
            }
        }),
    )
    .await;
    assert!(
        !unknown_status.is_success(),
        "unknown workflowId must fail"
    );
    assert!(
        unknown_body.to_lowercase().contains("not found")
            || unknown_body.to_lowercase().contains("unknown")
            || unknown_body.to_lowercase().contains("nonexistent"),
        "unexpected unknown workflow error: {}",
        unknown_body
    );

    // 4. Launch check-only workflow via `start_workflow_run` RPC (wrapped in `{ input }`)
    let started = rpc(
        &client,
        &base_url,
        &token,
        "start_workflow_run",
        json!({
            "input": {
                "sessionId": session_id,
                "workflowId": workflow_id,
                "projectId": project_id,
                "inputs": {
                    "tag": "v2.4.0",
                    "include_extra": false
                }
            }
        }),
    )
    .await;

    let run_id = started["id"].as_str().expect("run id").to_string();
    assert_eq!(started["session_id"], session_id);
    assert_eq!(started["workflow_id"], workflow_id);
    assert_eq!(started["workflow_slug"], "rpc-check-flow");
    assert_eq!(started["workflow_version"], 1);
    assert_eq!(started["execution_mode"], "strict_workflow");

    // 5. Poll `get_teamwork_run_snapshot` until deterministic completion
    let deadline = Instant::now() + Duration::from_secs(25);
    let snapshot = loop {
        let snap = rpc(
            &client,
            &base_url,
            &token,
            "get_teamwork_run_snapshot",
            json!({ "runId": run_id }),
        )
        .await;
        let status = snap["run"]["status"].as_str().unwrap_or("");
        if matches!(status, "completed" | "failed" | "paused" | "cancelled") {
            break snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for workflow run {} to finish (last status: {})",
            run_id,
            status
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    assert_eq!(
        snapshot["run"]["status"], "completed",
        "expected check-only workflow run to complete cleanly: {}",
        snapshot
    );

    let tasks = snapshot["tasks"].as_array().expect("tasks array");
    assert_eq!(tasks.len(), 3);

    let find_task = |key: &str| {
        tasks
            .iter()
            .find(|t| t["task_key"] == key)
            .unwrap_or_else(|| panic!("missing task '{}'", key))
    };

    let emit_task = find_task("emit_tag");
    assert_eq!(emit_task["status"], "completed");
    let emit_out: Value =
        serde_json::from_str(emit_task["outputs_json"].as_str().expect("emit outputs_json"))
            .unwrap();
    assert_eq!(emit_out["passed"], true);
    assert_eq!(emit_out["exit_code"], 0);
    assert!(emit_out["stdout_tail"]
        .as_str()
        .unwrap()
        .contains("TAG=v2.4.0"));

    // `when: false` skipped cleanly without stalling stage 3
    let extra_task = find_task("extra_check");
    assert_eq!(extra_task["status"], "skipped");

    let verify_task = find_task("verify_interpolated");
    assert_eq!(verify_task["status"], "completed");
    let verify_out: Value =
        serde_json::from_str(verify_task["outputs_json"].as_str().expect("verify outputs_json"))
            .unwrap();
    assert_eq!(verify_out["passed"], true);
    assert!(verify_out["stdout_tail"]
        .as_str()
        .unwrap()
        .contains("CHAIN=TAG=v2.4.0"));

    // Zero LLM turns/tokens in stats
    assert_eq!(snapshot["stats"]["totalTokens"], 0);
    assert_eq!(snapshot["stats"]["totalTurns"], 0);
}

#[tokio::test]
async fn app_start_workflow_mcp_auto_creates_linked_session_and_runs_end_to_end() {
    let db = init_memory_db().await.expect("init memory db");
    save_app_control_config(
        &db,
        AppControlConfig {
            enabled: true,
            workspace_actions_enabled: true,
        },
    )
    .await
    .expect("enable app control + workspace actions");

    let temp_proj = TempDir::new("helix-mcp-wf-runtime");
    let project = service::create_project(
        &db,
        "MCP Runtime Workflows Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

    // Create a Captain calling session to verify automatic parent_session_id linkage
    let captain_session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Captain Main".into(),
        None,
    )
    .await
    .expect("create captain session");
    sqlx::query("UPDATE sessions SET session_kind = ? WHERE id = ?")
        .bind(SESSION_KIND_CAPTAIN)
        .bind(&captain_session.id)
        .execute(&db)
        .await
        .expect("mark captain session");

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_check_only_workflow_yaml("mcp-check-flow"),
        },
    )
    .await
    .expect("save mcp check workflow");

    let manager = Arc::new(AppControlManager::default());
    let acp_manager = Arc::new(AcpSessionManager::default());
    let server = AppControlMcpServer::start_with_acp(
        db.clone(),
        manager,
        Arc::downgrade(&acp_manager),
        None,
    )
    .await
    .expect("start app control mcp server");
    let client = reqwest::Client::new();
    let captain_mcp_url = server.url_for_session(&captain_session.id);

    // 1. tools/list exposes `app_start_workflow`
    let tools_resp = call_mcp_jsonrpc_url(
        &client,
        &captain_mcp_url,
        server.bearer_token(),
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list"
        }),
    )
    .await;
    let tool_names: Vec<&str> = tools_resp["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(
        tool_names.contains(&"app_start_workflow"),
        "expected app_start_workflow in tools/list"
    );

    // 2. Invalid workflowId with omitted sessionId fails cleanly and leaves NO orphan session
    let sessions_before = service::list_sessions_for_project(&db, project.id.clone())
        .await
        .unwrap()
        .len();
    let bad_resp = call_mcp_jsonrpc_url(
        &client,
        &captain_mcp_url,
        server.bearer_token(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_start_workflow",
                "arguments": {
                    "workflowId": "workspace:does-not-exist",
                    "projectId": project.id,
                    "inputs": { "tag": "bad" }
                }
            }
        }),
    )
    .await;
    assert_eq!(bad_resp["result"]["isError"], true);
    let sessions_after_err = service::list_sessions_for_project(&db, project.id.clone())
        .await
        .unwrap()
        .len();
    assert_eq!(
        sessions_before, sessions_after_err,
        "invalid workflowId must not leave an orphan session behind"
    );

    // 3. Call `app_start_workflow` with `sessionId` omitted -> auto-creates linked child session & executes run
    let start_resp = call_mcp_jsonrpc_url(
        &client,
        &captain_mcp_url,
        server.bearer_token(),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "app_start_workflow",
                "arguments": {
                    "workflowId": saved.summary.workflow_id,
                    "projectId": project.id,
                    "inputs": {
                        "tag": "mcp-e2e",
                        "include_extra": true
                    }
                }
            }
        }),
    )
    .await;
    assert!(
        start_resp["result"].get("isError").is_none(),
        "unexpected MCP error: {}",
        start_resp
    );

    let payload = parse_mcp_tool_text(&start_resp);
    assert_eq!(payload["ok"], true);
    let data = &payload["data"];
    assert_eq!(data["ok"], true);
    assert_eq!(data["workflowSlug"], "mcp-check-flow");
    assert_eq!(data["executionMode"], "strict_workflow");
    assert_eq!(data["taskCount"], 3);

    let run_id = data["runId"].as_str().expect("runId").to_string();
    let auto_session_id = data["sessionId"].as_str().expect("sessionId").to_string();
    assert_ne!(auto_session_id, captain_session.id);

    // Verify auto-created session is linked to the calling Captain session and project
    let auto_sess = service::get_session(&db, auto_session_id.clone())
        .await
        .expect("auto-created session exists");
    assert_eq!(
        auto_sess.title,
        "Deterministic Runtime Check Flow: mcp-e2e"
    );
    assert_eq!(
        data["title"],
        json!("Deterministic Runtime Check Flow: mcp-e2e")
    );
    assert_eq!(auto_sess.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(
        auto_sess.parent_session_id.as_deref(),
        Some(captain_session.id.as_str())
    );

    // Poll DB snapshot until deterministic run completes
    let deadline = Instant::now() + Duration::from_secs(25);
    let final_snap = loop {
        let snap = get_teamwork_run_snapshot(&db, run_id.clone())
            .await
            .expect("get snapshot");
        if matches!(
            snap.run.status.as_str(),
            "completed" | "failed" | "paused" | "cancelled"
        ) {
            break snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for MCP-started workflow run {}",
            run_id
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    assert_eq!(final_snap.run.status, "completed");
    for task in &final_snap.tasks {
        assert_eq!(
            task.status, "completed",
            "expected all 3 tasks (including include_extra=true) to complete, got {}={}",
            task.task_key, task.status
        );
        assert!(
            task.outputs_json.is_some(),
            "task {} missing outputs_json",
            task.task_key
        );
    }

    // 4. Explicit `sessionId` reuses existing session cleanly
    let explicit_sess = service::create_session(
        &db,
        Some(project.id.clone()),
        "Existing Workflow Session".into(),
        None,
    )
    .await
    .unwrap();
    let reuse_resp = call_mcp_jsonrpc_url(
        &client,
        &server.url(),
        server.bearer_token(),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_start_workflow",
                "arguments": {
                    "sessionId": explicit_sess.id,
                    "workflowId": saved.summary.workflow_id,
                    "inputs": { "tag": "reuse-sess" }
                }
            }
        }),
    )
    .await;
    assert!(
        reuse_resp["result"].get("isError").is_none(),
        "unexpected MCP error reusing session: {}",
        reuse_resp
    );
    let reuse_payload = parse_mcp_tool_text(&reuse_resp);
    assert_eq!(reuse_payload["data"]["sessionId"], explicit_sess.id);
    let reuse_run_id = reuse_payload["data"]["runId"].as_str().unwrap().to_string();

    let deadline2 = Instant::now() + Duration::from_secs(25);
    loop {
        let snap = get_teamwork_run_snapshot(&db, reuse_run_id.clone())
            .await
            .unwrap();
        if snap.run.status == "completed" {
            break;
        }
        assert!(
            Instant::now() < deadline2,
            "timed out waiting for reused-session workflow run"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
